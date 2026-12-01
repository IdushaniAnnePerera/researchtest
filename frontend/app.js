/* SLR-GAT operations dashboard — single-page client, no build step, no CDN. */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const PAGES = { summary: "Summary", trains: "Trains", map: "Map", insights: "Insights", settings: "Settings" };
const TYPE_IMG = { express: "express", "semi-express": "semi-express", slow: "slow" };

const store = {
  get(k, d) { try { const v = localStorage.getItem("slrgat." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("slrgat." + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const S = {
  info: null, dates: [], date: null, day: null, route: null, hist: null,
  sel: new Set(), touched: false, focus: null, whatif: {},
  live: true, fixedMin: null, page: null,
  cfg: Object.assign({ ontime: 5, crit: 15, home: "summary" }, store.get("cfg", {})),
};

/* ------------------------------------------------------------------ api */
async function api(path, body) {
  const opt = body ? { method: "POST", headers: { "Content-Type": "application/json" },
                       body: JSON.stringify(body) } : {};
  const r = await fetch(path, opt);
  if (r.status === 401 && !path.startsWith("/api/auth/password")) {
    location.replace("/login"); throw new Error("not signed in");
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof j.detail === "string" ? j.detail : `${r.status} ${r.statusText}`);
  return j;
}

/* ------------------------------------------------------------- helpers */
const f1 = (x) => (x === null || x === undefined || Number.isNaN(x)) ? "—" : (+x).toFixed(1);
const sgn = (x) => (x === null || x === undefined) ? "—" : (x > 0 ? "+" : "") + f1(x);
const hm = (m) => { m = ((Math.round(m) % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"); };
const status = (d) => d === null || d === undefined ? "ok"
  : d >= S.cfg.crit ? "crit" : d > S.cfg.ontime ? "warn" : "ok";
const STATUS_TXT = { ok: "On time", warn: "Delayed", crit: "Critical" };
const STATUS_COL = { ok: "var(--ok)", warn: "var(--warn)", crit: "var(--crit)" };
const chip = (d) => { const s = status(d); return `<span class="chip ${s}">${STATUS_TXT[s]}</span>`; };
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const pct = (a, b) => b ? Math.round((100 * a) / b) : 0;
const quant = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

function nowMin() {
  if (!S.live && S.fixedMin !== null) return S.fixedMin;
  const d = new Date(); return d.getHours() * 60 + d.getMinutes();
}
const delayAt = (s) => s.forecast ?? s.actual ?? 0;

/* where a train is at minute T: pre / run / done, using timetable + forecast delay */
function trainState(t, T) {
  const st = t.stops, start = t.start_min + delayAt(st[0]);
  const end = t.end_min + delayAt(st[st.length - 1]);
  if (T < start) return { k: "pre", mins: Math.round(start - T), start };
  if (T > end) return { k: "done", end };
  return { k: "run", delay: currentDelay(t, T) };
}
function currentDelay(t, T) {
  let d = delayAt(t.stops[0]);
  for (const s of t.stops) { if (s.dep_min + delayAt(s) <= T) d = delayAt(s); else break; }
  return d;
}
/* "usually running at this time": on the line, or departing within the hour */
function isActive(t, T) { const s = trainState(t, T); return s.k === "run" || (s.k === "pre" && s.mins <= 60); }
const activeIds = () => new Set((S.day?.trains || []).filter((t) => isActive(t, nowMin())).map((t) => t.train_id));
const byId = (id) => S.day.trains.find((t) => t.train_id === id);

/* --------------------------------------------------------------- shell */
function setPage(p) {
  if (!PAGES[p]) p = S.cfg.home;
  S.page = p;
  document.querySelectorAll(".page").forEach((el) => el.classList.toggle("on", el.id === "page-" + p));
  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("on", a.dataset.page === p));
  $("ptitle").textContent = PAGES[p];
  $("app").classList.remove("navopen");
  window.scrollTo(0, 0);
  render();
}
window.addEventListener("hashchange", () => setPage(location.hash.slice(1)));

$("collapse").onclick = () => {
  const c = !$("app").classList.contains("collapsed");
  $("app").classList.toggle("collapsed", c); store.set("collapsed", c);
  $("collapse").setAttribute("aria-label", c ? "Expand sidebar" : "Collapse sidebar");
  $("collapse").querySelector(".lbl").textContent = c ? "Expand" : "Collapse";
};
if (store.get("collapsed", false)) $("collapse").onclick();
$("burger").onclick = () => $("app").classList.toggle("navopen");
document.addEventListener("click", (e) => {
  if ($("app").classList.contains("navopen") && !e.target.closest(".side,.burger")) $("app").classList.remove("navopen");
});

/* clock: live by default; editing the time pins it */
function syncClock() { if (S.live) $("clock").value = hm(nowMin()); $("live").classList.toggle("on", S.live); }
$("clock").addEventListener("change", () => {
  const [h, m] = ($("clock").value || "00:00").split(":").map(Number);
  S.live = false; S.fixedMin = h * 60 + m; onTimeChange();
});
$("live").onclick = () => { S.live = true; onTimeChange(); };
function onTimeChange() {
  syncClock();
  if (!S.touched) S.sel = activeIds();
  render();
}
setInterval(() => { if (S.live && S.day) { const before = $("clock").value; syncClock();
  if ($("clock").value !== before) onTimeChange(); } }, 10000);

$("date").onchange = () => loadDay($("date").value);

/* ------------------------------------------------------------- loading */
async function loadDay(date) {
  S.date = date; S.whatif = {}; S.wiSeeds = {}; S.touched = false; S.focus = null;
  $("psub").textContent = "loading…";
  try {
    S.day = await api(`/api/day?date=${encodeURIComponent(date)}`);
    S.sel = activeIds();
    document.querySelectorAll(".seedn").forEach((e) => (e.textContent = S.day.seed_len));
  } catch (e) { S.day = null; $("banner").textContent = e.message; }
  render();
}

function headerSub() {
  if (!S.day) return "no data";
  const d = new Date(S.date + "T00:00:00");
  return `${d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}`
    + ` · ${S.day.trains.length} services`;
}

function render() {
  $("psub").textContent = headerSub();
  if (!S.day && S.page !== "settings") return;
  ({ summary: renderSummary, trains: renderTrains, map: renderMap,
     insights: renderInsights, settings: renderSettings })[S.page]?.();
}

/* ============================================================ SUMMARY */
function renderSummary() {
  const T = nowMin(), tr = S.day.trains;
  const preds = tr.map((t) => t.predicted_final);
  const n = { ok: 0, warn: 0, crit: 0 }; preds.forEach((p) => n[status(p)]++);
  const avg = mean(preds.filter((p) => p !== null));
  const worst = tr.reduce((a, t) => (a === null || t.predicted_final > a.predicted_final ? t : a), null);
  const running = tr.filter((t) => trainState(t, T).k === "run");
  const total = tr.length;

  $("kpis").innerHTML = [
    ["Total trains", total, `scheduled this day`, "var(--navy2)"],
    ["On time", n.ok, `${pct(n.ok, total)}% · arrive ≤ ${S.cfg.ontime} min late`, "var(--ok)"],
    ["Delayed", n.warn, `${pct(n.warn, total)}% · ${S.cfg.ontime}–${S.cfg.crit} min late`, "var(--warn)"],
    ["Critical", n.crit, `${pct(n.crit, total)}% · ≥ ${S.cfg.crit} min late`, "var(--crit)"],
    ["Average delay", `${f1(avg)}<small style="display:inline;font-size:14px"> min</small>`,
      worst ? `worst: ${esc(worst.train_no)} ${sgn(worst.predicted_final)} min` : "", "var(--red)"],
    ["Running now", running.length, `on the line at ${hm(T)}`, "#fff"],
  ].map(([k, v, s, c]) => `<div class="kpi" style="--k:${c}"><span>${k}</span><b class="num">${v}</b><small>${s}</small></div>`).join("");

  $("splithint").textContent = `Predicted arrival status of all ${total} services.`;
  $("split").innerHTML = ["ok", "warn", "crit"].map((k) =>
    `<i style="width:${(100 * n[k]) / Math.max(1, total)}%;background:${STATUS_COL[k]}" title="${STATUS_TXT[k]}: ${n[k]}"></i>`).join("");
  $("splitlegend").innerHTML = ["ok", "warn", "crit"].map((k) =>
    `<span><i style="background:${STATUS_COL[k]}"></i>${STATUS_TXT[k]} ${n[k]}</span>`).join("");

  const rows = [...tr].sort((a, b) => (b.predicted_final ?? 0) - (a.predicted_final ?? 0));
  const max = Math.max(S.cfg.crit * 1.4, ...rows.map((t) => (t.predicted_final ?? 0) + (t.band_final ?? 0)));
  $("sumtbl").innerHTML = `<tr><th>Train</th><th>Route</th><th>Scheduled</th><th>Delay so far</th>
      <th style="min-width:200px">Predicted arrival delay</th><th>Expected arrival</th><th>Status</th></tr>`
    + rows.map((t) => {
      const p = t.predicted_final ?? 0, b = t.band_final ?? 0, s = status(p);
      return `<tr class="click" data-id="${esc(t.train_id)}">
        <td><div class="tno num">${esc(t.train_no)}</div><span class="chip type">${esc(t.type)}</span></td>
        <td class="route">${esc(t.origin)} → ${esc(t.terminus)}<br><small>${t.n_stops} stops</small></td>
        <td class="num">${t.sched_start} – ${t.sched_end}</td>
        <td class="num">${sgn(t.observed)} min<br><small class="note">after ${S.day.seed_len} stops</small></td>
        <td><div style="display:flex;align-items:center;gap:12px">
          <div class="bar" style="flex:1"><i style="width:${(100 * Math.max(0, p)) / max}%;background:${STATUS_COL[s]}"></i>
            ${b ? `<em style="left:${(100 * Math.max(0, p - b)) / max}%;width:${(100 * (Math.min(max, p + b) - Math.max(0, p - b))) / max}%"></em>` : ""}</div>
          <b class="num" style="min-width:86px">${sgn(p)} <small class="note">±${f1(b)}</small></b></div></td>
        <td class="num"><b>${hm(t.end_min + p)}</b><br><small class="note">at ${esc(t.terminus)}</small></td>
        <td>${chip(p)}</td></tr>`;
    }).join("");
  $("sumtbl").querySelectorAll("tr.click").forEach((r) => (r.onclick = () => openTrain(r.dataset.id)));
}

function openTrain(id) {
  S.sel.add(id); S.touched = true; S.focus = id;
  location.hash = "#trains";
  setTimeout(() => $("detail").scrollIntoView({ behavior: "smooth", block: "start" }), 60);
}

/* ============================================================= TRAINS */
function renderTrains() {
  const T = nowMin(), tr = S.day.trains, act = activeIds();
  $("tcount").textContent = `${tr.length} trains · ${S.sel.size} selected`;
  if (act.size) {
    $("tnote").textContent = `— ${act.size} running or departing within the hour at ${hm(T)}`;
  } else {
    const next = tr.filter((t) => t.start_min > T).sort((a, b) => a.start_min - b.start_min)[0];
    $("tnote").textContent = `— no trains around ${hm(T)}` + (next ? `; next departure ${next.sched_start} (${next.train_no})` : "");
  }

  $("tgrid").innerHTML = tr.map((t) => {
    const st = trainState(t, T), sel = S.sel.has(t.train_id);
    const stTxt = st.k === "run" ? `Running · ${sgn(st.delay)} min`
      : st.k === "pre" ? (st.mins <= 60 ? `Departs in ${st.mins} min` : `Departs ${hm(st.start)}`)
      : "Arrived";
    return `<button class="tbox${sel ? " sel" : ""}" type="button" data-id="${esc(t.train_id)}" aria-pressed="${sel}">
      <div class="ph" style="background-image:url('/static/img/${TYPE_IMG[t.type] || "express"}.jpg');background-position:${t.type === "express" ? "72% 70%" : t.type === "slow" ? "30% 60%" : "40% 50%"}">
        <span class="badge">${esc(t.type)}</span>
        <span class="tick"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"/></svg></span>
        <span class="st ${st.k === "run" ? "run" : ""}"><i></i>${stTxt}</span>
      </div>
      <div class="bd">
        <div class="no num">${esc(t.train_no)}<small>${t.n_stops} stops</small></div>
        <div class="leg">
          <span class="dot"></span><b>${esc(t.origin)}</b><span class="tm">${t.sched_start}</span>
          <span class="ln"></span><span></span><span></span>
          <span class="dot end"></span><b>${esc(t.terminus)}</b><span class="tm">${t.sched_end}</span>
        </div>
        <div class="pred"><span>Predicted arrival</span>
          <b class="num">${sgn(t.predicted_final)} min · ${hm(t.end_min + (t.predicted_final ?? 0))}</b></div>
      </div></button>`;
  }).join("");
  $("tgrid").querySelectorAll(".tbox").forEach((b) => (b.onclick = () => {
    const id = b.dataset.id; S.touched = true;
    if (S.sel.has(id)) { S.sel.delete(id); if (S.focus === id) S.focus = null; }
    else { S.sel.add(id); S.focus = id; }
    renderTrains();
  }));
  renderDetail();
}

$("selnow").onclick = () => { S.sel = activeIds(); S.touched = false; renderTrains(); };
$("selclear").onclick = () => { S.sel = new Set(); S.touched = true; S.focus = null; renderTrains(); };

function renderDetail() {
  const ids = S.day.trains.filter((t) => S.sel.has(t.train_id)).map((t) => t.train_id);
  if (!ids.length) { $("dtabs").innerHTML = ""; $("dbody").innerHTML = `<div class="empty">Select one or more trains above to see their forecast.</div>`; return; }
  if (!ids.includes(S.focus)) S.focus = ids[0];
  $("dtabs").innerHTML = ids.map((id) => `<button class="tab${id === S.focus ? " on" : ""}" data-id="${esc(id)}">${esc(byId(id).train_no)}</button>`).join("");
  $("dtabs").querySelectorAll(".tab").forEach((b) => (b.onclick = () => { S.focus = b.dataset.id; renderDetail(); }));

  const t = byId(S.focus), st = t.stops;
  const ev = st.filter((s) => s.forecast !== null && s.actual !== null);
  const seedLast = [...st].reverse().find((s) => s.is_seed)?.actual ?? 0;
  const mae = mean(ev.map((s) => Math.abs(s.forecast - s.actual)));
  const pmae = mean(ev.map((s) => Math.abs(seedLast - s.actual)));
  const skill = mae !== null && pmae ? 1 - mae / pmae : null;
  const seeds = S.wiSeeds?.[t.train_id] || st.filter((s) => s.is_seed).map((s) => s.actual ?? 0);
  const wi = S.whatif[t.train_id];

  $("dbody").innerHTML = `
    <div class="stats">
      <div><b class="num">${sgn(t.observed)}</b><span>delay after ${S.day.seed_len} stops</span></div>
      <div><b class="num" style="color:${STATUS_COL[status(t.predicted_final)]}">${sgn(t.predicted_final)} <small class="note">±${f1(t.band_final)}</small></b><span>predicted at ${esc(t.terminus)}</span></div>
      <div><b class="num">${sgn(t.actual_final)}</b><span>actual at ${esc(t.terminus)}</span></div>
      <div><b class="num">${f1(mae)}</b><span>forecast error (MAE)</span></div>
      <div><b class="num" style="color:${skill > 0 ? "var(--ok)" : "var(--warn)"}">${skill === null ? "—" : sgn(skill * 100).replace(".0", "") + "%"}</b><span>vs. carry-forward</span></div>
      ${wi ? `<div><b class="num" style="color:#8fb0ff">${sgn(wi[wi.length - 1].forecast)}</b><span>what-if at ${esc(t.terminus)}</span></div>` : ""}
    </div>
    ${skill !== null && skill <= 0 ? `<p class="note" style="margin:-4px 0 10px">On this run simply carrying the current delay forward did better — the model expects delay to build up, which is wrong on quiet runs.</p>` : ""}
    <div id="dchart"></div>
    <div class="legend" style="margin-top:6px">
      <span><i style="background:var(--red)"></i>forecast</span><span><i style="background:rgba(226,35,63,.3)"></i>± measured error</span>
      <span><i style="background:#fff"></i>actual</span>${wi ? `<span><i style="background:#8fb0ff"></i>what-if</span>` : ""}</div>
    <div class="whatif">
      ${seeds.map((v, i) => `<label>Stop ${i + 1} delay<input class="in wi" type="number" step="1" value="${v}"></label>`).join("")}
      <button class="btn red" id="wirun" type="button">What-if forecast</button>
      ${wi ? `<button class="btn" id="wireset" type="button">Clear what-if</button>` : ""}
      <span class="note" id="wimsg">Enter the delays you observe at the first ${S.day.seed_len} stops.</span>
    </div>
    <div class="stoptbl"><table><tr><th>#</th><th>Station</th><th>Arr</th><th>Dep</th><th>Forecast</th><th>±</th><th>Actual</th>${wi ? "<th>What-if</th>" : ""}</tr>
      ${st.map((s, i) => `<tr class="${s.is_seed ? "seed" : ""}"><td>${s.seq}</td><td>${esc(s.station)}</td><td class="num">${s.arr}</td><td class="num">${s.dep}</td>
        <td class="num">${s.is_seed ? "seed" : f1(s.forecast)}</td><td class="num">${s.band ? "±" + f1(s.band) : ""}</td><td class="num">${f1(s.actual)}</td>
        ${wi ? `<td class="num">${f1(wi[i]?.forecast)}</td>` : ""}</tr>`).join("")}</table></div>`;
  $("dchart").innerHTML = lineChart(st, wi);

  $("wirun").onclick = async () => {
    const v = [...document.querySelectorAll(".wi")].map((i) => parseFloat(i.value || "0"));
    $("wirun").disabled = true; $("wimsg").textContent = "Forecasting…";
    try {
      const r = await api("/api/forecast", { train_id: t.train_id, date: S.date, seeds: v });
      S.whatif[t.train_id] = r.stops; (S.wiSeeds ||= {})[t.train_id] = v; renderDetail();
    } catch (e) { $("wimsg").textContent = e.message; $("wirun").disabled = false; }
  };
  if ($("wireset")) $("wireset").onclick = () => { delete S.whatif[t.train_id]; delete S.wiSeeds[t.train_id]; renderDetail(); };
}

function lineChart(st, wi) {
  const W = 900, H = 300, L = 70, R = 14, T = 14, B = 80;
  const vals = [S.cfg.crit];
  st.forEach((s) => { if (s.forecast !== null) vals.push(s.forecast + (s.band || 0)); if (s.actual !== null) vals.push(s.actual); });
  (wi || []).forEach((s) => s.forecast !== null && vals.push(s.forecast + (s.band || 0)));
  const yMax = Math.max(5, Math.ceil(Math.max(...vals) / 5) * 5), n = st.length;
  const px = (i) => L + (i / Math.max(1, n - 1)) * (W - L - R), py = (v) => T + (1 - Math.max(0, v) / yMax) * (H - T - B);
  const fc = st.map((s, i) => [s, i]).filter(([s]) => s.forecast !== null);
  let g = "";
  for (let k = 0; k <= 5; k++) { const v = (yMax / 5) * k, y = py(v);
    g += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="rgba(255,255,255,.07)"/><text x="${L - 8}" y="${y + 4}" text-anchor="end" font-size="11" fill="#8e98b0">${v.toFixed(0)}</text>`; }
  const cy = py(S.cfg.crit);
  g += `<line x1="${L}" x2="${W - R}" y1="${cy}" y2="${cy}" stroke="var(--crit)" stroke-dasharray="4 4" opacity=".5"/><text x="${W - R}" y="${cy - 5}" text-anchor="end" font-size="10" fill="var(--crit)">critical ${S.cfg.crit} min</text>`;
  const area = fc.length ? fc.map(([s, i]) => `${px(i)},${py(s.forecast + (s.band || 0))}`).concat(
    [...fc].reverse().map(([s, i]) => `${px(i)},${py(s.forecast - (s.band || 0))}`)).join(" ") : "";
  // forecast line starts from the last seed so it reads as a continuation
  const lastSeed = st.map((s, i) => [s, i]).filter(([s]) => s.is_seed).pop();
  const fpts = (lastSeed && lastSeed[0].actual !== null ? [[{ forecast: lastSeed[0].actual }, lastSeed[1]]] : []).concat(fc);
  const path = (pts, key) => pts.map(([s, i], k) => `${k ? "L" : "M"}${px(i)},${py(s[key])}`).join("");
  const act = st.map((s, i) => [s, i]).filter(([s]) => s.actual !== null);
  let wiPath = "";
  if (wi) { const w = wi.map((s, i) => [s, i]).filter(([s]) => s.forecast !== null);
    wiPath = `<path d="${path(w, "forecast")}" fill="none" stroke="#8fb0ff" stroke-width="2.2" stroke-dasharray="6 4"/>`; }
  const every = Math.max(1, Math.ceil(n / 18));
  const xl = st.map((s, i) => (i % every && i !== n - 1) ? "" :
    `<text x="${px(i)}" y="${H - B + 14}" font-size="10" fill="#8e98b0" text-anchor="end" transform="rotate(-40 ${px(i)} ${H - B + 14})">${esc(s.station)}</text>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block" role="img" aria-label="Delay forecast along the route">
    ${g}<polygon points="${area}" fill="rgba(226,35,63,.18)"/>
    <path d="${path(act, "actual")}" fill="none" stroke="#fff" stroke-width="1.8" opacity=".85"/>
    ${act.map(([s, i]) => `<circle cx="${px(i)}" cy="${py(s.actual)}" r="${s.is_seed ? 4 : 2.4}" fill="#fff"><title>${esc(s.station)}: actual ${f1(s.actual)} min</title></circle>`).join("")}
    <path d="${path(fpts, "forecast")}" fill="none" stroke="var(--red)" stroke-width="2.6"/>
    ${fc.map(([s, i]) => `<circle cx="${px(i)}" cy="${py(s.forecast)}" r="3" fill="var(--red)"><title>${esc(s.station)}: forecast ${f1(s.forecast)} ± ${f1(s.band)} min</title></circle>`).join("")}
    ${wiPath}${xl}
    <text x="${L}" y="${T - 2}" font-size="10" fill="#8e98b0">min late</text></svg>`;
}

/* ================================================================ MAP */
function renderMap() {
  const T = nowMin(), route = S.route, tr = S.day.trains;
  $("maptime").textContent = hm(T);
  const rmin = Object.fromEntries(route.map((r) => [r.seq, r.minutes]));
  const total = route[route.length - 1].minutes || 1;
  const H = Math.max(640, route.length * 24), top = 24, bot = 24, X = 210, W = 640;
  const y = (m) => top + (m / total) * (H - top - bot);

  const pos = (t) => {
    const st = t.stops;
    for (let i = 0; i < st.length; i++) {
      const d = delayAt(st[i]), a = st[i].arr_min + d, dp = st[i].dep_min + d;
      if (i > 0 && T < a) {
        const pd = st[i - 1].dep_min + delayAt(st[i - 1]);
        const fr = Math.min(1, Math.max(0, (T - pd) / Math.max(1, a - pd)));
        return rmin[st[i - 1].seq] + fr * (rmin[st[i].seq] - rmin[st[i - 1].seq]);
      }
      if (T <= dp) return rmin[st[i].seq];
    }
    return rmin[st[st.length - 1].seq];
  };

  const on = [], pre = [], done = [];
  tr.forEach((t) => { const s = trainState(t, T);
    (s.k === "run" ? on : s.k === "pre" ? pre : done).push({ t, s }); });
  on.forEach((o) => (o.y = y(pos(o.t))));
  on.sort((a, b) => a.y - b.y);
  let last = -99; on.forEach((o) => { o.ly = Math.max(o.y, last + 30); last = o.ly; });

  let svg = `<line x1="${X}" x2="${X}" y1="${y(0)}" y2="${y(total)}" stroke="rgba(255,255,255,.25)" stroke-width="6" stroke-linecap="round"/>
    <line x1="${X}" x2="${X}" y1="${y(0)}" y2="${y(total)}" stroke="#0d1733" stroke-width="2" stroke-dasharray="6 6"/>`;
  route.forEach((r, i) => {
    const yy = y(r.minutes), major = i === 0 || i === route.length - 1 || ["Maradana", "Ragama", "Gampaha", "Veyangoda", "Mirigama", "Polgahawela"].includes(r.station);
    svg += `<circle cx="${X}" cy="${yy}" r="${major ? 6 : 3.5}" fill="${major ? "#fff" : "#0d1733"}" stroke="#fff" stroke-width="2"/>
      <text x="${X - 16}" y="${yy + 4}" text-anchor="end" font-size="${major ? 12.5 : 11}" font-weight="${major ? 700 : 400}" fill="${major ? "#fff" : "#8e98b0"}">${esc(r.station)}</text>`;
  });
  on.forEach(({ t, s, y: yy, ly }) => {
    const sel = S.sel.has(t.train_id), c = sel ? "var(--red)" : "#fff", tc = sel ? "#fff" : "#0b1020";
    const lbl = `${t.train_no} · ${sgn(s.delay)} min`;
    svg += `<path d="M${X + 10} ${yy} L${X + 40} ${ly} L${X + 54} ${ly}" fill="none" stroke="${c}" stroke-width="1.5" opacity=".8"/>
      <g style="cursor:pointer" data-id="${esc(t.train_id)}">
      <circle cx="${X}" cy="${yy}" r="10" fill="${c}" stroke="#060b1a" stroke-width="3"/>
      <rect x="${X + 54}" y="${ly - 12}" rx="7" width="${lbl.length * 7.4 + t.type.length * 6 + 28}" height="24" fill="${c}"/>
      <text x="${X + 64}" y="${ly + 4.5}" font-size="12.5" font-weight="700" fill="${tc}">${esc(lbl)}</text>
      <text x="${X + 64 + lbl.length * 7.4 + 6}" y="${ly + 4.5}" font-size="10.5" fill="${tc}" opacity=".7">${esc(t.type)}</text></g>`;
  });
  $("map").innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;max-width:760px;height:auto;display:block" role="img" aria-label="Schematic line map with train positions">${svg}</svg>`
    + (on.length ? "" : `<p class="empty" style="padding:10px 0 0">No trains on the line at ${hm(T)}. Change the time at the top to see positions.</p>`);
  $("map").querySelectorAll("g[data-id]").forEach((g) => (g.onclick = () => openTrain(g.dataset.id)));

  const row = (t, right) => `<div class="mrow${S.sel.has(t.train_id) ? " sel" : ""}"><span><b>${esc(t.train_no)}</b> <span class="note">${esc(t.type)}</span></span><span class="num">${right}</span></div>`;
  $("mlist").innerHTML = `<h4>On the line (${on.length})</h4>${on.map(({ t, s }) => row(t, `${sgn(s.delay)} min`)).join("") || `<p class="note">None</p>`}
    <h4>Waiting to depart (${pre.length})</h4>${pre.sort((a, b) => a.s.mins - b.s.mins).map(({ t, s }) => row(t, `${hm(s.start)} · in ${s.mins} min`)).join("") || `<p class="note">None</p>`}
    <h4>Arrived (${done.length})</h4>${done.map(({ t, s }) => row(t, `${hm(s.end)} · ${sgn(t.predicted_final)}`)).join("") || `<p class="note">None</p>`}`;
}

/* =========================================================== INSIGHTS */
function renderInsights() {
  const tr = S.day.trains, H = S.hist, on = (d) => d <= S.cfg.ontime;
  const preds = tr.map((t) => t.predicted_final ?? 0);
  const dates = [...new Set(H.runs.map((r) => r.date))].sort();
  const last30 = dates.slice(-30);
  const daily = last30.map((d) => { const rs = H.runs.filter((r) => r.date === d);
    return { d, p: pct(rs.filter((r) => on(r.final)).length, rs.length), avg: mean(rs.map((r) => r.final)) }; });
  const avgPunct = mean(daily.map((x) => x.p));
  const todayP = pct(preds.filter(on).length, tr.length);
  const worst = tr.reduce((a, t) => (!a || t.predicted_final > a.predicted_final ? t : a), null);

  $("ikpis").innerHTML = [
    ["Punctuality (forecast)", `${todayP}%`, `30-day actual average ${Math.round(avgPunct)}%`, todayP >= avgPunct ? "var(--ok)" : "var(--warn)"],
    ["Delay-minutes at arrival", Math.round(preds.reduce((a, b) => a + Math.max(0, b), 0)), `total across ${tr.length} services`, "var(--red)"],
    ["Most delayed service", worst ? esc(worst.train_no) : "—", worst ? `${sgn(worst.predicted_final)} min at ${esc(worst.terminus)}` : "", "var(--crit)"],
    ["Forecast margin at arrival", `±${f1(mean(tr.map((t) => t.band_final ?? 0)))}`, "average measured error, minutes", "var(--navy2)"],
  ].map(([k, v, s, c]) => `<div class="kpi" style="--k:${c}"><span>${k}</span><b class="num">${v}</b><small>${s}</small></div>`).join("");

  // trend
  { const W = 640, Hh = 220, L = 36, R = 12, T = 12, B = 34, n = daily.length;
    const px = (i) => L + (i / Math.max(1, n - 1)) * (W - L - R), py = (v) => T + (1 - v / 100) * (Hh - T - B);
    let s = ""; [0, 25, 50, 75, 100].forEach((v) => (s += `<line x1="${L}" x2="${W - R}" y1="${py(v)}" y2="${py(v)}" stroke="rgba(255,255,255,.07)"/><text x="${L - 6}" y="${py(v) + 4}" font-size="10" text-anchor="end" fill="#8e98b0">${v}%</text>`));
    s += `<line x1="${L}" x2="${W - R}" y1="${py(avgPunct)}" y2="${py(avgPunct)}" stroke="#fff" stroke-dasharray="4 4" opacity=".4"/>`;
    s += `<path d="${daily.map((x, i) => `${i ? "L" : "M"}${px(i)},${py(x.p)}`).join("")}" fill="none" stroke="var(--red)" stroke-width="2.4"/>`;
    s += daily.map((x, i) => `<circle cx="${px(i)}" cy="${py(x.p)}" r="${x.d === S.date ? 6 : 3}" fill="${x.d === S.date ? "#fff" : "var(--red)"}"><title>${x.d}: ${x.p}% on time, avg ${f1(x.avg)} min</title></circle>`).join("");
    [0, Math.floor(n / 2), n - 1].forEach((i) => daily[i] && (s += `<text x="${px(i)}" y="${Hh - 10}" font-size="10" text-anchor="middle" fill="#8e98b0">${daily[i].d.slice(5)}</text>`));
    $("trend").innerHTML = `<svg viewBox="0 0 ${W} ${Hh}" style="width:100%;height:auto">${s}</svg><div class="legend"><span><i style="background:var(--red)"></i>daily on-time %</span><span><i style="background:#fff;opacity:.5"></i>30-day average ${Math.round(avgPunct)}%</span></div>`; }

  // hotspots
  const hmax = Math.max(...H.hotspots.map((h) => h.gain), 1);
  $("hot").innerHTML = H.hotspots.map((h) => `<div style="margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px"><span>${esc(h.segment)}</span><b class="num">+${f1(h.gain)} min</b></div>
      <div class="bar"><i style="width:${(100 * Math.max(0, h.gain)) / hmax}%;background:linear-gradient(90deg,var(--red3),var(--red))"></i></div></div>`).join("")
    || `<p class="note">Not enough data.</p>`;

  // by type
  const types = ["slow", "semi-express", "express"];
  const rows = types.map((ty) => ({ ty, today: mean(tr.filter((t) => t.type === ty).map((t) => t.predicted_final ?? 0)),
    hist: mean(H.runs.filter((r) => r.type === ty).map((r) => r.final)) })).filter((r) => r.hist !== null);
  const tmax = Math.max(1, ...rows.flatMap((r) => [r.today ?? 0, r.hist ?? 0]));
  $("bytype").innerHTML = rows.map((r) => `<div style="margin-bottom:14px"><div style="font-weight:700;text-transform:capitalize;margin-bottom:6px">${r.ty}</div>
      <div style="display:grid;grid-template-columns:70px 1fr 60px;gap:8px;align-items:center;font-size:12px">
        <span class="note">This day</span><div class="bar"><i style="width:${(100 * (r.today ?? 0)) / tmax}%;background:var(--red)"></i></div><b class="num">${r.today === null ? "—" : sgn(r.today)}</b>
        <span class="note">Typical</span><div class="bar"><i style="width:${(100 * r.hist) / tmax}%;background:#fff"></i></div><b class="num">${sgn(r.hist)}</b>
      </div></div>`).join("");

  // confidence
  { const b = H.band, W = 640, Hh = 190, L = 36, R = 12, T = 12, B = 30, n = b.length, ym = Math.ceil(Math.max(...b) / 2) * 2;
    const px = (i) => L + (i / Math.max(1, n - 1)) * (W - L - R), py = (v) => T + (1 - v / ym) * (Hh - T - B);
    let s = ""; for (let v = 0; v <= ym; v += ym / 4) s += `<line x1="${L}" x2="${W - R}" y1="${py(v)}" y2="${py(v)}" stroke="rgba(255,255,255,.07)"/><text x="${L - 6}" y="${py(v) + 4}" font-size="10" text-anchor="end" fill="#8e98b0">±${v.toFixed(0)}</text>`;
    s += `<path d="M${px(0)},${py(0)} ${b.map((v, i) => `L${px(i)},${py(v)}`).join("")} L${px(n - 1)},${py(0)}Z" fill="rgba(226,35,63,.18)"/>`;
    s += `<path d="${b.map((v, i) => `${i ? "L" : "M"}${px(i)},${py(v)}`).join("")}" fill="none" stroke="var(--red)" stroke-width="2.2"/>`;
    [0, 4, 9, 19, n - 1].filter((i) => i < n).forEach((i) => (s += `<text x="${px(i)}" y="${Hh - 8}" font-size="10" text-anchor="middle" fill="#8e98b0">${i + 1}</text>`));
    $("conf").innerHTML = `<svg viewBox="0 0 ${W} ${Hh}" style="width:100%;height:auto">${s}</svg><p class="note" style="margin:4px 0 0">Stops ahead of the last observed stop → typical error in minutes. 1 stop ahead: ±${f1(b[0])}; 10 ahead: ±${f1(b[Math.min(9, n - 1)])}; ${n} ahead: ±${f1(b[n - 1])}.</p>`; }

  // reliability
  const ids = [...new Set(H.runs.map((r) => r.train_id))];
  const rel = ids.map((id) => { const rs = H.runs.filter((r) => r.train_id === id), fin = rs.map((r) => r.final);
    return { id, no: [...new Set(rs.map((r) => r.train_no))].join(" / "), type: rs[0].type, n: rs.length,
      ot: pct(fin.filter(on).length, rs.length), crit: pct(fin.filter((d) => d >= S.cfg.crit).length, rs.length),
      avg: mean(fin), p90: quant(fin, 0.9), worst: Math.max(...fin) }; }).sort((a, b) => a.ot - b.ot);
  $("reltbl").innerHTML = `<tr><th>Service</th><th>Type</th><th>Runs</th><th>On time</th><th>Critical</th><th>Avg arrival delay</th><th>90% of runs within</th><th>Worst</th></tr>`
    + rel.map((r) => `<tr><td class="tno num">${esc(r.no)}</td><td><span class="chip type">${esc(r.type)}</span></td><td class="num">${r.n}</td>
      <td><div style="display:flex;align-items:center;gap:8px"><div class="bar" style="min-width:80px;flex:1"><i style="width:${r.ot}%;background:${r.ot >= 70 ? "var(--ok)" : r.ot >= 40 ? "var(--warn)" : "var(--crit)"}"></i></div><b class="num">${r.ot}%</b></div></td>
      <td class="num">${r.crit}%</td><td class="num">${sgn(r.avg)} min</td><td class="num">${sgn(r.p90)} min</td><td class="num">${sgn(r.worst)} min</td></tr>`).join("");
}

/* =========================================================== SETTINGS */
function renderSettings() {
  $("s-ontime").value = S.cfg.ontime; $("s-crit").value = S.cfg.crit; $("s-home").value = S.cfg.home;
  const i = S.info;
  if (i && i.loaded !== false) {
    $("s-model").innerHTML = [["Architecture", `${String(i.architecture).toUpperCase()} · ${i.layers} layers · ${i.heads} heads`],
      ["Parameters", i.parameters?.toLocaleString()], ["Seed stops", i.seed_len], ["Trained on", `${i.trained_on_days} days`],
      ["Validation MAE", `${i.val_rollout_mae} min`], ["Data", `${i.n_dates} days · ${i.n_services} services · ${i.n_stations} stations`],
      ["Status", i.synthetic ? "Synthetic test weights" : "Trained model"]]
      .map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
  }
}
$("s-save").onclick = () => {
  const o = parseFloat($("s-ontime").value), c = parseFloat($("s-crit").value), m = $("s-msg");
  if (!(o >= 0) || !(c > o)) { m.className = "msg err"; m.textContent = "Critical must be greater than the on-time limit."; return; }
  S.cfg = { ontime: o, crit: c, home: $("s-home").value }; store.set("cfg", S.cfg);
  m.className = "msg ok"; m.textContent = "Saved.";
};
$("pwform").onsubmit = async (e) => {
  e.preventDefault(); const m = $("pw-msg");
  if ($("pw-new").value !== $("pw-new2").value) { m.className = "msg err"; m.textContent = "New passwords do not match."; return; }
  try {
    await api("/api/auth/password", { current: $("pw-cur").value, new: $("pw-new").value });
    m.className = "msg ok"; m.textContent = "Password updated."; $("pwform").reset();
  } catch (err) { m.className = "msg err"; m.textContent = err.message.includes("422") ? "New password must be at least 8 characters." : err.message; }
};

/* =============================================================== init */
(async function init() {
  const qt = new URLSearchParams(location.search).get("t");   // e.g. /?t=17:05 for demos
  if (qt && /^\d{1,2}:\d{2}$/.test(qt)) { const [h, m] = qt.split(":").map(Number); S.live = false; S.fixedMin = h * 60 + m; }
  syncClock();
  if (!S.live) $("clock").value = hm(S.fixedMin);
  api("/api/auth/me").then((m) => { $("whoami").textContent = "· " + m.user; $("s-user").textContent = m.user; }).catch(() => {});
  try {
    S.info = await api("/api/info");
    if (!S.info.loaded) { $("banner").textContent = `Model bundle not loaded: ${S.info.error}`; setPage(location.hash.slice(1)); return; }
    if (S.info.synthetic) $("banner").innerHTML = "<b>Synthetic bundle loaded.</b> These weights are random and the numbers are meaningless.";
    [S.dates, S.route, S.hist] = await Promise.all([api("/api/dates"), api("/api/route"), api("/api/history")]);
    // default to the most recent recorded day that falls on today's weekday
    const wd = new Date().getDay();
    const same = S.dates.filter((d) => new Date(d + "T00:00:00").getDay() === wd);
    const def = same[same.length - 1] || S.dates[S.dates.length - 1];
    $("date").innerHTML = [...S.dates].reverse().map((d) => {
      const x = new Date(d + "T00:00:00");
      return `<option value="${d}">${x.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}</option>`;
    }).join("");
    $("date").value = def;
    S.page = PAGES[location.hash.slice(1)] ? location.hash.slice(1) : S.cfg.home;
    await loadDay(def);
    setPage(S.page);
  } catch (e) { $("banner").textContent = e.message; }
})();
