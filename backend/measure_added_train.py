"""How much do other trains' forecasts move when one train is added?

Uses the live dashboard's own path (Engine._frame -> _edges -> _rollout via
Engine.plan): the timetable is rebuilt from scratch, headway edges are
recomputed, and every reported train is forecast together.

For every recorded day and every train X that ran that day:
    base  = forecast the day's other trains without X
    with  = add X back and forecast again, in three ways:
        unreported  X has no delays yet (the dashboard treats it as on time)
        actual      X reports its real first-3 delays
        late20      X reports 20 min late at its first 3 stops (stress test)
and record, for each other train, how far its forecast moved (max over its
stops). Every other train reports its real first-3 delays, as in Replay.

The total move is split in two by a third run, "isolated": X is in the day's
graph but has no headway links (the other trains keep exactly the links they
had without X).
    norm_shift  base -> isolated. X only changes the graph-wide LayerNorm
                statistics (torch_geometric LayerNorm, mode="graph"): every
                train in the day is normalised together.
    link_shift  isolated -> with. What the headway links to X add.

    python measure_added_train.py      (from backend/)  ->  ../frontend/data/added-train.json
"""
from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
import pandas as pd

from engine import Engine

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "frontend" / "data" / "added-train.json"
VARIANTS = ("unreported", "actual", "late20")


def day_plan(e: Engine, date):
    d = e.d[e.d.record_date == date].sort_values(["train_id", "stop_sequence"])
    trains, seeds, tier = [], {}, {}
    for tid, r in d.groupby("train_id", sort=False, observed=True):
        tid = str(tid)
        trains.append(dict(
            id=tid, type=str(r.train_type.iloc[0]), train_no=str(r.train_no.iloc[0]),
            stops=[dict(seq=int(z.stop_sequence), station=str(z.station),
                        arr=z.sched_arrival_ts.strftime("%H:%M"),
                        dep=z.sched_departure_ts.strftime("%H:%M")) for z in r.itertuples()]))
        seeds[tid] = [float(v) for v in r.delay_min.iloc[: e.SEED_LEN]]
        tier[tid] = str(r.tier.iloc[0])
    return trains, seeds, tier


def plan_edges(e: Engine, date, trains, delays, edges_fn):
    """Engine.plan with the edge set chosen by edges_fn(dd) -> edges."""
    dd = e._frame(date, trains, delays)
    dd["pred"] = e._rollout(e._day_tensors(dd, edges_fn(dd))).numpy()
    out = {}
    for tid, r in dd.groupby("train_id", sort=False):
        out[tid] = [None if k < e.SEED_LEN else (round(float(p), 1),)
                    for k, p in zip(r.k, r.pred)]
    return out


def shifts(base, other):
    """max |change| per train over the stops both forecasts cover."""
    out = {}
    for tid, fa in base.items():
        fb = other.get(tid)
        if not fb:
            continue
        diff = [abs(a[0] - b[0]) for a, b in zip(fa, fb) if a and b]
        out[tid] = max(diff) if diff else 0.0
    return out


def neighbours(e: Engine, trains, x_id, date):
    """Trains that share a headway edge with X (either direction)."""
    dd = e._frame(date, trains, {})
    ed = e._edges(dd)
    hw = ed[ed.etype == 1]
    tid = dd.train_id.to_numpy()
    pairs = set()
    for a, b in zip(hw.src, hw.dst):
        ta, tb = tid[a], tid[b]
        if ta == x_id and tb != x_id:
            pairs.add(tb)
        if tb == x_id and ta != x_id:
            pairs.add(ta)
    return pairs


def main():
    t0 = time.time()
    e = Engine(ROOT / "bundle")
    rows = []
    dates = sorted(e.d.record_date.unique())
    for date in dates:
        date = pd.Timestamp(date)
        trains, seeds, tier = day_plan(e, date)
        trains = [t for t in trains if len(t["stops"]) > e.SEED_LEN]
        for x in trains:
            others = [t for t in trains if t["id"] != x["id"]]
            if not others:
                continue
            full = others + [x]          # X last: the others keep their node ids
            dl0 = {t["id"]: seeds[t["id"]] for t in others}
            base_e = e._edges(e._frame(date, others, dl0))
            base = plan_edges(e, date, others, dl0, lambda dd: base_e)
            nb = neighbours(e, full, x["id"], date)

            def isolated(dd):
                own = dd.node_id[dd.train_id == x["id"]].to_numpy()
                ed = e._edges(dd)
                run_x = ed[(ed.etype == 0) & ed.src.isin(own)]
                return pd.concat([base_e, run_x], ignore_index=True)

            for v in VARIANTS:
                dl = dict(dl0)
                if v == "actual":
                    dl[x["id"]] = seeds[x["id"]]
                elif v == "late20":
                    dl[x["id"]] = [20.0] * e.SEED_LEN
                iso = plan_edges(e, date, full, dl, isolated)
                with_x = plan_edges(e, date, full, dl, e._edges)
                tot, nrm, lnk = shifts(base, with_x), shifts(base, iso), shifts(iso, with_x)
                for tid, m in tot.items():
                    rows.append(dict(date=str(date)[:10], added=x["id"], added_tier=tier[x["id"]],
                                     other=tid, other_tier=tier[tid], variant=v,
                                     neighbour=tid in nb, shift=round(float(m), 4),
                                     norm_shift=round(float(nrm.get(tid, 0)), 4),
                                     link_shift=round(float(lnk.get(tid, 0)), 4)))
        print(f"{str(date)[:10]}  {len(trains)} trains  {time.time() - t0:5.0f}s", flush=True)

    df = pd.DataFrame(rows)

    def summary(x):
        s = x["shift"]
        return dict(pairs=int(len(s)),
                    norm_mean=round(float(x.norm_shift.mean()), 3) if len(s) else None,
                    link_mean=round(float(x.link_shift.mean()), 3) if len(s) else None,
                    link_max=round(float(x.link_shift.max()), 3) if len(s) else None,
                    mean=round(float(s.mean()), 3) if len(s) else None,
                    p95=round(float(s.quantile(.95)), 3) if len(s) else None,
                    max=round(float(s.max()), 3) if len(s) else None,
                    over_0_1=int((s > 0.1).sum()), over_0_5=int((s > 0.5).sum()),
                    over_1=int((s > 1.0).sum()))

    res = dict(
        generated=pd.Timestamp.now().strftime("%Y-%m-%d"),
        days=len(dates), runs=int(df.groupby(["date", "added"]).ngroups),
        variants={v: dict(all=summary(df[df.variant == v]),
                          neighbours=summary(df[(df.variant == v) & df.neighbour]),
                          others=summary(df[(df.variant == v) & ~df.neighbour]))
                  for v in VARIANTS},
        by_added={},
        biggest=[],
    )
    for v in VARIANTS:
        x = df[df.variant == v]
        res["by_added"][v] = [
            dict(added=str(a), runs=int(g.date.nunique()),
                 neighbour_share=round(float(g.neighbour.mean()), 3),
                 mean=round(float(g["shift"].mean()), 3),
                 link_mean=round(float(g.link_shift.mean()), 3),
                 max=round(float(g["shift"].max()), 3))
            for a, g in x.groupby("added")]
    top = df.sort_values("shift", ascending=False).head(10)
    res["biggest"] = top.to_dict("records")
    OUT.write_text(json.dumps(res, indent=1))
    print(json.dumps({v: res["variants"][v] for v in VARIANTS}, indent=1))
    print(top.to_string())
    print(f"wrote {OUT} in {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
