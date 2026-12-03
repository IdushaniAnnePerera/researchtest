/* SLR-GAT operations dashboard — single-page client, no build step, no CDN.
 *
 * Live operation: the operator reports each train's actual delays at its
 * first 3 stops; the server forecasts the remaining stops with the model.
 * The dashboard clock follows real time, or a demo clock set in Settings.
 */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const PAGES = { history: "Prediction history", summary: "Summary", trains: "Trains", map: "Map", insights: "Insights", settings: "Settings" };
const TYPE_IMG = { express: "express", "semi-express": "semi-express", slow: "slow" };
const WD = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MAIN = [1, 2, 9, 15, 20, 26, 32, 34, 38];

const store = {
  get(k, d) { try { const v = localStorage.getItem("slrgat." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("slrgat." + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const S = {
  info: null, route: null, hist: null, live: null, liveKey: "", date: null,
  sel: new Set(), touched: false, focus: null, page: null, lastMin: -1,
  cfg: Object.assign({ ontime: 5, crit: 15, home: "history" }, store.get("cfg", {})),
  clock: Object.assign({ mode: "live", start: 930, speed: 10, at: 930, t0: 0, paused: false }, store.get("clock", {})),
  draft: null, editing: null, me: null, opr: null, oprKey: "",
  q: { no: "", time: "", day: "today" },          // Trains page search
  h: { days: null, date: null, day: null, train: null, fx: undefined, links: true, tierb: false },
};
/* v2: Prediction history (Replay) became the landing page */
if (!S.cfg.v) { S.cfg.home = "history"; S.cfg.v = 2; store.set("cfg", S.cfg); }

/* ------------------------------------------------------------------ api */
async function api(path, body, method) {
  const opt = body !== undefined ? { method: method || "POST", headers: { "Content-Type": "application/json" },
                                     body: JSON.stringify(body) } : { method: method || "GET" };
  const r = await fetch(path, opt);
  if (r.status === 401 && !path.startsWith("/api/auth/password")) {
    location.replace("/login"); throw new Error("not signed in");
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const d = j.detail;
    throw new Error(typeof d === "string" ? d : Array.isArray(d) ? d.map((x) => x.msg).join("; ") : `${r.status} ${r.statusText}`);
  }
  return j;
}

/* ------------------------------------------------------------- helpers */
const f1 = (x) => (x === null || x === undefined || Number.isNaN(x)) ? "—" : (+x).toFixed(1);
const sgn = (x) => (x === null || x === undefined) ? "—" : (x > 0 ? "+" : "") + f1(x);
const hm = (m) => { m = ((Math.floor(m) % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"); };
const toMin = (s) => { const [h, m] = String(s).split(":").map(Number); return h * 60 + m; };
const status = (d) => d === null || d === undefined ? "none"
  : d >= S.cfg.crit ? "crit" : d > S.cfg.ontime ? "warn" : "ok";
const STATUS_TXT = { ok: "On time", warn: "Delayed", crit: "Critical", none: "Awaiting delays" };
const STATUS_COL = { ok: "var(--ok)", warn: "var(--warn)", crit: "var(--crit)", none: "rgba(255,255,255,.18)" };
const chip = (d) => { const s = status(d); return `<span class="chip ${s}">${STATUS_TXT[s]}</span>`; };
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const pct = (a, b) => b ? Math.round((100 * a) / b) : 0;
const quant = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const kpi = ([k, v, s, c]) => `<div class="kpi" style="--k:${c}"><span>${k}</span><b class="num">${v}</b><small>${s}</small></div>`;
const todayISO = () => { const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const dateTxt = (iso, o = { weekday: "short", day: "numeric", month: "short" }) =>
  new Date(iso + "T00:00:00").toLocaleDateString(undefined, o);

/* ---------------------------------------------------------------- clock */
function nowF() {
  const c = S.clock;
  if (c.mode !== "demo") { const d = new Date(); return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60; }
  const m = c.paused ? c.at : c.at + ((Date.now() - c.t0) / 60000) * c.speed;
  return Math.min(1439.99, m);
}
const nowMin = () => Math.floor(nowF());
function saveClock() { store.set("clock", S.clock); }

function tick() {
  const f = nowF(), sec = Math.floor((f % 1) * 60), c = S.clock;
  $("clk").textContent = `${hm(f)}:${String(sec).padStart(2, "0")}`;
  const m = $("clkmode"); m.className = "live " + (c.mode === "demo" ? "demo" : "on");
  m.innerHTML = c.mode === "demo" ? `<i></i>DEMO ×${c.speed}${c.paused ? " · PAUSED" : ""}` : "<i></i>LIVE";
  if (todayISO() !== S.date && S.date) { newDay(); return; }
  if (Math.floor(f) !== S.lastMin) { S.lastMin = Math.floor(f); onMinute(); }
}
/* a new calendar day starts with a clean slate: nothing selected, empty report boxes */
function newDay() {
  S.date = todayISO(); S.sel = new Set(); S.touched = false; S.focus = null;
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  loadLive();
}
function onMinute() {
  if (!S.live) return;
  if (!S.touched) S.sel = activeIds();
  if (S.page === "summary") renderSummary();
  else if (S.page === "trains") renderGrid();
  else if (S.page === "map") renderMap();
  else if (S.page === "settings") renderClockState();
}

/* ------------------------------------------------- train position logic */
const running = () => (S.live?.trains || []).filter((t) => t.runs);
const byId = (id) => S.live.trains.find((t) => t.train_id === id);
function delayAt(t, i) {
  const s = t.stops[i];
  return s.forecast ?? s.reported ?? t.last_reported ?? 0;   // carry the latest report forward
}
function trainState(t, T) {
  const n = t.stops.length, start = t.start_min + delayAt(t, 0), end = t.end_min + delayAt(t, n - 1);
  if (T < start) return { k: "pre", mins: Math.round(start - T), start };
  if (T > end) return { k: "done", end };
  let d = delayAt(t, 0);
  for (let i = 0; i < n; i++) { if (t.stops[i].dep_min + delayAt(t, i) <= T) d = delayAt(t, i); else break; }
  return { k: "run", delay: d };
}
/* red by default: on the line, or departing within the next hour */
function isActive(t, T) { const s = trainState(t, T); return s.k === "run" || (s.k === "pre" && s.mins <= 60); }
const activeIds = () => new Set(running().filter((t) => isActive(t, nowMin())).map((t) => t.train_id));
const busy = () => $("editor").open ||
  ["dbody", "ttbl"].some((id) => $(id).contains(document.activeElement) && document.activeElement.tagName === "INPUT");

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

/* ------------------------------------------------------------- loading */
function setLive(r) {
  const key = JSON.stringify(r);
  if (key === S.liveKey) return false;
  const first = !S.live;
  S.live = r; S.liveKey = key;
  const ids = new Set(running().map((t) => t.train_id));
  if (first || !S.touched) S.sel = activeIds();
  S.sel = new Set([...S.sel].filter((id) => ids.has(id)));
  document.querySelectorAll(".seedn").forEach((e) => (e.textContent = r.seed_len));
  if (r.weekday !== S.wd) { S.wd = r.weekday; fillDays(); }
  return true;
}
async function loadLive() {
  try { if (setLive(await api(`/api/live?date=${S.date}`))) render(); $("banner").textContent = ""; }
  catch (e) { $("banner").textContent = e.message; }
}
setInterval(() => { if (S.date && !document.hidden && !busy()) loadLive(); }, 15000);

function headerSub() {
  if (!S.live) return "loading…";
  const tr = running(), fc = tr.filter((t) => t.has_forecast).length;
  return `${dateTxt(S.date, { weekday: "short", day: "numeric", month: "short", year: "numeric" })} · ${tr.length} trains today · ${fc} forecast`;
}

function render() {
  $("psub").textContent = headerSub();
  if (S.page === "settings") return renderSettings();
  if (S.page === "history") return renderHistory();
  if (!S.live) return;
  ({ summary: renderSummary, trains: renderTrains, map: renderMap, insights: renderInsights })[S.page]?.();
}

/* ============================================================ SUMMARY */
function renderSummary() {
  const T = nowMin(), tr = running(), fc = tr.filter((t) => t.has_forecast);
  const n = { ok: 0, warn: 0, crit: 0, none: tr.length - fc.length };
  fc.forEach((t) => n[status(t.predicted_final)]++);
  const avg = mean(fc.map((t) => t.predicted_final));
  const worst = fc.reduce((a, t) => (!a || t.predicted_final > a.predicted_final ? t : a), null);
  const onLine = tr.filter((t) => trainState(t, T).k === "run").length;
  const share = (k) => fc.length ? `${pct(n[k], fc.length)}% · ` : "";

  $("kpis").innerHTML = [
    ["Total trains", tr.length, `running today · ${onLine} on the line now`, "var(--navy2)"],
    ["On time", n.ok, `${share("ok")}up to ${S.cfg.ontime} min late`, "var(--ok)"],
    ["Delayed", n.warn, `${share("warn")}over ${S.cfg.ontime}, under ${S.cfg.crit} min`, "var(--warn)"],
    ["Critical", n.crit, `${share("crit")}${S.cfg.crit} min late or more`, "var(--crit)"],
    ["Average delay", avg === null ? "—" : `${f1(avg)}<small style="display:inline;font-size:14px"> min</small>`,
      worst ? `at final stop · worst ${esc(worst.train_no)} ${sgn(worst.predicted_final)}` : "no forecasts yet", "var(--red)"],
    ["Awaiting delays", n.none, `fewer than ${S.live.seed_len} stops reported`, "#8e98b0"],
  ].map(kpi).join("");

  $("splithint").textContent = fc.length
    ? `${fc.length} of ${tr.length} trains forecast from reported delays; ${n.none} still awaiting.`
    : `No delays reported yet today — report them on the Trains page.`;
  $("split").innerHTML = ["ok", "warn", "crit", "none"].map((k) =>
    `<i style="width:${(100 * n[k]) / Math.max(1, tr.length)}%;background:${STATUS_COL[k]}" title="${STATUS_TXT[k]}: ${n[k]}"></i>`).join("");
  $("splitlegend").innerHTML = ["ok", "warn", "crit", "none"].map((k) =>
    `<span><i style="background:${STATUS_COL[k]}"></i>${STATUS_TXT[k]} ${n[k]}</span>`).join("");

  const rows = [...fc].sort((a, b) => b.predicted_final - a.predicted_final)
    .concat(tr.filter((t) => !t.has_forecast).sort((a, b) => a.start_min - b.start_min));
  const max = Math.max(S.cfg.crit * 1.4, ...fc.map((t) => t.predicted_final + (t.band_final ?? 0)));
  $("sumtbl").innerHTML = `<tr><th>Train</th><th>Route</th><th>Scheduled</th><th>Reported delay</th>
      <th style="min-width:210px">Predicted delay at final stop</th><th>Expected at final stop</th><th>Status</th></tr>`
    + rows.map((t) => {
      const p = t.predicted_final, b = t.band_final ?? 0, s = status(p), last = t.stops[t.stops.length - 1];
      const rep = t.last_reported === null ? `<span class="note">not reported</span>`
        : `${sgn(t.last_reported)} min<br><small class="note">at ${esc(t.last_reported_at)} · ${t.reported}/${S.live.seed_len}</small>`;
      const pred = p === null
        ? `<span class="note">needs ${S.live.seed_len - t.reported} more reported stop${S.live.seed_len - t.reported === 1 ? "" : "s"}</span>`
        : `<div style="display:flex;align-items:center;gap:12px">
          <div class="bar" style="flex:1"><i style="width:${(100 * Math.max(0, p)) / max}%;background:${STATUS_COL[s]}"></i>
            ${b ? `<em style="left:${(100 * Math.max(0, p - b)) / max}%;width:${(100 * (Math.min(max, p + b) - Math.max(0, p - b))) / max}%"></em>` : ""}</div>
          <b class="num" style="min-width:86px">${sgn(p)} <small class="note">±${f1(b)}</small></b></div>`;
      return `<tr class="click" data-id="${esc(t.train_id)}">
        <td><div class="tno num">${esc(t.train_no)}</div><span class="chip type">${esc(t.type)}</span></td>
        <td class="route">${esc(t.origin)} → ${esc(t.terminus)}<br><small>${t.n_stops} stops</small></td>
        <td class="num">${t.sched_start} – ${t.sched_end}</td>
        <td class="num">${rep}</td><td>${pred}</td>
        <td class="num">${p === null ? "—" : `<b>${hm(last.dep_min + p)}</b><br><small class="note">at ${esc(t.terminus)}</small>`}</td>
        <td>${chip(p)}</td></tr>`;
    }).join("");
  $("sumtbl").querySelectorAll("tr.click").forEach((r) => (r.onclick = () => openTrain(r.dataset.id)));
  const off = S.live.trains.filter((t) => !t.runs);
  $("sumoff").textContent = off.length ? `Not running today: ${off.map((t) => t.train_no).join(", ")}.` : "";
}

function openTrain(id) {
  S.sel.add(id); S.touched = true; S.focus = id;
  location.hash = "#trains";
  setTimeout(() => $("detail").scrollIntoView({ behavior: "smooth", block: "start" }), 60);
}

/* ============================================================= TRAINS */
function renderTrains() { renderGrid(); if (!busy()) { renderDetail(); renderTT(); } }

/* ---- search: train number, time, and day of the week (usual schedule) */
const WDL1 = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const qDay = () => (S.q.day === "today" || !S.live || +S.q.day === S.live.weekday ? null : +S.q.day);
const qActive = () => !!(S.q.no || S.q.time || qDay() !== null);
const SOON = 30;    // a time search also finds trains departing up to 30 min later
function matchQ(t) {
  if (S.q.no && !t.train_no.toLowerCase().includes(S.q.no.toLowerCase())) return false;
  if (S.q.time) { const m = toMin(S.q.time); if (!(t.start_min <= m + SOON && m <= t.end_min)) return false; }
  return true;
}
const byTime = (a, b) => S.q.time ? Math.abs(a.start_min - toMin(S.q.time)) - Math.abs(b.start_min - toMin(S.q.time)) : a.start_min - b.start_min;
function fillDays() {
  const wd = S.live.weekday;
  if (S.q.day !== "today" && +S.q.day === wd) S.q.day = "today";
  $("q-day").innerHTML = `<option value="today">Today (${WDL1[wd]})</option>` +
    WDL1.map((d, i) => i === wd ? "" : `<option value="${i}">${d}s</option>`).join("");
  $("q-day").value = S.q.day;
}
function initSearch() {
  const go = () => { S.q = { no: $("q-no").value.trim(), time: $("q-time").value, day: $("q-day").value }; renderGrid(); renderTT(); };
  $("q-no").addEventListener("input", go); $("q-time").addEventListener("input", go); $("q-day").addEventListener("change", go);
  $("q-clear").onclick = () => { $("q-no").value = ""; $("q-time").value = ""; $("q-day").value = "today"; go(); };
}

function renderGrid() {
  const T = nowMin(), tr = running(), act = activeIds(), day = qDay();
  $("q-clear").disabled = !qActive();
  if (day !== null) return renderDayGrid(day);
  const shown = tr.filter(matchQ).sort(byTime);
  if (qActive()) {
    $("tcount").textContent = `${shown.length} of ${tr.length} trains today match`;
    $("tnote").textContent = [S.q.no && `number “${S.q.no}”`,
      S.q.time && `on the line at ${S.q.time} or departing by ${hm(toMin(S.q.time) + SOON)}`].filter(Boolean).join(" · ");
  } else {
    $("tcount").textContent = `${tr.length} trains today · ${S.sel.size} selected`;
    if (act.size) $("tnote").textContent = `— ${act.size} running or departing within the hour at ${hm(T)}`;
    else {
      const next = tr.filter((t) => t.start_min > T).sort((a, b) => a.start_min - b.start_min)[0];
      $("tnote").textContent = `— no trains around ${hm(T)}` + (next ? `; next departure ${next.sched_start} (${next.train_no})` : "");
    }
  }
  $("tgrid").innerHTML = shown.map((t) => {
    const st = trainState(t, T), sel = S.sel.has(t.train_id);
    const stTxt = st.k === "run" ? `Running · ${t.reported ? sgn(st.delay) + " min" : "no report"}`
      : st.k === "pre" ? (st.mins <= 60 ? `Departs in ${st.mins} min` : `Departs ${hm(st.start)}`) : "Arrived";
    const flag = t.custom ? "New" : t.changed_today ? "Changed today" : "";
    return `<button class="tbox${sel ? " sel" : ""}" type="button" data-id="${esc(t.train_id)}" aria-pressed="${sel}">
      ${boxTop(t, flag, `<span class="st ${st.k === "run" ? "run" : ""}"><i></i>${stTxt}</span>`)}
        <div class="pred">${t.has_forecast
          ? `<span>Predicted arrival</span><b class="num">${hm(t.stops[t.stops.length - 1].dep_min + t.predicted_final)} <small class="pdel">${sgn(t.predicted_final)} min</small></b>`
          : `<span>Awaiting delays</span><span class="await num">${t.reported}/${S.live.seed_len} reported</span>`}</div>
      </div></button>`;
  }).join("") || (qActive() ? `<p class="empty">No train today matches your search.</p>`
    : `<p class="empty">No trains run today. Switch one on in the timetable below, or add a new train.</p>`);
  $("tgrid").querySelectorAll(".tbox").forEach((b) => (b.onclick = () => {
    const id = b.dataset.id; S.touched = true;
    if (S.sel.has(id)) { S.sel.delete(id); if (S.focus === id) S.focus = null; } else { S.sel.add(id); S.focus = id; }
    renderGrid(); renderDetail();
  }));
}
/* photo, number and route: shared by today's boxes and the weekday view */
function boxTop(t, flag, status) {
  const img = t.image ? `url('/static/img/trains/${esc(t.image)}'),` : "";
  return `<div class="ph" style="background-image:${img}url('/static/img/${TYPE_IMG[t.type] || "express"}.jpg')">
        <span class="badge">${esc(t.type)}</span>${flag ? `<span class="flag">${flag}</span>` : ""}
        <span class="tick"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"/></svg></span>
        ${status}
      </div>
      <div class="bd">
        <div class="no num">${esc(t.train_no)}<small>${t.n_stops} stops</small></div>
        <div class="leg">
          <span class="dot"></span><b>${esc(t.origin)}</b><span class="tm">${t.sched_start}</span>
          <span class="ln"></span><span></span><span></span>
          <span class="dot end"></span><b>${esc(t.terminus)}</b><span class="tm">${t.sched_end}</span>
        </div>`;
}
/* another weekday: the trains whose usual weekly schedule includes that day */
function renderDayGrid(day) {
  const all = S.live.trains.filter((t) => t.days.includes(day)), shown = all.filter(matchQ).sort(byTime);
  $("tcount").textContent = `${shown.length}${shown.length !== all.length ? ` of ${all.length}` : ""} trains usually run on ${WDL1[day]}s`;
  $("tnote").textContent = "— from the weekly timetable; reports and forecasts are for today only";
  $("tgrid").innerHTML = shown.map((t) => {
    const rec = t.record ? `${t.record[day][0]} of ${t.record[day][1]} ${WDL1[day]}s` : "added here";
    return `<div class="tbox other">
      ${boxTop(t, t.custom ? "New" : "", `<span class="st"><i></i>Runs ${WDL1[day]}s</span>`)}
        <div class="pred"><span>${t.record ? "Ran on (recorded)" : "Usual schedule"}</span><span class="await num">${rec}</span></div>
      </div></div>`;
  }).join("") || `<p class="empty">No train ${S.q.no || S.q.time ? "matching your search " : ""}usually runs on ${WDL1[day]}s.</p>`;
}

function renderDetail() {
  const ids = running().filter((t) => S.sel.has(t.train_id)).map((t) => t.train_id);
  if (!ids.length) { $("dtabs").innerHTML = ""; $("dbody").innerHTML = `<div class="empty">Select one or more trains above.</div>`; return; }
  if (!ids.includes(S.focus)) S.focus = ids[0];
  $("dtabs").innerHTML = ids.map((id) => `<button class="tab${id === S.focus ? " on" : ""}" data-id="${esc(id)}">${esc(byId(id).train_no)}</button>`).join("");
  $("dtabs").querySelectorAll(".tab").forEach((b) => (b.onclick = () => { S.focus = b.dataset.id; renderDetail(); }));

  const t = byId(S.focus), st = t.stops, n = S.live.seed_len, last = st[st.length - 1];
  let peak = st.filter((s) => s.forecast !== null).reduce((a, s) => (!a || s.forecast > a.forecast ? s : a), null);
  if (peak && (peak.seq === last.seq || peak.forecast - last.forecast < 0.5)) peak = null;   // same as the final stop: shown already
  $("dbody").innerHTML = `
    <div class="dhead"><span class="tno num">${esc(t.train_no)}</span><span class="chip type">${esc(t.type)}</span>
      <span class="route">${esc(t.origin)} ${t.sched_start} → ${esc(t.terminus)} ${t.sched_end} · ${t.n_stops} stops${t.changed_today ? " · <b>changed today</b>" : ""}</span>
      <span class="grow"></span>
      <button class="btn" type="button" id="d-edit">Edit stops &amp; times</button>
      <button class="btn" type="button" id="d-off">Not running today</button></div>
    <div class="report"><h4>Report actual delays <span class="note">(minutes late at departure · left early or on time = 0)</span></h4>
      ${st.slice(0, n).map((s, i) => `<label>${i + 1}. ${esc(s.station)}<input class="in rep" type="number" min="0" max="180" step="1"
        value="${s.reported ?? ""}" placeholder="—"><small>scheduled ${s.dep}</small></label>`).join("")}
      <button class="btn red" type="button" id="d-save">Save &amp; forecast</button>
      <span class="msg" id="d-msg"></span></div>
    ${t.has_forecast ? `<div class="stats">
      <div><b class="num">${sgn(t.last_reported)}</b><span>reported at ${esc(t.last_reported_at)}</span></div>
      <div><b class="num" style="color:${STATUS_COL[status(t.predicted_final)]}">${sgn(t.predicted_final)} <small class="note">±${f1(t.band_final)}</small></b><span>predicted at ${esc(t.terminus)}</span></div>
      <div><b class="num">${hm(last.dep_min + t.predicted_final)}</b><span>predicted arrival at ${esc(t.terminus)}</span></div>
      ${peak ? `<div><b class="num">${sgn(peak.forecast)}</b><span>highest on the way, at ${esc(peak.station)}</span></div>` : ""}
    </div>` : `<p class="note">${t.reported ? `${t.reported} of ${n} stops reported. ` : ""}The forecast appears once all ${n} are reported.</p>`}
    ${t.reported ? `<div id="dchart"></div><div class="legend" style="margin-top:6px">
      <span><i style="background:#fff"></i>reported</span><span><i style="background:var(--red)"></i>forecast</span>
      <span><i style="background:rgba(226,35,63,.3)"></i>± measured error</span></div>` : ""}
    <div class="stoptbl"><table><tr><th>#</th><th>Station</th><th>Arr</th><th>Dep</th><th>Delay</th><th>±</th><th>Expected dep</th></tr>
      ${st.map((s, i) => { const d = s.reported ?? s.forecast;
        return `<tr class="${s.is_seed ? "seed" : ""}"><td>${i + 1}</td><td>${esc(s.station)}</td><td class="num">${s.arr}</td><td class="num">${s.dep}</td>
        <td class="num">${d === null ? "—" : sgn(d)}${s.is_seed && s.reported !== null ? " <small>reported</small>" : ""}</td>
        <td class="num">${s.band ? "±" + f1(s.band) : ""}</td><td class="num">${d === null ? "" : hm(s.dep_min + d)}</td></tr>`; }).join("")}</table></div>`;
  if ($("dchart")) $("dchart").innerHTML = lineChart(st);

  $("d-save").onclick = async () => {
    const v = [...document.querySelectorAll(".rep")].map((i) => (i.value === "" ? null : parseFloat(i.value)));
    $("d-save").disabled = true; $("d-save").textContent = "Forecasting…"; $("d-msg").className = "msg";
    try {
      setLive(await api("/api/live/delays", { date: S.date, train_id: t.train_id, delays: v }));
      render();
    } catch (e) { $("d-msg").className = "msg err"; $("d-msg").textContent = e.message;
      $("d-save").disabled = false; $("d-save").textContent = "Save & forecast"; }
  };
  $("dbody").querySelectorAll(".rep").forEach((i) => i.addEventListener("keydown", (e) => { if (e.key === "Enter") $("d-save").click(); }));
  $("d-edit").onclick = () => openEditor(t.train_id);
  $("d-off").onclick = () => setRun(t.train_id, false);
}

function lineChart(st) {
  const W = 900, H = 300, L = 70, R = 14, T = 14, B = 80, n = st.length;
  const vals = [S.cfg.crit];
  st.forEach((s) => { if (s.forecast !== null) vals.push(s.forecast + (s.band || 0)); if (s.reported !== null) vals.push(s.reported); });
  const yMax = Math.max(5, Math.ceil(Math.max(...vals) / 5) * 5);
  const px = (i) => L + (i / Math.max(1, n - 1)) * (W - L - R), py = (v) => T + (1 - Math.max(0, v) / yMax) * (H - T - B);
  const fc = st.map((s, i) => [s, i]).filter(([s]) => s.forecast !== null);
  const rep = st.map((s, i) => [s, i]).filter(([s]) => s.reported !== null);
  let g = "";
  for (let k = 0; k <= 5; k++) { const v = (yMax / 5) * k, y = py(v);
    g += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="rgba(255,255,255,.07)"/><text x="${L - 8}" y="${y + 4}" text-anchor="end" font-size="11" fill="#8e98b0">${v.toFixed(0)}</text>`; }
  const cy = py(S.cfg.crit);
  g += `<line x1="${L}" x2="${W - R}" y1="${cy}" y2="${cy}" stroke="var(--crit)" stroke-dasharray="4 4" opacity=".5"/><text x="${W - R}" y="${cy - 5}" text-anchor="end" font-size="10" fill="var(--crit)">critical ${S.cfg.crit} min</text>`;
  const area = fc.length ? fc.map(([s, i]) => `${px(i)},${py(s.forecast + (s.band || 0))}`).concat(
    [...fc].reverse().map(([s, i]) => `${px(i)},${py(s.forecast - (s.band || 0))}`)).join(" ") : "";
  const path = (pts, key) => pts.map(([s, i], k) => `${k ? "L" : "M"}${px(i)},${py(s[key])}`).join("");
  const lastRep = rep[rep.length - 1];
  const fpts = (fc.length && lastRep ? [[{ forecast: lastRep[0].reported }, lastRep[1]]] : []).concat(fc);
  const every = Math.max(1, Math.ceil(n / 18));
  const xl = st.map((s, i) => (i % every && i !== n - 1) ? "" :
    `<text x="${px(i)}" y="${H - B + 14}" font-size="10" fill="#8e98b0" text-anchor="end" transform="rotate(-40 ${px(i)} ${H - B + 14})">${esc(s.station)}</text>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block" role="img" aria-label="Delay forecast along the route">
    ${g}${area ? `<polygon points="${area}" fill="rgba(226,35,63,.18)"/>` : ""}
    <path d="${path(fpts, "forecast")}" fill="none" stroke="var(--red)" stroke-width="2.6"/>
    ${fc.map(([s, i]) => `<circle cx="${px(i)}" cy="${py(s.forecast)}" r="3" fill="var(--red)"><title>${esc(s.station)}: forecast ${f1(s.forecast)} ± ${f1(s.band)} min</title></circle>`).join("")}
    <path d="${path(rep, "reported")}" fill="none" stroke="#fff" stroke-width="2"/>
    ${rep.map(([s, i]) => `<circle cx="${px(i)}" cy="${py(s.reported)}" r="5" fill="#fff"><title>${esc(s.station)}: reported ${f1(s.reported)} min</title></circle>`).join("")}
    ${xl}<text x="${L}" y="${T - 2}" font-size="10" fill="#8e98b0">min late</text></svg>`;
}

/* ----------------------------------------------- timetable & run days */
const WDL = ["Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays"];
const dayTip = (t, i) => t.record ? `${WDL[i]}: ran on ${t.record[i][0]} of ${t.record[i][1]} recorded ${WDL[i]}` : WDL[i];
function renderTT() {
  const day = qDay(), wd = S.live.weekday, every = S.live.trains;
  const all = every.filter((t) => matchQ(t) && (day === null || t.days.includes(day))).sort((a, b) => a.start_min - b.start_min);
  $("ttbl").innerHTML = `<tr><th>Train</th><th>Type</th><th>Route</th><th>Stops</th><th>Runs every</th><th>Today (${WD[wd]})</th><th></th></tr>`
    + all.map((t) => `<tr data-id="${esc(t.train_id)}">
      <td class="tno num">${esc(t.train_no)}${t.custom ? ' <span class="chip type">new</span>' : ""}</td>
      <td><span class="chip type">${esc(t.type)}</span></td>
      <td class="route">${esc(t.origin)} ${t.sched_start} → ${esc(t.terminus)} ${t.sched_end}${t.changed_today ? "<br><small>changed for today</small>" : ""}</td>
      <td class="num">${t.n_stops}</td>
      <td><span class="days">${WD.map((d, i) => `<button type="button" class="${t.days.includes(i) ? "on" : ""}" data-day="${i}" title="${dayTip(t, i)}" aria-pressed="${t.days.includes(i)}">${d[0]}</button>`).join("")}</span></td>
      <td><button type="button" class="switch${t.runs ? " on" : ""}" data-run="${t.runs ? 0 : 1}" aria-pressed="${t.runs}"><i></i>${t.runs ? "Runs" : "Not running"}</button></td>
      <td style="white-space:nowrap"><button class="linkbtn" type="button" data-edit>Edit stops &amp; times</button>
        ${t.custom ? ` · <button class="linkbtn danger" type="button" data-del>Delete</button>`
          : (t.edited || t.changed_today) ? ` · <button class="linkbtn danger" type="button" data-reset>Restore</button>` : ""}</td></tr>`).join("")
    + (all.length ? "" : `<tr><td colspan="7" class="note">No train matches your search.</td></tr>`);
  $("ttbl").querySelectorAll("tr[data-id]").forEach((row) => {
    const id = row.dataset.id, t = byId(id);
    row.querySelectorAll("[data-day]").forEach((b) => (b.onclick = async () => {
      const d = +b.dataset.day, days = t.days.includes(d) ? t.days.filter((x) => x !== d) : [...t.days, d];
      try { setLive(await api(`/api/timetable/${encodeURIComponent(id)}`, { date: S.date, scope: "permanent", days }, "PUT")); render(); }
      catch (e) { $("banner").textContent = e.message; }
    }));
    row.querySelector("[data-run]").onclick = (e) => setRun(id, e.currentTarget.dataset.run === "1");
    row.querySelector("[data-edit]").onclick = () => openEditor(id);
    const del = row.querySelector("[data-del]");
    if (del) del.onclick = () => {
      if (del.dataset.armed) return act(api(`/api/timetable/${encodeURIComponent(id)}?date=${S.date}`, undefined, "DELETE"));
      del.dataset.armed = 1; del.textContent = "Click again to delete";
    };
    const rs = row.querySelector("[data-reset]");
    if (rs) rs.onclick = () => act(api(`/api/timetable/${encodeURIComponent(id)}/reset`, { date: S.date }));
  });
  const changed = S.live.trains.filter((t) => !t.custom && (t.edited || t.changed_today || t.runs !== t.days.includes(S.live.weekday))).length;
  $("tt-reset").disabled = !changed;
  $("tt-state").textContent = (changed ? `${changed} recorded train${changed > 1 ? "s differ" : " differs"} from the recorded schedule.`
    : "All recorded trains follow the recorded schedule.") + (all.length < every.length ? ` Showing ${all.length} of ${every.length} trains (search above).` : "");
}
$("tt-reset").onclick = () => {
  const b = $("tt-reset");
  if (!b.dataset.armed) { b.dataset.armed = 1; b.textContent = "Click again to restore"; return; }
  delete b.dataset.armed; b.textContent = "Restore recorded schedule";
  act(api("/api/timetable/reset-all", { date: S.date }));
};
async function act(p) {
  try { setLive(await p); $("banner").textContent = ""; render(); } catch (e) { $("banner").textContent = e.message; }
}
function setRun(id, run) {
  if (!run) { S.sel.delete(id); if (S.focus === id) S.focus = null; } else { S.sel.add(id); S.touched = true; }
  return act(api("/api/live/run", { date: S.date, train_id: id, run }));
}

/* editor: stops & times for one train */
function openEditor(id) {
  const t = byId(id), have = Object.fromEntries(t.stops.map((s) => [s.seq, s]));
  S.editing = id;
  $("ed-title").textContent = `Train ${t.train_no} — stops & times`;
  $("ed-today").textContent = `Today only (${dateTxt(S.date)})`;
  document.querySelector('input[name="ed-scope"][value="day"]').checked = true;
  $("ed-msg").className = "msg"; $("ed-reset").style.display = t.custom ? "none" : "";
  $("ed-tbl").innerHTML = `<tr><th>Stops</th><th>Station</th><th>Arrival</th><th>Departure</th></tr>` + S.route.map((r) => {
    const s = have[r.seq];
    return `<tr data-seq="${r.seq}" class="${s ? "" : "off"}"><td><input type="checkbox" ${s ? "checked" : ""} aria-label="Stops at ${esc(r.station)}"></td>
      <td>${esc(r.station)}</td><td><input class="in num" type="time" value="${s ? s.arr : ""}" ${s ? "" : "disabled"}></td>
      <td><input class="in num" type="time" value="${s ? s.dep : ""}" ${s ? "" : "disabled"}></td></tr>`;
  }).join("");
  $("ed-tbl").querySelectorAll("tr[data-seq]").forEach((row) => {
    const cb = row.querySelector("input[type=checkbox]");
    cb.onchange = () => {
      const [a, d] = row.querySelectorAll("input[type=time]");
      a.disabled = d.disabled = !cb.checked; row.classList.toggle("off", !cb.checked);
      if (cb.checked && !a.value) { const m = guessTime(+row.dataset.seq); if (m !== null) { a.value = hm(m); d.value = hm(m + 1); } }
    };
  });
  $("editor").showModal();
}
/* a newly ticked station: interpolate between its neighbouring stops by typical running time */
function guessTime(seq) {
  const rows = [...$("ed-tbl").querySelectorAll("tr[data-seq]")].filter((r) => r.querySelector("input[type=checkbox]").checked && +r.dataset.seq !== seq);
  const rm = Object.fromEntries(S.route.map((r) => [r.seq, r.minutes]));
  const pt = (r) => ({ seq: +r.dataset.seq, t: toMin(r.querySelectorAll("input[type=time]")[1].value || r.querySelectorAll("input[type=time]")[0].value) });
  const before = rows.filter((r) => +r.dataset.seq < seq).map(pt).pop(), after = rows.filter((r) => +r.dataset.seq > seq).map(pt)[0];
  if (before && after) return Math.round(before.t + ((rm[seq] - rm[before.seq]) / Math.max(1, rm[after.seq] - rm[before.seq])) * (after.t - before.t));
  if (before) return Math.round(before.t + (rm[seq] - rm[before.seq]));
  if (after) return Math.round(after.t - (rm[after.seq] - rm[seq]));
  return null;
}
const closeEditor = () => { $("editor").close(); S.editing = null; render(); };
$("ed-x").onclick = $("ed-cancel").onclick = closeEditor;
$("editor").addEventListener("cancel", () => { S.editing = null; setTimeout(render, 0); });
$("ed-save").onclick = async () => {
  const stops = [...$("ed-tbl").querySelectorAll("tr[data-seq]")].filter((r) => r.querySelector("input[type=checkbox]").checked)
    .map((r) => { const [a, d] = r.querySelectorAll("input[type=time]"); return { seq: +r.dataset.seq, arr: a.value || d.value, dep: d.value || a.value }; });
  const scope = document.querySelector('input[name="ed-scope"]:checked').value, b = $("ed-save");
  b.disabled = true; b.textContent = "Saving…";
  try {
    setLive(await api(`/api/timetable/${encodeURIComponent(S.editing)}`, { date: S.date, scope, stops }, "PUT"));
    closeEditor();
  } catch (e) { $("ed-msg").className = "msg err"; $("ed-msg").textContent = e.message; }
  finally { b.disabled = false; b.textContent = "Save"; }
};
$("ed-reset").onclick = async () => {
  try { setLive(await api(`/api/timetable/${encodeURIComponent(S.editing)}/reset`, { date: S.date })); closeEditor(); }
  catch (e) { $("ed-msg").className = "msg err"; $("ed-msg").textContent = e.message; }
};

/* --------------------------------------------------------- add a train */
function initAddForm() {
  $("n-stations").innerHTML = S.route.map((r) => `<label><input type="checkbox" value="${r.seq}" ${MAIN.includes(r.seq) ? "checked" : ""}>${esc(r.station)}<small>${r.seq}</small></label>`).join("");
  $("n-days").innerHTML = WD.map((d, i) => `<button type="button" data-day="${i}" title="${d}">${d[0]}</button>`).join("");
  $("n-days").querySelectorAll("button").forEach((b) => (b.onclick = () => b.classList.toggle("on")));
  const pick = (f) => () => { $("n-stations").querySelectorAll("input").forEach((i) => (i.checked = f(+i.value))); draft(); };
  $("n-all").onclick = pick(() => true); $("n-main").onclick = pick((s) => MAIN.includes(s)); $("n-none").onclick = pick(() => false);
  $("n-runs").onchange = () => ($("n-dayswrap").style.display = $("n-runs").value === "pick" ? "" : "none");
  ["n-type", "n-dep"].forEach((id) => $(id).addEventListener("change", draft));
  $("n-stations").addEventListener("change", draft);
  $("n-add").onclick = addTrain;
  draft();
}
let draftTimer;
function draft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(async () => {
    const seqs = [...$("n-stations").querySelectorAll("input:checked")].map((i) => +i.value);
    $("n-count").textContent = `(${seqs.length})`;
    S.draft = null;
    if (seqs.length < 4) { $("n-preview").innerHTML = `<span>Choose at least 4 stations.</span>`; return; }
    try {
      S.draft = await api("/api/timetable/draft", { type: $("n-type").value, dep: $("n-dep").value || "17:30", seqs });
      $("n-preview").innerHTML = S.draft.map((s, i) => `<span>${esc(s.station)} <b>${i ? s.arr : s.dep}</b></span>`).join("");
    } catch (e) { $("n-preview").innerHTML = `<span>${esc(e.message)}</span>`; }
  }, 150);
}
async function addTrain() {
  const m = $("n-msg"), runs = $("n-runs").value;
  m.className = "msg";
  if (!S.draft) { m.className = "msg err"; m.textContent = "Choose at least 4 stopping stations."; return; }
  const days = runs === "daily" ? [0, 1, 2, 3, 4, 5, 6] : runs === "pick"
    ? [...$("n-days").querySelectorAll("button.on")].map((b) => +b.dataset.day) : [];
  const no = $("n-no").value.trim().toUpperCase(), b = $("n-add");
  b.disabled = true; b.textContent = "Adding…";
  try {
    setLive(await api("/api/timetable", { date: S.date, train_no: no, type: $("n-type").value, days,
      today_only: runs === "today", stops: S.draft.map(({ seq, arr, dep }) => ({ seq, arr, dep })) }));
    const t = S.live.trains.find((x) => x.train_no === no);
    m.className = "msg ok";
    m.textContent = t && t.runs ? `Train ${no} added and running today — report its delays below.` : `Train ${no} added to the timetable (not running today).`;
    if (t && t.runs) { S.sel.add(t.train_id); S.focus = t.train_id; S.touched = true; }
    $("n-no").value = ""; render();
  } catch (e) { m.className = "msg err"; m.textContent = e.message; }
  finally { b.disabled = false; b.textContent = "Add train"; }
}

/* ================================================================ MAP */
/* real track and station positions from OpenStreetMap (frontend/data/line.json);
   a train is placed by its timetable plus forecast delay, interpolated along the track */
let LM = null;
function initMap() {
  if (LM || !window.L || !S.line) return;
  const m = L.map("map", { scrollWheelZoom: false, zoomSnap: 0.25 });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors' }).addTo(m);
  const segs = S.line.segments, all = segs.flat();
  L.polyline(all, { color: "#fff", weight: 8, opacity: 0.16, interactive: false }).addTo(m);
  L.polyline(all, { color: "#e2233f", weight: 3.5, interactive: false }).addTo(m);
  S.line.stations.forEach((st, i) => {
    const seq = i + 1, major = MAIN.includes(seq);
    L.circleMarker([st.lat, st.lon], { radius: major ? 6 : 3.5, color: "#fff", weight: 2, fillColor: major ? "#fff" : "#0d1733", fillOpacity: 1 })
      .bindTooltip(`${esc(st.station)}<small>${f1(st.km)} km</small>`, { permanent: major, direction: seq === 2 ? "bottom" : "top",
        offset: seq === 2 ? [0, 8] : [0, -8], className: "stn" + (major ? " major" : "") }).addTo(m);
  });
  // cumulative km inside each station-to-station segment, for interpolation
  const km = (a, b) => Math.hypot((a[0] - b[0]) * 111.2, (a[1] - b[1]) * 111.2 * Math.cos((a[0] * Math.PI) / 180));
  LM = { m, layer: L.layerGroup().addTo(m), cum: segs.map((sg) => sg.reduce((c, p, k) => (c.push(k ? c[k - 1] + km(sg[k - 1], p) : 0), c), [])) };
  m.fitBounds(L.latLngBounds(all), { padding: [24, 24] });
}
/* route minutes (typical running time from Colombo Fort) -> [lat, lon] on the track */
function pointAt(mins) {
  const r = S.route, segs = S.line.segments;
  let k = 0; while (k < r.length - 2 && mins > r[k + 1].minutes) k++;
  const span = r[k + 1].minutes - r[k].minutes, f = span > 0 ? Math.min(1, Math.max(0, (mins - r[k].minutes) / span)) : 0;
  const sg = segs[k], cum = LM.cum[k], want = f * cum[cum.length - 1];
  let j = 1; while (j < sg.length - 1 && cum[j] < want) j++;
  const g = cum[j] - cum[j - 1] > 0 ? (want - cum[j - 1]) / (cum[j] - cum[j - 1]) : 0;
  return [sg[j - 1][0] + g * (sg[j][0] - sg[j - 1][0]), sg[j - 1][1] + g * (sg[j][1] - sg[j - 1][1])];
}

function renderMap() {
  const T = nowMin(), route = S.route, tr = running();
  $("maptime").textContent = hm(T);
  const rmin = Object.fromEntries(route.map((r) => [r.seq, r.minutes]));
  const pos = (t) => {
    const st = t.stops;
    for (let i = 0; i < st.length; i++) {
      const d = delayAt(t, i), a = st[i].arr_min + d, dp = st[i].dep_min + d;
      if (i > 0 && T < a) {
        const pd = st[i - 1].dep_min + delayAt(t, i - 1);
        const fr = Math.min(1, Math.max(0, (T - pd) / Math.max(1, a - pd)));
        return rmin[st[i - 1].seq] + fr * (rmin[st[i].seq] - rmin[st[i - 1].seq]);
      }
      if (T <= dp) return rmin[st[i].seq];
    }
    return rmin[st[st.length - 1].seq];
  };

  const on = [], pre = [], done = [];
  tr.forEach((t) => { const s = trainState(t, T); (s.k === "run" ? on : s.k === "pre" ? pre : done).push({ t, s }); });

  initMap();
  if (LM) {
    LM.m.invalidateSize();
    LM.layer.clearLayers();
    on.forEach(({ t, s }) => {
      const lbl = `${esc(t.train_no)}<small>${t.reported ? sgn(s.delay) + " min" : "no report"}</small>`;
      L.marker(pointAt(pos(t)), { icon: L.divIcon({ className: "tmk", html: `<i></i><span>${lbl}</span>`, iconSize: [18, 18], iconAnchor: [9, 9] }),
        title: `${t.train_no} ${t.type}`, riseOnHover: true }).on("click", () => openTrain(t.train_id)).addTo(LM.layer);
    });
  } else $("map").innerHTML = `<p class="empty">The map could not be loaded.</p>`;
  $("mapempty").textContent = on.length ? "" : `No trains on the line at ${hm(T)}.`;

  const row = (t, right) => `<div class="mrow${S.sel.has(t.train_id) ? " sel" : ""}"><span><b>${esc(t.train_no)}</b> <span class="note">${esc(t.type)}</span></span><span class="num">${right}</span></div>`;
  $("mlist").innerHTML = `<h4>On the line (${on.length})</h4>${on.map(({ t, s }) => row(t, t.reported ? `${sgn(s.delay)} min` : "no report")).join("") || `<p class="note">None</p>`}
    <h4>Waiting to depart (${pre.length})</h4>${pre.sort((a, b) => a.s.mins - b.s.mins).map(({ t, s }) => row(t, `${hm(s.start)} · in ${s.mins} min`)).join("") || `<p class="note">None</p>`}
    <h4>Arrived (${done.length})</h4>${done.map(({ t, s }) => row(t, `${hm(s.end)}${t.has_forecast ? " · " + sgn(t.predicted_final) : ""}`)).join("") || `<p class="note">None</p>`}`;
}

/* =========================================================== INSIGHTS */
/* one set of numbers for the page, the CSV and the PDF report */
function insightData() {
  const tr = running(), fc = tr.filter((t) => t.has_forecast), H = S.hist, on = (d) => d <= S.cfg.ontime;
  const preds = fc.map((t) => t.predicted_final);
  const dates = [...new Set(H.runs.map((r) => r.date))].sort();
  const daily = dates.slice(-30).map((d) => { const rs = H.runs.filter((r) => r.date === d);
    return { d, p: pct(rs.filter((r) => on(r.final)).length, rs.length), avg: mean(rs.map((r) => r.final)), n: rs.length }; });
  const avgPunct = mean(daily.map((x) => x.p));
  const todayP = fc.length ? pct(preds.filter(on).length, fc.length) : null;
  const worst = fc.reduce((a, t) => (!a || t.predicted_final > a.predicted_final ? t : a), null);
  const n = { ok: 0, warn: 0, crit: 0, none: tr.length - fc.length };
  fc.forEach((t) => n[status(t.predicted_final)]++);
  const bytype = ["slow", "semi-express", "express"].map((ty) => ({ ty,
    today: mean(fc.filter((t) => t.type === ty).map((t) => t.predicted_final)),
    nToday: fc.filter((t) => t.type === ty).length,
    hist: mean(H.runs.filter((r) => r.type === ty).map((r) => r.final)) })).filter((r) => r.hist !== null);
  const opr = (S.opr && S.opr.until === S.date) ? S.opr : { runs: [], days: [] }, R = H.runs.concat(opr.runs);
  const relNote = `Each service across the ${dates.length} recorded days (${dateTxt(dates[0], RD)} - ${dateTxt(dates[dates.length - 1], RD)}, actual delays)`
    + (opr.days.length ? ` and ${opr.days.length} day${opr.days.length > 1 ? "s" : ""} run on this dashboard up to ${dateTxt(S.date, RD)} (forecast delay at the final stop)`
      : `; no delays reported on this dashboard between then and ${dateTxt(S.date, RD)}`) + ". Least punctual first.";
  const rel = [...new Set(R.map((r) => r.train_id))].map((id) => { const rs = R.filter((r) => r.train_id === id), fin = rs.map((r) => r.final);
    return { no: [...new Set(rs.map((r) => r.train_no))].join(" / "), type: rs[0].type, n: rs.length,
      ot: pct(fin.filter(on).length, rs.length), crit: pct(fin.filter((d) => d >= S.cfg.crit).length, rs.length),
      avg: mean(fin), p90: quant(fin, 0.9), worst: Math.max(...fin) }; }).sort((a, b) => a.ot - b.ot);
  const trains = [...tr].sort((a, b) => a.start_min - b.start_min).map((t) => {
    const last = t.stops[t.stops.length - 1];
    return { t, rep: t.stops.slice(0, S.live.seed_len).map((x) => x.reported),
      arrival: t.has_forecast ? last.dep_min + t.predicted_final : null, status: STATUS_TXT[status(t.has_forecast ? t.predicted_final : null)] }; });
  return { tr, fc, preds, daily, avgPunct, todayP, worst, n, bytype, rel, relNote, trains, hot: H.hotspots, band: H.band,
    delayMin: fc.length ? Math.round(preds.reduce((a, b) => a + Math.max(0, b), 0)) : null,
    avg: mean(preds), margin: fc.length ? mean(fc.map((t) => t.band_final ?? 0)) : null };
}

const RD = { day: "numeric", month: "short", year: "numeric" };
/* forecast outcomes of days run on this dashboard (after the recorded data, up to today) */
async function loadOperated() {
  const key = S.date + "|" + S.liveKey;
  if (key === S.oprKey) return false;
  S.oprKey = key;
  try { S.opr = await api(`/api/history/operated?until=${S.date}`); return true; } catch { return false; }
}
function renderInsights() {
  if (S.oprKey !== S.date + "|" + S.liveKey) loadOperated().then((ch) => ch && S.page === "insights" && renderInsights());
  const D = insightData(), { fc, daily, avgPunct, todayP, worst } = D, H = S.hist;
  const none = "awaiting reported delays";
  $("ikpis").innerHTML = [
    ["Punctuality today (forecast)", todayP === null ? "—" : `${todayP}%`, `${fc.length ? `${fc.length} trains · ` : ""}recorded average ${Math.round(avgPunct)}%`,
      todayP === null ? "var(--navy2)" : todayP >= avgPunct ? "var(--ok)" : "var(--warn)"],
    ["Delay-minutes at final stops", D.delayMin ?? "—", fc.length ? `total across ${fc.length} trains` : none, "var(--red)"],
    ["Most delayed train", worst ? esc(worst.train_no) : "—", worst ? `${sgn(worst.predicted_final)} min at ${esc(worst.terminus)}` : none, "var(--crit)"],
    ["Forecast margin at final stop", D.margin === null ? "—" : `±${f1(D.margin)}`, "average measured error, minutes", "var(--navy2)"],
  ].map(kpi).join("");

  { const W = 640, Hh = 220, L = 36, R = 12, T = 12, B = 34, n = daily.length;
    const px = (i) => L + (i / Math.max(1, n - 1)) * (W - L - R), py = (v) => T + (1 - v / 100) * (Hh - T - B);
    let s = ""; [0, 25, 50, 75, 100].forEach((v) => (s += `<line x1="${L}" x2="${W - R}" y1="${py(v)}" y2="${py(v)}" stroke="rgba(255,255,255,.07)"/><text x="${L - 6}" y="${py(v) + 4}" font-size="10" text-anchor="end" fill="#8e98b0">${v}%</text>`));
    s += `<line x1="${L}" x2="${W - R}" y1="${py(avgPunct)}" y2="${py(avgPunct)}" stroke="#fff" stroke-dasharray="4 4" opacity=".4"/>`;
    s += `<path d="${daily.map((x, i) => `${i ? "L" : "M"}${px(i)},${py(x.p)}`).join("")}" fill="none" stroke="var(--red)" stroke-width="2.4"/>`;
    s += daily.map((x, i) => `<circle cx="${px(i)}" cy="${py(x.p)}" r="3" fill="var(--red)"><title>${x.d}: ${x.p}% on time, avg ${f1(x.avg)} min</title></circle>`).join("");
    [0, Math.floor(n / 2), n - 1].forEach((i) => daily[i] && (s += `<text x="${px(i)}" y="${Hh - 10}" font-size="10" text-anchor="middle" fill="#8e98b0">${daily[i].d.slice(5)}</text>`));
    $("trend").innerHTML = `<svg viewBox="0 0 ${W} ${Hh}" style="width:100%;height:auto">${s}</svg><div class="legend"><span><i style="background:var(--red)"></i>daily on-time %</span><span><i style="background:#fff;opacity:.5"></i>average ${Math.round(avgPunct)}%</span></div>`; }

  const hmax = Math.max(...H.hotspots.map((h) => h.gain), 1);
  $("hot").innerHTML = H.hotspots.map((h) => `<div style="margin-bottom:10px">
      <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px"><span>${esc(h.segment)}</span><b class="num">+${f1(h.gain)} min</b></div>
      <div class="bar"><i style="width:${(100 * Math.max(0, h.gain)) / hmax}%;background:linear-gradient(90deg,var(--red3),var(--red))"></i></div></div>`).join("")
    || `<p class="note">Not enough data.</p>`;

  const rows = D.bytype;
  const tmax = Math.max(1, ...rows.flatMap((r) => [r.today ?? 0, r.hist ?? 0]));
  $("bytype").innerHTML = rows.map((r) => `<div style="margin-bottom:14px"><div style="font-weight:700;text-transform:capitalize;margin-bottom:6px">${r.ty}</div>
      <div style="display:grid;grid-template-columns:70px 1fr 60px;gap:8px;align-items:center;font-size:12px">
        <span class="note">Today</span><div class="bar"><i style="width:${(100 * (r.today ?? 0)) / tmax}%;background:var(--red)"></i></div><b class="num">${r.today === null ? "—" : sgn(r.today)}</b>
        <span class="note">Recorded</span><div class="bar"><i style="width:${(100 * r.hist) / tmax}%;background:#fff"></i></div><b class="num">${sgn(r.hist)}</b>
      </div></div>`).join("");

  { const b = H.band, W = 640, Hh = 190, L = 36, R = 12, T = 12, B = 30, n = b.length, ym = Math.ceil(Math.max(...b) / 2) * 2;
    const px = (i) => L + (i / Math.max(1, n - 1)) * (W - L - R), py = (v) => T + (1 - v / ym) * (Hh - T - B);
    let s = ""; for (let v = 0; v <= ym; v += ym / 4) s += `<line x1="${L}" x2="${W - R}" y1="${py(v)}" y2="${py(v)}" stroke="rgba(255,255,255,.07)"/><text x="${L - 6}" y="${py(v) + 4}" font-size="10" text-anchor="end" fill="#8e98b0">±${v.toFixed(0)}</text>`;
    s += `<path d="M${px(0)},${py(0)} ${b.map((v, i) => `L${px(i)},${py(v)}`).join("")} L${px(n - 1)},${py(0)}Z" fill="rgba(226,35,63,.18)"/>`;
    s += `<path d="${b.map((v, i) => `${i ? "L" : "M"}${px(i)},${py(v)}`).join("")}" fill="none" stroke="var(--red)" stroke-width="2.2"/>`;
    [0, 4, 9, 19, n - 1].filter((i) => i < n).forEach((i) => (s += `<text x="${px(i)}" y="${Hh - 8}" font-size="10" text-anchor="middle" fill="#8e98b0">${i + 1}</text>`));
    $("conf").innerHTML = `<svg viewBox="0 0 ${W} ${Hh}" style="width:100%;height:auto">${s}</svg><p class="note" style="margin:4px 0 0">Stops ahead of the last reported stop → typical error in minutes. 1 stop ahead: ±${f1(b[0])}; 10 ahead: ±${f1(b[Math.min(9, n - 1)])}; ${n} ahead: ±${f1(b[n - 1])}.</p>`; }

  const rel = D.rel;
  $("relhint").textContent = D.relNote;
  $("reltbl").innerHTML = `<tr><th>Service</th><th>Type</th><th>Runs</th><th>On time</th><th>Critical</th><th>Avg final delay</th><th>90% of runs within</th><th>Worst</th></tr>`
    + rel.map((r) => `<tr><td class="tno num">${esc(r.no)}</td><td><span class="chip type">${esc(r.type)}</span></td><td class="num">${r.n}</td>
      <td><div style="display:flex;align-items:center;gap:8px"><div class="bar" style="min-width:80px;flex:1"><i style="width:${r.ot}%;background:${r.ot >= 70 ? "var(--ok)" : r.ot >= 40 ? "var(--warn)" : "var(--crit)"}"></i></div><b class="num">${r.ot}%</b></div></td>
      <td class="num">${r.crit}%</td><td class="num">${sgn(r.avg)} min</td><td class="num">${sgn(r.p90)} min</td><td class="num">${sgn(r.worst)} min</td></tr>`).join("");
}

/* ================================================== PREDICTION HISTORY */
/* Replay of a recorded day, the time–distance diagram and the measured
 * effect of adding a train. Everything here is recorded data: the model is
 * seeded with each train's real first-3 delays, exactly as in the thesis. */
const TYPE_COL = { express: "#338ced", "semi-express": "#e76624", slow: "#00a888" };   // validated all-pairs on the dark panel
const TYPE_TXT = { express: "Express", "semi-express": "Semi-express", slow: "Slow" };
const NEUTRAL = "#c5cbd8", GRID = "rgba(255,255,255,.07)", AX = "#8e98b0";
const typeCol = (t) => TYPE_COL[t] || NEUTRAL;
const LS = {                                       // line samples for legends
  line: (c, w = 2.4, dash = "") => `<svg width="28" height="10"><line x1="1" x2="27" y1="5" y2="5" stroke="${c}" stroke-width="${w}" ${dash ? `stroke-dasharray="${dash}"` : ""} stroke-linecap="round"/></svg>`,
  dot: (c, ring) => `<svg width="14" height="14"><circle cx="7" cy="7" r="5" fill="${c}" ${ring ? `stroke="${ring}" stroke-width="2"` : ""}/></svg>`,
  box: (c) => `<svg width="18" height="12"><rect x="1" y="1" width="16" height="10" rx="2" fill="${c}"/></svg>`,
};

function vtip(viz, html, ev) {
  let t = viz.querySelector(".vtip");
  if (!t) { t = document.createElement("div"); t.className = "vtip"; viz.appendChild(t); }
  if (!html) { t.style.display = "none"; return; }
  t.innerHTML = html; t.style.display = "block";
  const r = viz.getBoundingClientRect(), w = t.offsetWidth, h = t.offsetHeight;
  let x = ev.clientX - r.left + 14, y = ev.clientY - r.top + 14;
  if (x + w > r.width) x = ev.clientX - r.left - w - 14;
  if (y + h > r.height) y = Math.max(0, ev.clientY - r.top - h - 14);
  t.style.left = x + "px"; t.style.top = y + "px";
}
const svgX = (svg, ev, W) => { const r = svg.getBoundingClientRect(); return ((ev.clientX - r.left) * W) / r.width; };

async function loadHistory() {
  if (!S.h.days) {
    S.h.days = await api("/api/history/days");
    const most = Math.max(...S.h.days.map((d) => d.tier_a));
    S.h.date = [...S.h.days].reverse().find((d) => d.tier_a === most).date;   // latest day with every Tier A train
    $("h-date").innerHTML = S.h.days.map((d) => `<option value="${d.date}">${dateTxt(d.date, { weekday: "short", day: "numeric", month: "short", year: "numeric" })} · ${d.tier_a} Tier A / ${d.trains} trains</option>`).join("");
    $("h-date").onchange = () => { S.h.date = $("h-date").value; renderHistory(); };
    $("h-links").onchange = () => { S.h.links = $("h-links").checked; renderDiagram(); };
    $("h-tierb").onchange = () => { S.h.tierb = $("h-tierb").checked; renderDiagram(); };
  }
  $("h-date").value = S.h.date;
  if (!S.h.day || S.h.day.date !== S.h.date) S.h.day = await api(`/api/day?date=${S.h.date}`);
  if (S.h.fx === undefined) S.h.fx = await fetch("/static/data/added-train.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
}

async function renderHistory() {
  if (!S.h.day || S.h.day.date !== S.h.date) {
    $("h-replay").innerHTML = `<div class="empty">Loading the recorded day…</div>`;
    try { await loadHistory(); } catch (e) { $("h-replay").innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
    if (S.page !== "history") return;
  }
  const D = S.h.day, A = D.trains.filter((t) => t.tier === "A"), shown = A.length ? A : D.trains;
  const t0 = Math.min(...shown.map((t) => t.start_min)), t1 = Math.max(...shown.map((t) => t.end_min));
  $("h-when").innerHTML = `${dateTxt(D.date, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
    <small>Evening services ${hm(t0)}–${hm(t1)} · ${A.length} Tier A of ${D.trains.length} trains · recorded, actual delays known</small>`;
  if (!D.trains.some((t) => t.train_id === S.h.train))
    S.h.train = (D.trains.find((t) => t.train_id === "1168") || shown[0]).train_id;
  $("h-tabs").innerHTML = D.trains.map((t) => `<button class="tab${t.train_id === S.h.train ? " on" : ""}" data-id="${esc(t.train_id)}" title="${esc(TYPE_TXT[t.type] || t.type)} · Tier ${esc(t.tier)} · ${t.sched_start}">${esc(t.train_no)}<small style="opacity:.6;font-weight:600;margin-left:6px">${t.sched_start}${t.tier === "A" ? "" : " · B"}</small></button>`).join("");
  $("h-tabs").querySelectorAll(".tab").forEach((b) => (b.onclick = () => { S.h.train = b.dataset.id; renderHistory(); }));
  renderReplay();
  renderDiagram();
  renderFx();
}

function replayStats(t) {
  const seeds = t.stops.filter((s) => s.is_seed && s.actual !== null);
  const pers = seeds.length ? seeds[seeds.length - 1].actual : null;
  const ev = t.stops.filter((s) => s.forecast !== null && s.actual !== null);
  const mae = ev.length ? mean(ev.map((s) => Math.abs(s.forecast - s.actual))) : null;
  const pmae = ev.length && pers !== null ? mean(ev.map((s) => Math.abs(pers - s.actual))) : null;
  return { pers, n: ev.length, mae, pmae, skill: mae !== null && pmae > 0 ? 1 - mae / pmae : null };
}

function renderReplay() {
  const t = S.h.day.trains.find((x) => x.train_id === S.h.train), st = t.stops, R = replayStats(t);
  const last = st[st.length - 1], sk = R.skill;
  $("h-kpis").innerHTML = [
    ["Model error", R.mae === null ? "—" : `${f1(R.mae)}<small style="display:inline;font-size:14px"> min</small>`, `mean absolute error over ${R.n} forecast stops`, "var(--red)"],
    ["Persistence error", R.pmae === null ? "—" : `${f1(R.pmae)}<small style="display:inline;font-size:14px"> min</small>`, `baseline: stays ${f1(R.pers)} min late`, NEUTRAL],
    ["Skill vs persistence", sk === null ? "—" : `${sk > 0 ? "+" : ""}${Math.round(sk * 100)}%`, sk === null ? "persistence was exact" : sk >= 0 ? "model error lower than persistence" : "persistence did better on this run", sk === null ? "var(--navy2)" : sk >= 0 ? "var(--ok)" : "var(--warn)"],
    [`At ${esc(last.station)}`, `${sgn(last.actual)}<small style="display:inline;font-size:14px"> min</small>`, `actual · model said ${sgn(last.forecast ?? last.actual)} · persistence ${sgn(R.pers)}`, "var(--navy2)"],
  ].map(kpi).join("");

  const W = 940, H = 330, L = 52, Rm = 96, T = 18, B = 88, n = st.length, sl = S.h.day.seed_len;
  const vals = [5, R.pers ?? 0];
  st.forEach((s) => { if (s.actual !== null) vals.push(s.actual); if (s.forecast !== null) vals.push(s.forecast + (s.band || 0)); });
  const yMax = Math.ceil(Math.max(...vals) / 5) * 5;
  const step = (W - L - Rm) / Math.max(1, n - 1);
  const px = (i) => L + i * step, py = (v) => T + (1 - Math.max(0, v) / yMax) * (H - T - B);
  const fc = st.map((s, i) => [s, i]).filter(([s]) => s.forecast !== null);
  const act = st.map((s, i) => [s, i]).filter(([s]) => s.actual !== null);
  const lastSeed = sl - 1;
  let g = "";
  const yStep = yMax <= 10 ? 2 : yMax <= 30 ? 5 : 10;
  for (let v = 0; v <= yMax; v += yStep) g += `<line x1="${L}" x2="${W - Rm}" y1="${py(v)}" y2="${py(v)}" stroke="${GRID}"/><text x="${L - 8}" y="${py(v) + 4}" text-anchor="end" font-size="11" fill="${AX}">${v}</text>`;
  g += `<rect x="${L - step / 2}" y="${T}" width="${step * sl}" height="${H - T - B}" fill="rgba(255,255,255,.04)"/><text x="${L - step / 2 + 4}" y="${T + 12}" font-size="10" fill="${AX}">seeds (observed)</text>`;
  const band = fc.length ? fc.map(([s, i]) => `${px(i)},${py(s.forecast + (s.band || 0))}`).concat([...fc].reverse().map(([s, i]) => `${px(i)},${py(s.forecast - (s.band || 0))}`)).join(" ") : "";
  const path = (pts) => pts.map(([x, y], k) => `${k ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
  const seedEnd = st[lastSeed] && st[lastSeed].actual !== null ? [[px(lastSeed), py(st[lastSeed].actual)]] : [];
  const fPts = seedEnd.concat(fc.map(([s, i]) => [px(i), py(s.forecast)]));
  const aPts = act.map(([s, i]) => [px(i), py(s.actual)]);
  const pPts = R.pers === null ? [] : [[px(lastSeed), py(R.pers)], [px(n - 1), py(R.pers)]];
  // direct labels at the right end, nudged apart
  const ends = [["Actual", aPts], ["Model forecast", fPts], ["Persistence", pPts]].filter(([, p]) => p.length)
    .map(([k, p]) => ({ k, y: p[p.length - 1][1] })).sort((a, b) => a.y - b.y);
  ends.forEach((e, i) => { if (i && e.y - ends[i - 1].y < 13) e.y = ends[i - 1].y + 13; });
  const every = Math.max(1, Math.ceil(n / 20));
  const xl = st.map((s, i) => (i % every && i !== n - 1) ? "" : `<text x="${px(i)}" y="${H - B + 14}" font-size="10" fill="${AX}" text-anchor="end" transform="rotate(-40 ${px(i)} ${H - B + 14})">${esc(s.station)}</text>`).join("");
  $("h-replay").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Replay of train ${esc(t.train_no)}: seeds, model forecast, actual delay and persistence along the route">
    ${g}${band ? `<polygon points="${band}" fill="rgba(226,35,63,.16)"/>` : ""}
    ${pPts.length ? `<path d="${path(pPts)}" fill="none" stroke="${NEUTRAL}" stroke-width="2" stroke-dasharray="6 5"/>` : ""}
    <path d="${path(aPts)}" fill="none" stroke="#fff" stroke-width="2"/>
    ${act.filter(([s]) => !s.is_seed).map(([s, i]) => `<circle cx="${px(i)}" cy="${py(s.actual)}" r="2.6" fill="#fff"/>`).join("")}
    <path d="${path(fPts)}" fill="none" stroke="var(--red)" stroke-width="2.6"/>
    ${fc.map(([s, i]) => `<circle cx="${px(i)}" cy="${py(s.forecast)}" r="3" fill="var(--red)" stroke="#0d1733" stroke-width="1.5"/>`).join("")}
    ${act.filter(([s]) => s.is_seed).map(([s, i]) => `<circle cx="${px(i)}" cy="${py(s.actual)}" r="6" fill="#fff" stroke="var(--red)" stroke-width="2.5"/>`).join("")}
    ${ends.map((e) => `<text x="${W - Rm + 8}" y="${e.y + 4}" font-size="11" fill="#d6dbe7">${e.k}</text>`).join("")}
    <line id="h-cross" x1="0" x2="0" y1="${T}" y2="${H - B}" stroke="rgba(255,255,255,.35)" visibility="hidden"/>
    <rect x="${L - step / 2}" y="${T}" width="${W - L - Rm + step}" height="${H - T - B}" fill="transparent" id="h-hit"/>
    ${xl}<text x="${L}" y="${T - 5}" font-size="10" fill="${AX}">minutes late</text></svg>`;
  const svg = $("h-replay").querySelector("svg"), cross = $("h-cross"), viz = $("h-replay");
  $("h-hit").onmousemove = (ev) => {
    const i = Math.max(0, Math.min(n - 1, Math.round((svgX(svg, ev, W) - L) / step))), s = st[i];
    cross.setAttribute("x1", px(i)); cross.setAttribute("x2", px(i)); cross.setAttribute("visibility", "visible");
    const row = (k, v) => `<div class="r"><span>${k}</span><b class="num">${v}</b></div>`;
    vtip(viz, `<b>${esc(s.station)}</b> <span class="note">dep ${s.dep}</span>
      ${row(s.is_seed ? "Observed (seed)" : "Actual", s.actual === null ? "—" : `${f1(s.actual)} min`)}
      ${s.forecast !== null ? row("Model forecast", `${f1(s.forecast)} ± ${f1(s.band)} min`) : ""}
      ${!s.is_seed && R.pers !== null ? row("Persistence", `${f1(R.pers)} min`) : ""}
      ${s.forecast !== null && s.actual !== null ? row("Model error", `${f1(Math.abs(s.forecast - s.actual))} min`) : ""}`, ev);
  };
  $("h-hit").onmouseleave = () => { cross.setAttribute("visibility", "hidden"); vtip(viz, null); };
  $("h-rleg").innerHTML = [
    [LS.dot("#fff", "var(--red)"), `Seeds: observed delay at the first ${sl} stops`],
    [LS.line("var(--red)"), "Model forecast"], [LS.box("rgba(226,35,63,.3)"), "± typical error"],
    [LS.line("#fff", 2), "Actual delay"], [LS.line(NEUTRAL, 2, "6 5"), "Persistence baseline"],
  ].map(([s, k]) => `<span>${s}${k}</span>`).join("");
  $("h-rnote").innerHTML = `${esc(t.train_no)} · ${esc(TYPE_TXT[t.type] || t.type)} · ${esc(t.origin)} ${t.sched_start} → ${esc(t.terminus)} ${t.sched_end} · ${t.n_stops} stops.`
    + (sk !== null && sk < 0 ? ` <b>Why persistence won here:</b> the model expects delay to build up along the route — right on average (71% of services depart late and delay grows), so across all recorded runs it beats persistence at every distance. On a run that stays steady, as this one did, that expectation over-forecasts.` : "");
  $("h-rtbl").innerHTML = `<tr><th>#</th><th>Station</th><th>Dep</th><th></th><th>Actual</th><th>Forecast</th><th>Persistence</th><th>Model error</th></tr>`
    + st.map((s, i) => `<tr><td class="num">${i + 1}</td><td>${esc(s.station)}</td><td class="num">${s.dep}</td><td>${s.is_seed ? `<span class="chip type">seed</span>` : ""}</td>
      <td class="num">${f1(s.actual)}</td><td class="num">${s.forecast === null ? "—" : `${f1(s.forecast)} ± ${f1(s.band)}`}</td>
      <td class="num">${s.is_seed ? "—" : f1(R.pers)}</td><td class="num">${s.forecast !== null && s.actual !== null ? f1(Math.abs(s.forecast - s.actual)) : "—"}</td></tr>`).join("");
}

function renderDiagram() {
  const D = S.h.day; if (!D) return;
  const km = Object.fromEntries((S.line?.stations || []).map((s) => [s.station, s.km]));
  if (!Object.keys(km).length) { $("h-diagram").innerHTML = `<div class="empty">Station distances are not available.</div>`; return; }
  const A = D.trains.filter((t) => t.tier === "A"), B2 = S.h.tierb ? D.trains.filter((t) => t.tier !== "A") : [];
  const shown = [...B2, ...A];   // Tier A drawn on top
  if (!shown.length) { $("h-diagram").innerHTML = `<div class="empty">No services that day.</div>`; return; }
  const W = 1000, H = 600, L = 128, R = 56, T = 14, B = 34;
  const kmMax = Math.max(...Object.values(km));
  const delay = (s, kind) => kind === "sched" ? 0 : kind === "actual" ? s.actual : (s.is_seed ? s.actual : s.forecast);
  const ptsOf = (t, kind) => t.stops.flatMap((s, i) => {
    const d = delay(s, kind); if (d === null || d === undefined) return [];
    const y = km[s.station];
    return i === 0 ? [[s.dep_min + d, y]] : i === t.stops.length - 1 ? [[s.arr_min + d, y]] : [[s.arr_min + d, y], [s.dep_min + d, y]];
  });
  const all = shown.flatMap((t) => [...ptsOf(t, "sched"), ...ptsOf(t, "actual"), ...ptsOf(t, "fc")]).map((p) => p[0]);
  const x0 = Math.floor((Math.min(...all) - 5) / 30) * 30, x1 = Math.ceil((Math.max(...all) + 5) / 30) * 30;
  const px = (m) => L + ((m - x0) / (x1 - x0)) * (W - L - R), py = (k) => T + (k / kmMax) * (H - T - B);
  const path = (pts) => pts.map(([m, k], i) => `${i ? "L" : "M"}${px(m).toFixed(1)},${py(k).toFixed(1)}`).join("");
  let g = "";
  for (let m = x0; m <= x1; m += 30) g += `<line x1="${px(m)}" x2="${px(m)}" y1="${T}" y2="${H - B}" stroke="${GRID}"/><text x="${px(m)}" y="${H - B + 16}" font-size="10.5" fill="${AX}" text-anchor="middle">${hm(m)}</text>`;
  let lastY = -99;
  (S.route || []).forEach((r) => {
    const k = km[r.station]; if (k === undefined) return;
    const y = py(k), lab = MAIN.includes(r.seq) || y - lastY >= 13;
    g += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="${MAIN.includes(r.seq) ? "rgba(255,255,255,.1)" : "rgba(255,255,255,.04)"}"/>`;
    if (lab) { g += `<text x="${L - 8}" y="${y + 3.5}" font-size="10" fill="${MAIN.includes(r.seq) ? "#d6dbe7" : AX}" text-anchor="end">${esc(r.station)}</text>`; lastY = y; }
  });
  // headway links: leader's stop -> follower's stop, at scheduled times
  const ids = new Set(shown.map((t) => t.train_id)), byT = Object.fromEntries(D.trains.map((t) => [t.train_id, t]));
  const at = (tid, seq) => { const s = byT[tid].stops.find((x) => x.seq === seq); return s && [s.dep_min, km[s.station]]; };
  const links = S.h.links ? (D.headway || []).filter((h) => ids.has(h.a) && ids.has(h.b)).map((h) => {
    const a = at(h.a, h.a_seq), b = at(h.b, h.b_seq); if (!a || !b) return "";
    return `<line x1="${px(a[0])}" y1="${py(a[1])}" x2="${px(b[0])}" y2="${py(b[1])}" stroke="#fff" stroke-opacity=".22" stroke-width="1" stroke-dasharray="1.5 3.5"/>`;
  }).join("") : "";
  const labels = [];
  const lines = shown.map((t) => {
    const isA = t.tier === "A", c = isA ? typeCol(t.type) : NEUTRAL, fpts = ptsOf(t, "fc"), apts = ptsOf(t, "actual");
    const seeds = t.stops.filter((s) => s.is_seed && s.actual !== null).map((s) => [s.dep_min + s.actual, km[s.station]]);
    const end = fpts[fpts.length - 1] || ptsOf(t, "sched").slice(-1)[0];
    labels.push({ x: px(end[0]) + 6, y: py(end[1]) + 4, txt: t.train_no, a: isA });
    return `<g class="tl" data-id="${esc(t.train_id)}">
      <path d="${path(ptsOf(t, "sched"))}" fill="none" stroke="${AX}" stroke-opacity=".55" stroke-width="1"/>
      ${isA ? `<path d="${path(apts)}" fill="none" stroke="${c}" stroke-width="1.6" stroke-dasharray="6 4"/>` : ""}
      <path d="${path(fpts)}" fill="none" stroke="${c}" stroke-width="${isA ? 2.4 : 1.3}" stroke-opacity="${isA ? 1 : .55}"/>
      ${isA ? seeds.map(([m, k]) => `<circle cx="${px(m)}" cy="${py(k)}" r="3.2" fill="#fff" stroke="#0d1733" stroke-width="1.5"/>`).join("") : ""}
      <path d="${path(fpts)}" fill="none" stroke="transparent" stroke-width="14" class="hit"/></g>`;
  }).join("");
  // keep train numbers apart: move a label up until its box clears every placed one
  const placed = [], wOf = (l) => 7.2 * String(l.txt).length + 2;
  labels.sort((a, b) => a.x - b.x).forEach((l) => {
    const hit = () => placed.some((q) => l.x < q.x + wOf(q) && q.x < l.x + wOf(l) && Math.abs(q.y - l.y) < 12);
    for (let k = 0; k < 12 && hit(); k++) l.y -= 12;
    placed.push(l);
  });
  $("h-diagram").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Time-distance diagram: ${A.length} Tier A trains, scheduled, forecast and actual">
    <style>.tl{transition:opacity .12s}.dimmed .tl{opacity:.18}.dimmed .tl.hi{opacity:1}</style>
    ${g}<g>${links}</g><g id="h-lines">${lines}</g>
    ${labels.map((l) => `<text x="${l.x}" y="${l.y}" font-size="11" font-weight="700" fill="${l.a ? "#fff" : AX}">${esc(l.txt)}</text>`).join("")}
    <text x="${L}" y="${H - 4}" font-size="10" fill="${AX}">time of day →</text></svg>`;
  const viz = $("h-diagram"), grp = $("h-lines");
  grp.querySelectorAll(".tl").forEach((el) => {
    const t = byT[el.dataset.id], R = replayStats(t), last = t.stops[t.stops.length - 1];
    el.onmousemove = (ev) => {
      grp.classList.add("dimmed"); el.classList.add("hi");
      vtip(viz, `<b>${esc(t.train_no)}</b> <span class="note">${esc(TYPE_TXT[t.type] || t.type)} · Tier ${esc(t.tier)}</span>
        <div class="r"><span>Scheduled</span><b class="num">${t.sched_start} → ${t.sched_end}</b></div>
        <div class="r"><span>At ${esc(last.station)}: actual</span><b class="num">${sgn(last.actual)} min</b></div>
        <div class="r"><span>Model forecast</span><b class="num">${sgn(last.forecast ?? last.actual)} min</b></div>
        <div class="r"><span>Model error (MAE)</span><b class="num">${f1(R.mae)} min</b></div>
        <div class="note" style="margin-top:4px">Click to replay this train</div>`, ev);
    };
    el.onmouseleave = () => { grp.classList.remove("dimmed"); el.classList.remove("hi"); vtip(viz, null); };
    el.onclick = () => { S.h.train = t.train_id; renderHistory(); $("h-tabs").scrollIntoView({ behavior: "smooth", block: "center" }); };
    el.style.cursor = "pointer";
  });
  const types = [...new Set(A.map((t) => t.type))].sort((a, b) => Object.keys(TYPE_COL).indexOf(a) - Object.keys(TYPE_COL).indexOf(b));
  $("h-dleg").innerHTML = [
    ...types.map((ty) => [LS.line(typeCol(ty), 3), TYPE_TXT[ty] || ty]),
    [LS.line(AX, 1), "Scheduled"], [LS.line("#fff", 2.4), "Forecast (solid)"], [LS.line("#fff", 1.6, "6 4"), "Actual (dashed)"],
    [LS.dot("#fff"), "Seeds (observed)"],
    ...(S.h.links ? [[LS.line("rgba(255,255,255,.6)", 1.2, "1.5 3"), "Headway link in the model's graph"]] : []),
    ...(S.h.tierb ? [[LS.line(NEUTRAL, 1.3), "Tier B service (forecast)"]] : []),
  ].map(([s, k]) => `<span>${s}${k}</span>`).join("");
}

function renderFx() {
  const F = S.h.fx;
  if (!F) { $("h-fxhint").textContent = "The measurement file is missing. Run backend/measure_added_train.py."; $("h-fx").innerHTML = ""; return; }
  $("h-fxhint").innerHTML = `Measured on all ${F.days} recorded days. Each train in turn was removed from its day and added back
    (${F.runs} cases), forecasting the day exactly as the dashboard does when a train is added, and every other train's forecast was compared.
    Shown: how far each other train's forecast moved at its most-affected stop.`;
  const V = [["unreported", "Added, no delays reported yet", "treated as on time"],
             ["actual", "Added, its real delays reported", "the normal case"],
             ["late20", "Added running 20 min late", "stress test"]];
  const pc = (a, b) => b ? `${Math.round((100 * a) / b)}%` : "—";
  const cell = ([k, h, sub]) => { const v = F.variants[k], a = v.all, nb = v.neighbours, ot = v.others;
    return `<div class="cell"><h4>${h} <span class="note" style="font-weight:500">· ${sub}</span></h4>
      <div class="big num">${f1(a.mean)} <small style="font-size:13px;font-weight:500">min average move</small></div>
      <div class="sm">${pc(a.over_1, a.pairs)} of other trains moved more than 1 min · largest ${f1(a.max)} min</div>
      <table style="margin-top:8px"><tr><th></th><th>Avg</th><th>95% within</th><th>Max</th></tr>
        <tr><td>Linked by headway</td><td class="num">${f1(nb.mean)}</td><td class="num">${f1(nb.p95)}</td><td class="num">${f1(nb.max)}</td></tr>
        <tr><td>Not linked</td><td class="num">${f1(ot.mean)}</td><td class="num">${f1(ot.p95)}</td><td class="num">${f1(ot.max)}</td></tr></table>
      ${a.norm_mean !== undefined ? `<div class="sm" style="margin-top:8px">Split: the new train's mere presence (day-wide normalisation) moves others ${f1(a.norm_mean)} min on average; its headway links move them ${f1(a.link_mean)} min (linked trains ${f1(nb.link_mean)}).</div>` : ""}</div>`; };
  const rows = (F.by_added.actual || []).filter((r) => r.runs >= 10).sort((a, b) => b.mean - a.mean);
  const name = (id) => { const t = S.h.day?.trains.find((x) => x.train_id === id); return t ? `${esc(t.train_no)} <span class="chip type">${esc(t.type)}</span>` : esc(id); };
  $("h-fx").innerHTML = `<div class="fx">${V.map(cell).join("")}</div>
    <p class="note" style="margin:10px 0 4px"><b>Why unlinked trains move too:</b> the model normalises its internal values across every train of the day at once
      (graph-wide layer normalisation), so any new train slightly shifts all the others, linked or not. Only the part that comes
      through headway links is train-to-train interaction; the rest is a side effect of how the model was built.</p>
    <h4 class="subh">By the train that was added (its real delays reported)</h4>
    <div class="scroll-x"><table><tr><th>Added train</th><th>Days</th><th>Avg move of others</th><th>Largest</th>${rows[0]?.link_mean !== undefined ? "<th>via headway links (avg)</th>" : ""}</tr>
      ${rows.map((r) => `<tr><td>${name(r.added)}</td><td class="num">${r.runs}</td><td class="num">${f1(r.mean)} min</td><td class="num">${f1(r.max)} min</td>${r.link_mean !== undefined ? `<td class="num">${f1(r.link_mean)} min</td>` : ""}</tr>`).join("")}</table></div>`;
}

/* =========================================================== SETTINGS */
function ruleText() {
  return `On time: up to ${S.cfg.ontime} min late · Delayed: over ${S.cfg.ontime} and under ${S.cfg.crit} min · Critical: ${S.cfg.crit} min or more.`;
}
function renderSettings() {
  $("s-ontime").value = S.cfg.ontime; $("s-crit").value = S.cfg.crit; $("s-home").value = S.cfg.home;
  $("s-rule").textContent = ruleText();
  const c = S.clock;
  document.querySelector(`input[name="c-mode"][value="${c.mode}"]`).checked = true;
  $("c-start").value = hm(c.start); $("c-speed").value = String(c.speed);
  renderClockState();
  loadAccounts();
  const i = S.info;
  if (i && i.loaded !== false) {
    $("s-model").innerHTML = [["Architecture", `${String(i.architecture).toUpperCase()} · ${i.layers} layers · ${i.heads} heads`],
      ["Parameters", i.parameters?.toLocaleString()], ["Reported stops", `${i.seed_len} (seed), forecasts the rest`], ["Trained on", `${i.trained_on_days} days`],
      ["Validation MAE", `${i.val_rollout_mae} min`], ["Predicts", "departure delay at each stop"],
      ["Recorded data", `${i.n_dates} days · ${i.n_services} services · ${i.n_stations} stations`]]
      .map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
  }
}
function renderClockState() {
  const c = S.clock;
  $("c-state").textContent = c.mode === "demo"
    ? `Demo clock at ${hm(nowF())}, ${c.paused ? "paused" : `running ×${c.speed}`}. Today's date stays ${dateTxt(S.date || todayISO())}.`
    : `Following the real clock (${hm(nowF())}).`;
  $("c-pause").textContent = c.paused ? "Resume" : "Pause";
  $("c-pause").title = "Freeze the demo clock — trains stop moving while you explain or type in delays";
  $("c-pause").disabled = c.mode !== "demo";
  $("c-apply").textContent = c.mode === "demo" ? "Restart demo" : "Start demo";
}
document.querySelectorAll('input[name="c-mode"]').forEach((r) => (r.onchange = () => {
  if (r.value === "live" && r.checked) { S.clock.mode = "live"; saveClock(); clockChanged(); }
  if (r.value === "demo" && r.checked) $("c-apply").click();
}));
/* every demo starts from a clean slate: today's reported delays are wiped */
$("c-apply").onclick = async () => {
  const start = toMin($("c-start").value || "15:30"), speed = +$("c-speed").value, m = $("c-msg");
  S.clock = { mode: "demo", start, speed, at: start, t0: Date.now(), paused: false };
  saveClock(); S.sel = new Set(); S.focus = null; clockChanged();
  try { setLive(await api("/api/live/clear", { date: S.date })); render();
    m.className = "msg ok"; m.textContent = `Demo started at ${hm(start)} — reported delays cleared, every train is awaiting delays.`; }
  catch (e) { m.className = "msg err"; m.textContent = e.message; }
};
$("c-speed").onchange = () => {
  if (S.clock.mode !== "demo") return;
  const at = nowF(); Object.assign(S.clock, { speed: +$("c-speed").value, at, t0: Date.now() }); saveClock(); clockChanged();
};
$("c-pause").onclick = () => {
  const c = S.clock; if (c.mode !== "demo") return;
  if (c.paused) Object.assign(c, { paused: false, t0: Date.now() }); else Object.assign(c, { paused: true, at: nowF() });
  saveClock(); clockChanged();
};
function clockChanged() {
  document.querySelector(`input[name="c-mode"][value="${S.clock.mode}"]`).checked = true;
  S.touched = false; S.lastMin = -1; tick(); renderClockState();
}
$("c-clear").onclick = async () => {
  const b = $("c-clear"), m = $("c-msg");
  if (!b.dataset.armed) { b.dataset.armed = 1; b.textContent = "Click again to clear all of today's reports"; return; }
  delete b.dataset.armed; b.textContent = "Clear today's reported delays";
  try { setLive(await api("/api/live/clear", { date: S.date })); m.className = "msg ok"; m.textContent = "Cleared. Every train is back to awaiting delays."; }
  catch (e) { m.className = "msg err"; m.textContent = e.message; }
};
$("s-save").onclick = () => {
  const o = parseFloat($("s-ontime").value), c = parseFloat($("s-crit").value), m = $("s-msg");
  if (!(o >= 0) || !(c > o)) { m.className = "msg err"; m.textContent = "Critical must be greater than the on-time limit."; return; }
  S.cfg = { ontime: o, crit: c, home: $("s-home").value, v: 2 }; store.set("cfg", S.cfg);
  $("s-rule").textContent = ruleText();
  m.className = "msg ok"; m.textContent = "Saved.";
};
$("pwform").onsubmit = async (e) => {
  e.preventDefault(); const m = $("pw-msg");
  if ($("pw-new").value !== $("pw-new2").value) { m.className = "msg err"; m.textContent = "New passwords do not match."; return; }
  try {
    await api("/api/auth/password", { current: $("pw-cur").value, new: $("pw-new").value });
    m.className = "msg ok"; m.textContent = "Password updated."; $("pwform").reset();
  } catch (err) { m.className = "msg err"; m.textContent = err.message; }
};

/* --------------------------------------------- accounts (administrators) */
async function loadAccounts() {
  if (!S.me || S.me.role !== "admin") return;
  try { renderAccounts(await api("/api/admin/accounts")); } catch (e) { $("a-msg").className = "msg err"; $("a-msg").textContent = e.message; }
}
function renderAccounts(a) {
  const when = (t) => t ? new Date(t * 1000).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
  $("a-npend").textContent = a.requests.length ? `(${a.requests.length})` : "";
  $("a-pending").innerHTML = a.requests.map((r) => `<div class="arow" data-email="${esc(r.email)}">
      <span class="who"><b>${esc(r.name)}</b><small>${esc(r.email)} · asked ${when(r.requested)}</small></span>
      <button class="btn red" type="button" data-ok="user">Approve</button>
      <button class="btn" type="button" data-ok="admin">Approve as admin</button>
      <button class="linkbtn danger" type="button" data-no>Reject</button></div>`).join("")
    || `<p class="note" style="margin:0">No requests waiting.</p>`;
  $("a-users").innerHTML = a.users.map((u) => `<div class="arow" data-email="${esc(u.email)}">
      <span class="who"><b>${esc(u.name || u.email)}</b> ${u.role === "admin" ? '<span class="chip type">admin</span>' : ""}<small>${esc(u.email)}</small></span>
      <input class="in" type="password" placeholder="New password" autocomplete="new-password" aria-label="New password for ${esc(u.email)}">
      <button class="btn" type="button" data-pw>Set password</button>
      ${u.email === S.me.user ? "" : `<button class="linkbtn danger" type="button" data-rm>Remove</button>`}</div>`).join("");
  const msg = (ok, t) => { $("a-msg").className = "msg " + (ok ? "ok" : "err"); $("a-msg").textContent = t; };
  const enc = (row) => encodeURIComponent(row.dataset.email);
  $("a-pending").querySelectorAll(".arow").forEach((row) => {
    row.querySelectorAll("[data-ok]").forEach((b) => (b.onclick = async () => {
      try { renderAccounts(await api(`/api/admin/requests/${enc(row)}`, { approve: true, role: b.dataset.ok }));
        msg(true, `${row.dataset.email} can now sign in.`); } catch (e) { msg(false, e.message); }
    }));
    row.querySelector("[data-no]").onclick = async () => {
      try { renderAccounts(await api(`/api/admin/requests/${enc(row)}`, { approve: false })); msg(true, `Request from ${row.dataset.email} rejected.`); }
      catch (e) { msg(false, e.message); }
    };
  });
  $("a-users").querySelectorAll(".arow").forEach((row) => {
    row.querySelector("[data-pw]").onclick = async () => {
      const inp = row.querySelector("input");
      try { await api(`/api/admin/users/${enc(row)}/password`, { new: inp.value }); inp.value = "";
        msg(true, `New password set for ${row.dataset.email}. Tell them to change it in Settings after signing in.`); }
      catch (e) { msg(false, e.message); }
    };
    const rm = row.querySelector("[data-rm]");
    if (rm) rm.onclick = async () => {
      if (!rm.dataset.armed) { rm.dataset.armed = 1; rm.textContent = "Click again to remove"; return; }
      try { renderAccounts(await api(`/api/admin/users/${enc(row)}`, undefined, "DELETE")); msg(true, `${row.dataset.email} removed.`); }
      catch (e) { msg(false, e.message); }
    };
  });
}
async function loadCredits() {
  try {
    const c = await (await fetch("/static/img/trains/credits.json")).json();
    $("credits").innerHTML = [
      ["Login", "https://commons.wikimedia.org/wiki/File:M7_class.jpg", "M7 class", "Hafiz Issadeen", "CC BY 2.0"],
      ...c.map((x) => [x.file.replace(".jpg", ""), x.url, x.title, x.author, x.license])]
      .map(([k, u, t, a, l]) => `<dt>${esc(k)}</dt><dd><a href="${esc(u)}" target="_blank" rel="noopener">${esc(t)}</a> — ${esc(a)}, ${esc(l)}</dd>`).join("");
  } catch { /* credits are informational */ }
}

/* =============================================================== init */
(async function init() {
  S.date = todayISO();
  tick(); setInterval(tick, 1000);
  api("/api/auth/me").then((m) => {
    S.me = m; $("whoami").textContent = "· " + (m.name || m.user);
    $("s-user").textContent = m.name ? `${m.name} (${m.user})` : m.user;
    $("acctcard").hidden = m.role !== "admin";
    if (S.page === "settings") loadAccounts();
  }).catch(() => {});
  loadCredits();
  S.page = PAGES[location.hash.slice(1)] ? location.hash.slice(1) : S.cfg.home;
  try {
    S.info = await api("/api/info");
    if (!S.info.loaded) { $("banner").textContent = `Model bundle not loaded: ${S.info.error}`; setPage(S.page); return; }
    [S.route, S.hist, S.line] = await Promise.all([api("/api/route"), api("/api/history"),
      fetch("/static/data/line.json").then((r) => r.json()).catch(() => null)]);
    initAddForm();
    setLive(await api(`/api/live?date=${S.date}`));
    initSearch();
    S.lastMin = nowMin();
    setPage(S.page);
  } catch (e) { $("banner").textContent = e.message; }
})();
