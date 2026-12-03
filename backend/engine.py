"""Forecast engine: loads the deployment bundle and runs seed-then-forecast.

The rollout here is the same causal procedure used in training and evaluation
(NB06 Cell 7 / NB08 Cell 2). Keeping them identical is what makes the app's
numbers comparable to the thesis.

Bundle layout (produced by NB08 Cell 4):
    config.json     architecture, TCFG, FEATURES, SEED_LEN, stats, ...
    scaler.json     per-fold standardisation (mu / sd per column)
    model.pt        weights, strict state-dict match with model_def.build_model
    band.csv        measured per-step MAE from the horizon study
    panel.parquet   timetables and node features
    edges.parquet   running (etype 0) and headway (etype 1) edges
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import torch

from model_def import build_model


class Engine:
    def __init__(self, bundle: str | Path):
        b = Path(bundle)
        missing = [f for f in ("config.json", "scaler.json", "model.pt",
                               "band.csv", "panel.parquet", "edges.parquet")
                   if not (b / f).exists()]
        if missing:
            raise FileNotFoundError(
                f"bundle at {b} is missing: {', '.join(missing)}. "
                "Run NB08 Cell 4 and copy 09_deploy/ here.")

        self.cfg = json.load(open(b / "config.json"))
        sc = json.load(open(b / "scaler.json"))
        self.sc_cols = sc["cols"]
        self.sc_mu = pd.Series(sc["mu"])
        self.sc_sd = pd.Series(sc["sd"])

        self.FEATURES = self.cfg["features"]
        self.LAG1 = self.cfg["lag1_col"]
        self.LAG2 = self.cfg["lag2_col"]
        self.SEED_LEN = self.cfg["seed_len"]
        self.REWIRE = self.cfg["rewire"]
        self.MAX_DELAY = self.cfg["max_delay"]
        self.MAX_DELTA = self.cfg["max_delta"]
        self.TARGET_MODE = self.cfg["target_mode"]
        self.ST = self.cfg["stats"]

        self.model = build_model(self.cfg)
        self.model.load_state_dict(torch.load(b / "model.pt", map_location="cpu"))
        self.model.eval()

        band = pd.read_csv(b / "band.csv", index_col=0)["mae"]
        band = band.reindex(range(1, int(band.index.max()) + 1)).interpolate()
        # display smoothing only: the raw per-step MAE is jagged because later
        # steps have few observations, and a band that narrows with distance
        # reads as a bug. The underlying measurement is unchanged.
        self.band = band.rolling(3, min_periods=1, center=True).mean().cummax()

        self.d = pd.read_parquet(b / "panel.parquet")
        self.d = (self.d.sort_values(["record_date", "train_id", "stop_sequence"])
                        .reset_index(drop=True))
        self.E = pd.read_parquet(b / "edges.parquet")

    # ---------------- preprocessing -------------------------------------
    def _scale(self, df):
        out = df.copy()
        out[self.sc_cols] = (out[self.sc_cols] - self.sc_mu) / self.sc_sd
        return out

    def _to_minutes(self, reg, lag1):
        if self.TARGET_MODE == "delta":
            p = (lag1 + reg.clamp(-self.MAX_DELTA, self.MAX_DELTA))
        else:
            p = torch.expm1(reg.clamp(0.0, float(np.log1p(self.MAX_DELAY))))
        return p.clamp(0.0, self.MAX_DELAY)

    def _day_tensors(self, df_day, edges=None):
        df_day = df_day.reset_index(drop=True)
        local = {n: i for i, n in enumerate(df_day.node_id.values)}
        E = self.E if edges is None else edges
        e = E[E.src.isin(local) & E.dst.isin(local)]
        sc = self._scale(df_day)
        N = len(df_day)

        prev1 = np.full(N, -1, dtype=np.int64)
        for _, gg in df_day.groupby(["record_date", "train_id"], sort=False):
            idx = gg.index.values
            prev1[idx[1:]] = idx[:-1]

        succ1 = np.full(N, -1, dtype=np.int64)
        ok = prev1 >= 0
        succ1[prev1[ok]] = np.nonzero(ok)[0]
        succ2 = np.where(succ1 >= 0, succ1[np.clip(succ1, 0, None)], -1)
        succ2 = np.where(succ1 >= 0, succ2, -1)

        kpos = df_day.k.to_numpy("int64")
        return dict(
            x=torch.tensor(sc[self.FEATURES].to_numpy("float32")),
            y=torch.tensor(df_day.delay_min.to_numpy("float32")),
            lag1=torch.tensor(df_day.lag1.to_numpy("float32")),
            succ1=torch.tensor(succ1),
            succ2=torch.tensor(succ2),
            kpos=torch.tensor(kpos),
            max_len=int(kpos.max()) + 1,
            ei=torch.tensor([[local[s] for s in e.src],
                             [local[t] for t in e.dst]], dtype=torch.long),
            ea=torch.tensor(e[["gap", "log_gap"]].to_numpy("float32")),
            et=torch.tensor(e.etype.to_numpy("int64")),
        )

    # ---------------- rollout -------------------------------------------
    @torch.no_grad()
    def _rollout(self, g):
        live, live1 = g["x"].clone(), g["lag1"].clone()
        ea0, hw, src = g["ea"], g["et"] == 1, g["ei"][0]
        seed = g["kpos"] < self.SEED_LEN
        out = torch.where(seed, g["y"], torch.full_like(g["y"], float("nan")))
        cur_delay = torch.where(seed, g["y"], torch.zeros_like(g["y"]))
        cur = torch.nonzero(g["kpos"] == self.SEED_LEN - 1, as_tuple=True)[0]

        for _ in range(g["max_len"] + 1):
            nxt = g["succ1"][cur]
            nxt = nxt[nxt >= 0]
            if len(nxt) == 0:
                break
            ea = ea0
            if self.REWIRE and hw.any():
                # a late train ahead shrinks the gap to the train behind
                gap = (ea0[hw, 0] - cur_delay[src[hw]]).clamp(min=0.0)
                ea = ea0.clone()
                ea[hw, 0] = gap
                ea[hw, 1] = torch.log1p(gap)
            reg, _ = self.model(live, g["ei"], ea, g["et"], g)
            chosen = self._to_minutes(reg, live1)[nxt]
            out[nxt] = chosen
            cur_delay = cur_delay.clone(); cur_delay[nxt] = chosen
            live, live1 = live.clone(), live1.clone()
            s1 = g["succ1"][nxt]; o1 = s1 >= 0
            if o1.any():
                live[s1[o1], self.LAG1] = (chosen[o1] - self.ST["mu1"]) / self.ST["sd1"]
                live1[s1[o1]] = chosen[o1]
            s2 = g["succ2"][nxt]; o2 = s2 >= 0
            if o2.any():
                live[s2[o2], self.LAG2] = (chosen[o2] - self.ST["mu2"]) / self.ST["sd2"]
            cur = nxt
        return out

    def _apply_seeds(self, dd, train_id, seeds, others_on_time):
        dd = dd.copy()
        if others_on_time:
            # the operator knows their own train's delays, not every other
            # service's. Seeding others from history would use information
            # unavailable at forecast time.
            dd.loc[dd.train_id != train_id, "delay_min"] = 0.0
        m = dd.train_id == train_id
        for kk, v in enumerate(list(seeds)[: self.SEED_LEN]):
            dd.loc[m & (dd.k == kk), "delay_min"] = float(v)
        dd["obs_delay"] = dd.delay_min * dd.is_seed
        for lag, col in ((1, "lag1"), (2, "lag2")):
            sh = (dd.sort_values(["train_id", "k"])
                    .groupby("train_id").delay_min.shift(lag))
            dd[col] = sh.reindex(dd.index).fillna(0.0).values
        return dd

    # ---------------- planned timetables ---------------------------------
    TYPE_ID = {"slow": 0, "semi-express": 1, "express": 2}
    HEADWAY_MAX = 15.0      # minutes; reproduces bundle/edges.parquet exactly

    @staticmethod
    def _hm2min(s):
        h, m = str(s).split(":")
        return int(h) * 60 + int(m)

    def _frame(self, date, trains, delays):
        """Model input rows for a planned day.

        trains: [{id, type, train_no, stops:[{seq, station, arr, dep}]}]
        delays: {id: [d0, d1, d2]} operator-entered delays at the first
                SEED_LEN stops (None where not reported yet).

        Features follow the bundle's definitions (verified identical on all
        91 recorded days). Delays are only known at seed stops, so every
        later stop starts at 0 and the rollout fills it in.
        """
        day0 = pd.Timestamp(date)
        weekend = int(day0.dayofweek >= 5)
        rows, nid = [], 0
        for t in trains:
            st = t["stops"]
            seeds = list(delays.get(t["id"]) or [])
            seeds += [None] * (self.SEED_LEN - len(seeds))
            dep = [self._hm2min(s["dep"]) for s in st]
            seed_last = dep[min(self.SEED_LEN, len(st)) - 1]
            prev = [0.0, 0.0]
            for k, s in enumerate(st):
                seed = k < self.SEED_LEN
                dl = float(seeds[k] or 0.0) if seed else 0.0
                rows.append(dict(
                    node_id=nid, record_date=day0, train_id=t["id"],
                    train_no=t["train_no"], train_type=t["type"],
                    stop_sequence=int(s["seq"]), station=s["station"], k=k,
                    sched_arrival_ts=day0 + pd.Timedelta(minutes=self._hm2min(s["arr"])),
                    sched_departure_ts=day0 + pd.Timedelta(minutes=dep[k]),
                    delay_min=dl, is_seed=int(seed), obs_delay=dl if seed else 0.0,
                    lag1=prev[0] if k >= 1 else 0.0, lag2=prev[1] if k >= 2 else 0.0,
                    lag1_observed=int(k >= 1), lag2_observed=int(k >= 2),
                    lead_min=float(dep[k] - seed_last) if not seed else 0.0,
                    gap_prev=float(s["seq"] - st[k - 1]["seq"]) if k else 0.0,
                    gap_prev_min=float(dep[k] - dep[k - 1]) if k else 0.0,
                    pos_norm=(int(s["seq"]) - 1) / 37.0,
                    sched_hour=dep[k] / 60.0, is_weekend=weekend,
                    train_type_id=self.TYPE_ID[t["type"]]))
                prev = [dl, prev[0]]
                nid += 1
        return pd.DataFrame(rows)

    def _edges(self, dd):
        """Running edges (consecutive stops) and headway edges.

        Headway rule, reverse-engineered from the bundle and matching all
        5,138 recorded headway edges: at every station s, place each train
        by its departure time (linearly interpolated through stations it
        runs past). For trains adjacent in that order and at most 15 min
        apart, link the leader's last stop at or before s to the follower's
        first stop after s; duplicate links keep the smallest gap.
        """
        src, dst, gap, et = [], [], [], []
        g = dd.groupby("train_id", sort=False)
        tracks = []
        for _, r in g:
            seq = r.stop_sequence.to_numpy()
            t = ((r.sched_departure_ts - r.record_date).dt.total_seconds() / 60).to_numpy()
            nodes = r.node_id.to_numpy()
            src += list(nodes[:-1]); dst += list(nodes[1:])
            gap += list(r.gap_prev_min.to_numpy()[1:]); et += [0] * (len(r) - 1)
            tracks.append((seq, t, nodes))
        hw = {}
        for s in range(1, 39):
            pts = []
            for seq, t, nodes in tracks:
                if s < seq[0] or s >= seq[-1]:
                    continue
                pts.append((float(np.interp(s, seq, t)), nodes[seq <= s][-1], nodes[seq > s][0]))
            pts.sort()
            for a, b in zip(pts, pts[1:]):
                d = b[0] - a[0]
                if 0 < d <= self.HEADWAY_MAX:
                    k = (int(a[1]), int(b[2]))
                    hw[k] = min(d, hw.get(k, 1e9))
        for (a, b), d in hw.items():
            src.append(a); dst.append(b); gap.append(d); et.append(1)
        e = pd.DataFrame(dict(src=np.array(src, dtype="int64"), dst=np.array(dst, dtype="int64"),
                              gap=np.array(gap, dtype="float64"), etype=np.array(et, dtype="int64")))
        e["log_gap"] = np.log1p(e.gap)
        return e

    def plan(self, date, trains, delays):
        """Forecast a planned day. Only trains whose first SEED_LEN delays have
        all been reported get a forecast; the others are still in the graph
        (assumed on time) because they interact through headway edges."""
        trains = [t for t in trains if len(t["stops"]) > self.SEED_LEN]
        if not trains:
            return {}
        dd = self._frame(date, trains, delays)
        g = self._day_tensors(dd, self._edges(dd))
        dd["pred"] = self._rollout(g).numpy()
        out = {}
        for tid, r in dd.groupby("train_id", sort=False):
            seeds = (delays.get(tid) or [])[: self.SEED_LEN]
            if len(seeds) < self.SEED_LEN or any(v is None for v in seeds):
                continue
            fc = []
            for _, z in r.iterrows():
                step = int(z.k) - self.SEED_LEN + 1
                if step < 1:
                    fc.append(None)
                else:
                    b = float(self.band.get(step, self.band.iloc[-1]))
                    fc.append((round(float(z.pred), 1), round(b, 1)))
            out[tid] = fc
        return out

    def running_ratio(self):
        """Typical running time between two stops, per train type, as a
        multiple of the all-stations (slow) time — for drafting timetables."""
        if hasattr(self, "_ratio"):
            return self._ratio
        d = self.d.sort_values(["record_date", "train_id", "stop_sequence"])
        rt = {r["seq"]: r["minutes"] for r in self.route()}
        grp = d.groupby(["record_date", "train_id"])
        d = d.assign(prev_seq=grp.stop_sequence.shift(),
                     run=grp.sched_departure_ts.diff().dt.total_seconds() / 60)
        d = d.dropna(subset=["prev_seq"])
        base = d.stop_sequence.map(rt) - d.prev_seq.astype(int).map(rt)
        d = d.assign(ratio=d.run / base.where(base > 0))
        self._ratio = {str(k): round(float(v), 3) for k, v in
                       d.groupby("train_type", observed=True).ratio.median().items()}
        return self._ratio

    def base_timetable(self):
        """Each service's usual timetable and run days, from the recorded data.
        A weekday counts as a run day when the service ran on at least half
        of the recorded dates for that weekday (record = how many of them)."""
        d = self.d
        wd = (pd.Series(sorted(d.record_date.unique())).dt.dayofweek.value_counts())
        out = {}
        for tid, x in d.groupby("train_id"):
            x = x.sort_values(["record_date", "stop_sequence"])
            pat = x.groupby("record_date").apply(
                lambda y: tuple(zip(y.stop_sequence, y.station,
                                    y.sched_arrival_ts.dt.strftime("%H:%M"),
                                    y.sched_departure_ts.dt.strftime("%H:%M"))),
                include_groups=False)
            usual = pat.value_counts().index[0]
            ran = x.drop_duplicates("record_date").record_date.dt.dayofweek.value_counts()
            days = [int(i) for i in range(7) if ran.get(i, 0) / wd.get(i, 1) >= 0.5]
            record = [[int(ran.get(i, 0)), int(wd.get(i, 0))] for i in range(7)]
            out[str(tid)] = dict(
                id=str(tid), train_no=str(x.train_no.iloc[-1]),
                type=str(x.train_type.iloc[0]), days=days, record=record, custom=False,
                stops=[dict(seq=int(a), station=str(b), arr=c, dep=e) for a, b, c, e in usual])
        return out

    # ---------------- public API ----------------------------------------
    def dates(self):
        return [str(x)[:10] for x in sorted(self.d.record_date.unique())]

    def day_index(self):
        """Every recorded date with how many services, and Tier A services, ran."""
        g = (self.d.drop_duplicates(["record_date", "train_id"])
                   .groupby("record_date").agg(trains=("train_id", "size"),
                                               tier_a=("tier", lambda t: int((t == "A").sum()))))
        return [dict(date=str(d)[:10], trains=int(r.trains), tier_a=int(r.tier_a))
                for d, r in g.iterrows()]

    def services(self, date):
        dd = self.d[self.d.record_date == pd.Timestamp(date)]
        if not len(dd):
            return []
        g = (dd.groupby("train_id")
               .agg(stops=("k", "size"), tier=("tier", "first"),
                    train_type=("train_type", "first"),
                    first_dep=("sched_departure_ts", "min"),
                    origin=("station", "first"),
                    terminus=("station", "last"))
               .reset_index())
        g["first_dep"] = g.first_dep.dt.strftime("%H:%M")
        return g.sort_values("first_dep").to_dict("records")

    def forecast(self, train_id, date, seeds=None, others_on_time=True):
        dd = self.d[self.d.record_date == pd.Timestamp(date)].reset_index(drop=True)
        if not len(dd):
            raise ValueError(f"no data for {date}")
        if train_id not in set(dd.train_id):
            raise ValueError(f"service {train_id} does not run on {date}")
        if seeds is not None:
            dd = self._apply_seeds(dd, train_id, seeds, others_on_time)

        g = self._day_tensors(dd)
        dd["pred"] = self._rollout(g).numpy()
        dd["steps"] = dd.k - self.SEED_LEN + 1

        r = dd[dd.train_id == train_id].sort_values("stop_sequence")
        stops = []
        for _, z in r.iterrows():
            fc = bool(z.steps >= 1) and not pd.isna(z.pred)
            band = float(self.band.get(int(z.steps), np.nan)) if fc else None
            stops.append(dict(
                stop=int(z.stop_sequence),
                station=str(z.station),
                departure=z.sched_departure_ts.strftime("%H:%M"),
                is_seed=bool(z.is_seed),
                forecast=round(float(z.pred), 1) if fc else None,
                band=round(band, 1) if band == band and band is not None else None,
                actual=None if pd.isna(z.delay_min) else round(float(z.delay_min), 1),
            ))
        return dict(train_id=train_id, date=str(date)[:10],
                    seed_len=self.SEED_LEN, stops=stops)

    def replay(self, train_id, date):
        """Seed the three real observed delays, forecast the rest, score it."""
        res = self.forecast(train_id, date, seeds=None, others_on_time=False)
        ev = [s for s in res["stops"]
              if s["forecast"] is not None and s["actual"] is not None]
        if not ev:
            res.update(mae=None, persistence_mae=None, skill=None, n=0)
            return res
        err = [abs(s["forecast"] - s["actual"]) for s in ev]
        seed_val = [s["actual"] for s in res["stops"] if s["is_seed"]][-1]
        herr = [abs(seed_val - s["actual"]) for s in ev]
        mae, mh = float(np.mean(err)), float(np.mean(herr))
        res.update(n=len(ev), mae=round(mae, 3), persistence_mae=round(mh, 3),
                   seed_value=seed_val,
                   skill=round(1 - mae / mh, 3) if mh > 0 else None)
        return res

    # ---------------- dashboard aggregates -------------------------------
    @staticmethod
    def _hm(ts):
        return ts.strftime("%H:%M")

    @staticmethod
    def _mins(ts):
        return int(ts.hour * 60 + ts.minute)

    def day(self, date):
        """Every service on `date`, forecast together in one causal rollout.

        Each train is seeded with its own first SEED_LEN observed delays (the
        Replay framing), so the whole day costs a single rollout.
        """
        key = str(date)[:10]
        cache = self.__dict__.setdefault("_day_cache", {})
        if key in cache:
            return cache[key]
        dd = self.d[self.d.record_date == pd.Timestamp(key)].reset_index(drop=True)
        if not len(dd):
            raise ValueError(f"no data for {key}")
        g = self._day_tensors(dd)
        dd["pred"] = self._rollout(g).numpy()
        dd["steps"] = dd.k - self.SEED_LEN + 1

        trains = []
        for tid, r in dd.groupby("train_id", sort=False):
            r = r.sort_values("stop_sequence")
            stops = []
            for _, z in r.iterrows():
                fc = bool(z.steps >= 1) and not pd.isna(z.pred)
                band = float(self.band.get(int(z.steps), np.nan)) if fc else np.nan
                stops.append(dict(
                    seq=int(z.stop_sequence), station=str(z.station),
                    arr=self._hm(z.sched_arrival_ts), dep=self._hm(z.sched_departure_ts),
                    arr_min=self._mins(z.sched_arrival_ts),
                    dep_min=self._mins(z.sched_departure_ts),
                    is_seed=bool(z.is_seed),
                    forecast=round(float(z.pred), 1) if fc else None,
                    band=None if band != band else round(band, 1),
                    actual=None if pd.isna(z.delay_min) else round(float(z.delay_min), 1)))
            seeds = [s["actual"] for s in stops if s["is_seed"] and s["actual"] is not None]
            last = stops[-1]
            pred_final = last["forecast"] if last["forecast"] is not None else last["actual"]
            trains.append(dict(
                train_id=str(tid), train_no=str(r.train_no.iloc[0]),
                type=str(r.train_type.iloc[0]), tier=str(r.tier.iloc[0]),
                origin=stops[0]["station"], terminus=last["station"],
                sched_start=stops[0]["dep"], sched_end=last["arr"],
                start_min=stops[0]["dep_min"], end_min=last["arr_min"],
                n_stops=len(stops),
                observed=seeds[-1] if seeds else None,
                predicted_final=pred_final, band_final=last["band"],
                actual_final=last["actual"],
                predicted_peak=max((s["forecast"] for s in stops
                                    if s["forecast"] is not None), default=pred_final),
                stops=stops))
        trains.sort(key=lambda t: t["start_min"])

        # the model's headway edges that day: leader's stop -> follower's stop
        at = dd.set_index("node_id")[["train_id", "stop_sequence"]]
        hw = self.E[(self.E.etype == 1) & self.E.src.isin(at.index) & self.E.dst.isin(at.index)]
        headway = [dict(a=str(at.train_id[s]), a_seq=int(at.stop_sequence[s]),
                        b=str(at.train_id[t]), b_seq=int(at.stop_sequence[t]),
                        gap=round(float(g), 1))
                   for s, t, g in zip(hw.src, hw.dst, hw.gap)]
        out = dict(date=key, seed_len=self.SEED_LEN, trains=trains, headway=headway)
        cache[key] = out
        return out

    def route(self):
        """Stations in line order with a typical running time from Colombo Fort,
        taken from all-stations (slow) services — used to space the map."""
        d = self.d
        full = d[d.n_stops == d.n_stops.max()]
        first = full.groupby(["record_date", "train_id"]).sched_departure_ts.transform("min")
        full = full.assign(t=(full.sched_arrival_ts - first).dt.total_seconds() / 60)
        t = full.groupby("stop_sequence").t.median()
        names = d.drop_duplicates("stop_sequence").set_index("stop_sequence").station
        return [dict(seq=int(s), station=str(names[s]), minutes=round(float(max(t.get(s, 0), 0)), 1))
                for s in sorted(names.index)]

    def history(self):
        """Per-service actual outcome for every date: terminal and mean delay.
        Thresholds are applied client-side so Settings can change them."""
        cache = self.__dict__.get("_hist_cache")
        if cache is not None:
            return cache
        d = self.d.sort_values(["record_date", "train_id", "stop_sequence"])
        g = (d.groupby(["record_date", "train_id"])
               .agg(train_no=("train_no", "first"), type=("train_type", "first"),
                    final=("delay_min", "last"), mean=("delay_min", "mean"),
                    peak=("delay_min", "max"))
               .reset_index())
        runs = [dict(date=str(r.record_date)[:10], train_id=str(r.train_id),
                     train_no=str(r.train_no), type=str(r.type),
                     final=round(float(r.final), 1), mean=round(float(r["mean"]), 2),
                     peak=round(float(r.peak), 1))
                for _, r in g.iterrows() if not pd.isna(r.final)]

        # where trains lose time: delay gained between consecutive recorded stops
        # only adjacent stations, so non-stop express runs don't mask the
        # section that actually causes the loss
        grp = d.groupby(["record_date", "train_id"])
        d = d.assign(prev_station=grp.station.shift(),
                     gain=grp.delay_min.diff(),
                     hop=grp.stop_sequence.diff())
        seg = (d[d.hop == 1].dropna(subset=["gain", "prev_station"])
                .groupby(["prev_station", "station"]).gain.agg(["mean", "count"])
                .reset_index())
        seg = seg[seg["count"] >= 10].sort_values("mean", ascending=False).head(8)
        hotspots = [dict(segment=f"{r.prev_station} → {r.station}",
                         gain=round(float(r["mean"]), 2), runs=int(r["count"]))
                    for _, r in seg.iterrows()]
        self._hist_cache = dict(runs=runs, hotspots=hotspots,
                                band=[round(float(v), 2) for v in self.band.values])
        return self._hist_cache

    def info(self):
        c = self.cfg
        return dict(synthetic=bool(c.get("synthetic", False)),
            architecture=c["arch"], parameters=sum(
            p.numel() for p in self.model.parameters()),
            hidden=c["tcfg"]["HIDDEN"], heads=c["tcfg"]["HEADS"],
            layers=c["tcfg"]["LAYERS"], seed_len=c["seed_len"],
            trained_on_days=len(c.get("trained_on", [])),
            val_rollout_mae=round(c.get("val_mae", float("nan")), 3),
            rewire=c["rewire"], target_mode=c["target_mode"],
            n_dates=len(self.dates()),
            n_services=int(self.d.train_id.nunique()),
            n_stations=int(self.d.station.nunique()))
