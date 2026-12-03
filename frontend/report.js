/* Insights → downloadable reports (CSV and PDF) for today.
 * Uses insightData() from app.js so the files match what the page shows.
 * The PDF is built in the browser with jsPDF (frontend/vendor, loaded on
 * first use); charts are drawn as SVG and placed in the PDF as images. */

const RC = { red: "#c8102e", navy: "#1e3a8a", ink: "#111827", muted: "#6b7280", grid: "#e5e7eb",
  ok: "#16a34a", warn: "#d97706", crit: "#dc2626", none: "#9ca3af", light: "#94a3b8" };
const RSTAT = { "On time": RC.ok, Delayed: RC.warn, Critical: RC.crit, "Awaiting delays": RC.none };
const ascii = (x) => String(x ?? "").replace(/→/g, "to").replace(/±/g, "+/-").replace(/[—–]/g, "-")
  .replace(/·/g, "|").replace(/×/g, "x").replace(/[^\x20-\x7e]/g, "");
const num = (x, d = 1) => (x === null || x === undefined || Number.isNaN(x)) ? "" : (+x).toFixed(d);
const stamp = () => `${S.date}_${hm(nowMin()).replace(":", "")}`;

function saveBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/* ------------------------------------------------------------------ CSV */
function reportCSV() {
  const D = insightData(), rows = [];
  const q = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const add = (...r) => rows.push(r.map(q).join(","));
  add("SLR-GAT daily insight report");
  add("Line", "Colombo Fort to Rambukkana");
  add("Date", S.date);
  add("Dashboard time", hm(nowMin()) + (S.clock.mode === "demo" ? " (demo clock)" : ""));
  add("Rule", ruleText());
  add();
  add("SUMMARY", "value", "note");
  add("Trains today", D.tr.length);
  add("With forecast", D.fc.length, `first ${S.live.seed_len} stops reported`);
  add("On time", D.n.ok); add("Delayed", D.n.warn); add("Critical", D.n.crit); add("Awaiting delays", D.n.none);
  add("Average predicted delay at final stop (min)", num(D.avg), "trains with a forecast");
  add("Punctuality today (forecast %)", D.todayP ?? "", `recorded average ${Math.round(D.avgPunct)}%`);
  add("Delay-minutes at final stops", D.delayMin ?? "");
  add("Most delayed train", D.worst ? D.worst.train_no : "", D.worst ? `${num(D.worst.predicted_final)} min at ${D.worst.terminus}` : "");
  add("Forecast margin at final stop (+/- min)", num(D.margin));
  add();
  add("TRAINS TODAY", "type", "origin", "departs", "terminus", "scheduled at final stop",
    ...Array.from({ length: S.live.seed_len }, (_, i) => `reported delay stop ${i + 1} (min)`),
    "predicted delay at final stop (min)", "+/- (min)", "predicted arrival", "status", "highest delay on the way (min)");
  D.trains.forEach(({ t, rep, arrival, status }) => add(t.train_no, t.type, t.origin, t.sched_start, t.terminus, t.sched_end,
    ...rep.map((v) => num(v)), num(t.predicted_final), num(t.band_final), arrival === null ? "" : hm(arrival), status, num(t.predicted_peak)));
  add();
  add("DELAY BY SERVICE TYPE", "today forecast avg (min)", "trains today", "recorded avg (min)");
  D.bytype.forEach((r) => add(r.ty, num(r.today), r.nToday, num(r.hist)));
  add();
  add("DELAY HOTSPOTS", "avg minutes gained per run", "runs");
  D.hot.forEach((h) => add(ascii(h.segment), num(h.gain, 2), h.runs));
  add();
  add("PUNCTUALITY TREND (recorded)", "on time %", "avg final delay (min)", "services");
  D.daily.forEach((x) => add(x.d, x.p, num(x.avg), x.n));
  add();
  add("FORECAST ERROR BY DISTANCE", "+/- min");
  D.band.forEach((b, i) => add(`${i + 1} stop${i ? "s" : ""} ahead`, num(b, 2)));
  add();
  add("SERVICE RELIABILITY (recorded)", "type", "runs", "on time %", "critical %", "avg final delay (min)", "90% within (min)", "worst (min)");
  D.rel.forEach((r) => add(r.no, r.type, r.n, r.ot, r.crit, num(r.avg), num(r.p90), num(r.worst)));
  saveBlob(new Blob(["﻿" + rows.join("\r\n")], { type: "text/csv;charset=utf-8" }), `slrgat_insights_${stamp()}.csv`);
}

/* ------------------------------------------------------- light charts */
const svgWrap = (W, H, body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Helvetica, Arial, sans-serif"><rect width="${W}" height="${H}" fill="#fff"/>${body}</svg>`;
const tx = (x, y, s, o = "") => `<text x="${x}" y="${y}" ${o}>${esc(ascii(s))}</text>`;

function yAxis(L, R, W, py, ticks, fmt) {
  return ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${py(v)}" y2="${py(v)}" stroke="${RC.grid}"/>` +
    tx(L - 8, py(v) + 4, fmt(v), `font-size="12" text-anchor="end" fill="${RC.muted}"`)).join("");
}
const niceMax = (v, step = 5) => Math.max(step, Math.ceil(v / step) * step);
const ticksTo = (ym) => { const st = ym <= 20 ? 5 : ym <= 60 ? 10 : 20, t = []; for (let v = 0; v <= ym + 1e-9; v += st) t.push(v); return t; };

function chartTrains(D) {           // predicted delay at final stop, per train today
  const items = D.trains.filter((x) => x.t.has_forecast), W = 1000, H = 380, L = 56, R = 16, T = 44, B = 70;
  if (!items.length) return svgWrap(W, 120, tx(W / 2, 64, "No forecasts yet: report the first stops' delays on the Trains page.", `font-size="16" text-anchor="middle" fill="${RC.muted}"`));
  const ym = niceMax(Math.max(S.cfg.crit + 2, ...items.map((x) => x.t.predicted_final + (x.t.band_final || 0))), 10);
  const py = (v) => T + (1 - Math.max(0, v) / ym) * (H - T - B), bw = (W - L - R) / items.length;
  let s = yAxis(L, R, W, py, ticksTo(ym), (v) => v.toFixed(0));
  [[S.cfg.ontime, RC.ok], [S.cfg.crit, RC.crit]].forEach(([v, c]) => (s += `<line x1="${L}" x2="${W - R}" y1="${py(v)}" y2="${py(v)}" stroke="${c}" stroke-dasharray="6 5"/>`));
  items.forEach(({ t, status }, i) => {
    const x = L + i * bw + bw * 0.18, w = bw * 0.64, v = t.predicted_final, y = py(v), b = t.band_final || 0;
    s += `<rect x="${x}" y="${y}" width="${w}" height="${py(0) - y}" fill="${RSTAT[status]}" rx="3"/>`;
    s += `<line x1="${x + w / 2}" x2="${x + w / 2}" y1="${py(v + b)}" y2="${py(v - b)}" stroke="${RC.ink}" stroke-width="1.5"/>`;
    s += tx(x + w / 2, py(v + b) - 6, (v > 0 ? "+" : "") + v.toFixed(1), `font-size="13" font-weight="700" text-anchor="middle" fill="${RC.ink}"`);
    s += tx(x + w / 2, H - B + 20, t.train_no, `font-size="13" font-weight="700" text-anchor="middle" fill="${RC.ink}"`);
    s += tx(x + w / 2, H - B + 38, t.type, `font-size="11" text-anchor="middle" fill="${RC.muted}"`);
  });
  s += tx(L, 14, "minutes late at final stop (bar), +/- measured error (line); dashed: on-time and critical limits", `font-size="12" fill="${RC.muted}"`);
  return svgWrap(W, H, s);
}

function chartTrend(D) {
  const d = D.daily, W = 1000, H = 330, L = 56, R = 16, T = 16, B = 40, n = d.length;
  const px = (i) => L + (i / Math.max(1, n - 1)) * (W - L - R), py = (v) => T + (1 - v / 100) * (H - T - B);
  let s = yAxis(L, R, W, py, [0, 25, 50, 75, 100], (v) => v + "%");
  s += `<line x1="${L}" x2="${W - R}" y1="${py(D.avgPunct)}" y2="${py(D.avgPunct)}" stroke="${RC.navy}" stroke-dasharray="6 5"/>`;
  s += tx(W - R, py(D.avgPunct) - 6, `average ${Math.round(D.avgPunct)}%`, `font-size="12" text-anchor="end" fill="${RC.navy}"`);
  s += `<path d="${d.map((x, i) => `${i ? "L" : "M"}${px(i)},${py(x.p)}`).join("")}" fill="none" stroke="${RC.red}" stroke-width="3"/>`;
  s += d.map((x, i) => `<circle cx="${px(i)}" cy="${py(x.p)}" r="3.5" fill="${RC.red}"/>`).join("");
  if (D.todayP !== null) s += tx(L + 6, T + 14, `today (forecast): ${D.todayP}%`, `font-size="13" font-weight="700" fill="${RC.ink}"`);
  [0, Math.floor(n / 4), Math.floor(n / 2), Math.floor((3 * n) / 4), n - 1].forEach((i) => d[i] && (s += tx(px(i), H - 14, d[i].d.slice(5), `font-size="12" text-anchor="middle" fill="${RC.muted}"`)));
  return svgWrap(W, H, s);
}

function chartTypes(D) {
  const r = D.bytype, W = 1000, H = 300, L = 56, R = 16, T = 30, B = 40;
  const ym = niceMax(Math.max(1, ...r.flatMap((x) => [x.today ?? 0, x.hist ?? 0])) * 1.08, 10);
  const py = (v) => T + (1 - Math.max(0, v) / ym) * (H - T - B), gw = (W - L - R) / r.length;
  let s = yAxis(L, R, W, py, ticksTo(ym), (v) => v.toFixed(0));
  r.forEach((x, i) => {
    [[x.today, RC.red, "today"], [x.hist, RC.light, "recorded"]].forEach(([v, c], k) => {
      const bx = L + i * gw + gw * 0.2 + k * gw * 0.31, w = gw * 0.28;
      if (v === null) { s += tx(bx + w / 2, py(0) - 8, "n/a", `font-size="12" text-anchor="middle" fill="${RC.muted}"`); return; }
      s += `<rect x="${bx}" y="${py(v)}" width="${w}" height="${py(0) - py(v)}" fill="${c}" rx="3"/>`;
      s += tx(bx + w / 2, py(v) - 6, v.toFixed(1), `font-size="13" font-weight="700" text-anchor="middle" fill="${RC.ink}"`);
    });
    s += tx(L + i * gw + gw / 2, H - 14, x.ty, `font-size="14" font-weight="700" text-anchor="middle" fill="${RC.ink}"`);
  });
  s += `<rect x="${W - 260}" y="6" width="12" height="12" fill="${RC.red}"/>` + tx(W - 242, 17, "today (forecast)", `font-size="12" fill="${RC.ink}"`);
  s += `<rect x="${W - 130}" y="6" width="12" height="12" fill="${RC.light}"/>` + tx(W - 112, 17, "recorded avg", `font-size="12" fill="${RC.ink}"`);
  return svgWrap(W, H, s);
}

function chartHot(D) {
  const h = D.hot.slice(0, 8), W = 1000, row = 36, H = Math.max(80, h.length * row + 20), L = 340, R = 90;
  const mx = Math.max(0.1, ...h.map((x) => x.gain));
  let s = "";
  h.forEach((x, i) => {
    const y = 10 + i * row, w = ((W - L - R) * Math.max(0, x.gain)) / mx;
    s += tx(L - 12, y + 19, x.segment, `font-size="13" text-anchor="end" fill="${RC.ink}"`);
    s += `<rect x="${L}" y="${y + 6}" width="${W - L - R}" height="18" fill="#f3f4f6" rx="4"/><rect x="${L}" y="${y + 6}" width="${w}" height="18" fill="${RC.red}" rx="4"/>`;
    s += tx(L + w + 8, y + 20, `+${x.gain.toFixed(2)} min`, `font-size="13" font-weight="700" fill="${RC.ink}"`);
  });
  return svgWrap(W, H, s);
}

function chartBand(D) {
  const b = D.band, W = 1000, H = 280, L = 56, R = 16, T = 24, B = 40, n = b.length, ym = niceMax(Math.max(...b), 2);
  const px = (i) => L + (i / Math.max(1, n - 1)) * (W - L - R), py = (v) => T + (1 - v / ym) * (H - T - B);
  let s = yAxis(L, R, W, py, [0, ym / 2, ym], (v) => "+/-" + v.toFixed(0));
  s += `<path d="M${px(0)},${py(0)} ${b.map((v, i) => `L${px(i)},${py(v)}`).join("")} L${px(n - 1)},${py(0)}Z" fill="rgba(200,16,46,.15)"/>`;
  s += `<path d="${b.map((v, i) => `${i ? "L" : "M"}${px(i)},${py(v)}`).join("")}" fill="none" stroke="${RC.red}" stroke-width="3"/>`;
  [0, 4, 9, 19, n - 1].filter((i) => i < n).forEach((i) => (s += tx(px(i), H - 14, `${i + 1}`, `font-size="12" text-anchor="middle" fill="${RC.muted}"`)));
  s += tx(W - R - 50, H - 14, "stops ahead of the last reported stop", `font-size="12" text-anchor="end" fill="${RC.muted}"`);
  return svgWrap(W, H, s);
}

function svgToPng(svg) {
  return new Promise((res, rej) => {
    const img = new Image(), m = svg.match(/width="(\d+)" height="(\d+)"/);
    img.onload = () => {
      const c = document.createElement("canvas"); c.width = +m[1] * 2; c.height = +m[2] * 2;
      const g = c.getContext("2d"); g.scale(2, 2); g.drawImage(img, 0, 0);
      res({ url: c.toDataURL("image/jpeg", 0.9), w: +m[1], h: +m[2] });
    };
    img.onerror = () => rej(new Error("chart could not be drawn"));
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  });
}

function loadJsPDF() {
  if (window.jspdf) return Promise.resolve(window.jspdf.jsPDF);
  return new Promise((res, rej) => {
    const s = document.createElement("script"); s.src = "/static/vendor/jspdf.umd.min.js";
    s.onload = () => res(window.jspdf.jsPDF); s.onerror = () => rej(new Error("PDF library could not be loaded"));
    document.head.appendChild(s);
  });
}

/* ------------------------------------------------------------------ PDF */
async function reportPDF() {
  const jsPDF = await loadJsPDF(), D = insightData();
  const doc = new jsPDF({ unit: "mm", format: "a4" }), PW = 210, PH = 297, M = 14, CW = PW - 2 * M;
  const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  let y = M;
  const color = (h) => doc.setTextColor(...hex(h));
  const text = (s, x, yy, o = {}) => doc.text(ascii(s), x, yy, o);
  const need = (h) => { if (y + h > PH - 16) { doc.addPage(); y = M; } };
  const h2 = (s, sub) => { need(16); doc.setFont("helvetica", "bold"); doc.setFontSize(12.5); color(RC.ink); text(s, M, y + 5);
    if (sub) { doc.setFont("helvetica", "normal"); doc.setFontSize(8.5); color(RC.muted);
      const ls = doc.splitTextToSize(ascii(sub), CW); ls.forEach((l, k) => text(l, M, y + 10 + k * 3.8)); y += 13 + (ls.length - 1) * 3.8; } else y += 9; };
  const section = async (title, sub, svg) => { const p = await svgToPng(svg), h = (CW * p.h) / p.w; need(h + 18); h2(title, sub);
    doc.addImage(p.url, "JPEG", M, y, CW, h); y += h + 5; };
  const table = (cols, rows, widths, opt = {}) => {
    const rh = 6.2, fs = opt.fs || 8;
    const head = () => { doc.setFillColor(...hex(RC.navy)); doc.rect(M, y, CW, rh + 0.6, "F"); doc.setFont("helvetica", "bold"); doc.setFontSize(fs); doc.setTextColor(255, 255, 255);
      let x = M; cols.forEach((c, i) => { text(c, x + 1.8, y + 4.3); x += widths[i]; }); y += rh + 0.6; };
    need(rh * 3); head();
    rows.forEach((r, k) => {
      if (y + rh > PH - 16) { doc.addPage(); y = M; head(); }
      if (k % 2) { doc.setFillColor(246, 247, 249); doc.rect(M, y, CW, rh, "F"); }
      doc.setFont("helvetica", "normal"); doc.setFontSize(fs);
      let x = M; r.forEach((c, i) => { const cell = typeof c === "object" && c ? c : { v: c };
        color(cell.c || RC.ink); if (cell.b) doc.setFont("helvetica", "bold");
        text(doc.splitTextToSize(ascii(cell.v ?? ""), widths[i] - 3)[0] || "", x + 1.8, y + 4.3); doc.setFont("helvetica", "normal"); x += widths[i]; });
      y += rh;
    });
    y += 5;
  };

  // header band
  doc.setFillColor(...hex("#0b1430")); doc.rect(0, 0, PW, 30, "F");
  doc.setFillColor(...hex(RC.red)); doc.rect(0, 30, PW, 1.4, "F");
  doc.setFont("helvetica", "bold"); doc.setFontSize(17); doc.setTextColor(255, 255, 255);
  text("Daily insight report", M, 13);
  doc.setFont("helvetica", "normal"); doc.setFontSize(9.5); doc.setTextColor(214, 219, 231);
  text(`Colombo Fort to Rambukkana  |  ${dateTxt(S.date, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}  |  at ${hm(nowMin())}${S.clock.mode === "demo" ? " (demo clock)" : ""}`, M, 20.5);
  text("SLR-GAT delay forecasts (the model predicts the departure delay at each stop)", M, 26);
  y = 38;

  // KPI tiles
  const tiles = [["Trains today", String(D.tr.length), `${D.fc.length} with forecast`],
    ["On time", String(D.n.ok), `up to ${S.cfg.ontime} min late`, RC.ok], ["Delayed", String(D.n.warn), `over ${S.cfg.ontime}, under ${S.cfg.crit} min`, RC.warn],
    ["Critical", String(D.n.crit), `${S.cfg.crit} min or more`, RC.crit],
    ["Average delay", D.avg === null ? "-" : `${num(D.avg)} min`, "at final stop"],
    ["Punctuality", D.todayP === null ? "-" : `${D.todayP}%`, `recorded avg ${Math.round(D.avgPunct)}%`],
    ["Most delayed", D.worst ? D.worst.train_no : "-", D.worst ? `${num(D.worst.predicted_final)} min at ${D.worst.terminus}` : "awaiting delays"],
    ["Forecast margin", D.margin === null ? "-" : `+/-${num(D.margin)} min`, "avg measured error"]];
  const tw = (CW - 3 * 3) / 4, th = 19;
  tiles.forEach(([k, v, sub, c], i) => {
    const x = M + (i % 4) * (tw + 3), yy = y + Math.floor(i / 4) * (th + 3);
    doc.setDrawColor(...hex(RC.grid)); doc.setFillColor(250, 250, 251); doc.roundedRect(x, yy, tw, th, 1.5, 1.5, "FD");
    doc.setFillColor(...hex(c || RC.navy)); doc.rect(x, yy, 1.2, th, "F");
    doc.setFont("helvetica", "normal"); doc.setFontSize(7.5); color(RC.muted); text(k.toUpperCase(), x + 4, yy + 5);
    doc.setFont("helvetica", "bold"); doc.setFontSize(13); color(RC.ink); text(v, x + 4, yy + 12);
    doc.setFont("helvetica", "normal"); doc.setFontSize(7); color(RC.muted); text(doc.splitTextToSize(ascii(sub), tw - 6)[0], x + 4, yy + 16.5);
  });
  y += 2 * th + 3 + 7;

  await section("Predicted delay at the final stop", "Forecast from the first reported stops. Predicted arrival = scheduled time at the final stop + predicted delay.", chartTrains(D));
  h2("Trains today");
  table(["Train", "Type", "To", "Departs", "Reported (min)", "Final stop delay", "Pred. arrival", "Status"],
    D.trains.map(({ t, rep, arrival, status }) => [{ v: t.train_no, b: 1 }, t.type, t.terminus, t.sched_start,
      rep.map((v) => (v === null ? "-" : num(v, 0))).join(" / "),
      t.has_forecast ? `${t.predicted_final > 0 ? "+" : ""}${num(t.predicted_final)} +/-${num(t.band_final)}` : "-",
      arrival === null ? "-" : hm(arrival), { v: status, c: RSTAT[status], b: 1 }]),
    [15, 23, 26, 16, 27, 30, 21, CW - 158]);

  doc.addPage(); y = M;
  await section("Punctuality trend", "Share of services on time at their final stop, last 30 recorded days (May-Jul 2026, actual).", chartTrend(D));
  await section("Delay by service type", "Average delay at the final stop: today's forecast vs. the recorded average (minutes).", chartTypes(D));
  await section("Delay hotspots", "Sections where trains lose the most time: average minutes gained per run (recorded days).", chartHot(D));
  await section("Forecast confidence by distance", "Measured forecast error grows the further ahead the model looks.", chartBand(D));
  h2("Service reliability", D.relNote);
  table(["Service", "Type", "Runs", "On time", "Critical", "Avg final", "90% within", "Worst"],
    D.rel.map((r) => [{ v: r.no, b: 1 }, r.type, r.n, { v: r.ot + "%", c: r.ot >= 70 ? RC.ok : r.ot >= 40 ? RC.warn : RC.crit, b: 1 },
      r.crit + "%", `${num(r.avg)} min`, `${num(r.p90)} min`, `${num(r.worst)} min`]), [28, 28, 16, 20, 20, 24, 24, CW - 160]);

  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i); doc.setFont("helvetica", "normal"); doc.setFontSize(7.5); color(RC.muted);
    text(ascii(ruleText()), M, PH - 8);
    text(`Page ${i} of ${pages}`, PW - M, PH - 8, { align: "right" });
  }
  doc.save(`slrgat_insights_${stamp()}.pdf`);
}

function bindReports() {
  const run = async (b, fn, label) => {
    const m = $("i-msg"); m.className = "msg"; b.disabled = true; b.textContent = "Preparing…";
    try { await fn(); } catch (e) { m.className = "msg err"; m.textContent = e.message; }
    b.disabled = false; b.textContent = label;
  };
  $("i-csv").onclick = () => run($("i-csv"), reportCSV, "Download CSV");
  $("i-pdf").onclick = () => run($("i-pdf"), reportPDF, "Download PDF");
}
bindReports();
