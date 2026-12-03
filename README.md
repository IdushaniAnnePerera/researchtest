# SLR-GAT — Delay Forecaster

Operational front end for *Graph Neural Networks for Delay Propagation in a
Low-Density Railway Corridor* (Sri Lanka Main Line UP, Colombo Fort →
Rambukkana).

FastAPI backend serving the trained GAT model, single-page frontend with no
build step and no CDN dependency — it runs offline, which matters for a viva
on unreliable wifi.

---

## Two modes

**Manual** — the operator picks a service, types the first three observed
delays, and gets a forecast for the rest of the route with an uncertainty band.
This is the seed-then-forecast framing the whole thesis is built on.

**Replay** — pick a past date and service, seed the three real observed delays,
forecast the rest, and compare against what actually happened. Reports MAE and
skill against persistence (carry the last observed delay forward).

*Intervention was deliberately not built.* The injection experiment measured
zero lateral propagation — 0 of 4 other services moved by more than 0.01 min
when 25 minutes was injected into train 1168, and only 7 of 90 other-train
stops were connected by a headway edge at all. There is no cross-service
cascade to display on this corridor.

> **Re-measured with this app (Dec 2026) — does not reproduce.** Injecting +25
> min into 1168's seeds on each of its 73 recorded days moves the other
> services' forecasts by 0.56 min on average and up to 3.2 min, with the
> deployed bundle. Most of that is not headway propagation: the model's
> `torch_geometric.nn.LayerNorm` runs in its default `mode="graph"`, which
> normalises every node of a day together, so any change to one train shifts
> all of them. See *Adding a train* below.

---

## Running it

```bash
pip install -r requirements.txt

# put the real model in place
#   copy MyDrive/SLRGAT_LDC_v1/09_deploy/*  ->  bundle/
#   then delete bundle/SYNTHETIC.txt

cd backend
uvicorn main:app --reload --port 8000
```

Open <http://127.0.0.1:8000>.

The bundle path can be overridden with `SLRGAT_BUNDLE=/path/to/09_deploy`.

### Signing in

The first page is a login screen (`/login`); people sign in with their
**email address**. The dashboard and every `/api` route require a session. On
first start an administrator is created: **`admin@slr.lk` / `railway123`**
— or set `SLRGAT_ADMIN_EMAIL` and `SLRGAT_ADMIN_PASSWORD` before the first
run. An older `users.json` keyed by username is migrated on start (`admin`
becomes `admin@slr.lk`).

New people click **Request access** on the sign-in page (full name, email,
password with at least 8 characters, upper and lower case, a number and a
symbol). The request waits in `backend/requests.json` until an administrator
approves or rejects it under **Settings → Accounts**, where administrators can
also set a new password for someone who forgot theirs. From `backend/`:

```bash
python auth.py add <email> [admin]   # prompts for a password
python auth.py passwd <email>
python auth.py remove <email>
python auth.py list                  # accounts and pending requests
```

Passwords are stored as salted PBKDF2-SHA256 hashes in `backend/users.json`;
sessions are HMAC-signed HttpOnly cookies (8 h, or 30 days with "Keep me
signed in") keyed by `SLRGAT_SECRET` or an auto-generated `backend/.secret`.
Five failed attempts lock that email for five minutes. These files are
git-ignored.

### Live operation

The dashboard runs on **today's** timetable, not on the recorded days. The
operator reports each train's actual delay (minutes late at departure) at its
first 3 stops; once the third is in, the model forecasts every remaining stop.
Trains without 3 reports show "Awaiting delays" and are left out of the
on-time / delayed / critical counts, but stay in the graph (assumed on time),
because trains interact through headway edges.

The model never reads the wall clock — only scheduled times — so a forecast
made at 9 a.m. for a 16:35 train is the same as one made at 16:00. Only the
"running now" view follows the clock. For a morning demonstration use
**Settings → Clock & demo mode**: start the clock at, say, 15:30 and run it at
×1 to ×60.

State lives in `backend/state/` (git-ignored, no database):
`timetable.json` (every service's stops, times and weekly run days — seeded from
each service's usual pattern in the recorded data; a weekday is a run day when
the service ran on at least half of that weekday's recorded dates) and `days/YYYY-MM-DD.json`
(that day's reported delays, trains switched on/off, one-day stop changes).
Switching a train to "not running" also clears that day's reported delays.

Planned timetables are turned into model inputs by `Engine._frame` and
`Engine._edges`. Both reproduce the bundle exactly: on all 91 recorded days
every feature matches `panel.parquet` and every edge matches `edges.parquet`
(headway rule: at each station, trains adjacent in departure order and at most
15 min apart are linked leader → follower; non-stopping passes are
interpolated). New trains must be UP services, use the 38 stations, depart
14:50–20:05, and have at least 4 stops.

### Dashboard pages

- **Summary** — trains running today, on time / delayed / critical, average
  predicted delay at the final stop, trains awaiting reports, and each train's
  reported delay, predicted delay at its final stop (± measured error) and
  expected time there.
- **Trains** — a card per train running today with its own photo. Trains on the
  line or departing within the hour start red (selected); click to toggle.
  *Add a new train* (number, type, departure time, stopping stations; times are
  drafted from typical running times). Selected trains get the delay-report
  form, forecast chart and stop table. *Timetable & running days*: weekly run
  days, run / not running today, and *Edit stops & times* (skip stations,
  retime, for today only or permanently; *Restore* returns one train, and
  *Restore recorded schedule* every recorded train, to the recorded timetable
  and run days; hovering a day shows how often the train ran on it).
- **Map** — the real track (OpenStreetMap, built into `frontend/data/line.json`;
  Leaflet in `frontend/vendor/`) with each train's expected position. Map tiles
  load from tile.openstreetmap.org, so they need an internet connection.
- **Insights** — today's forecast punctuality vs. the recorded average,
  delay-minutes, most delayed train, and from the recorded days (May–Jul 2026):
  punctuality trend, delay hotspots, delay by type, forecast error by distance,
  per-service reliability. *Download CSV* / *Download PDF* save today's report
  (summary, every train's forecast, the charts, reliability); the PDF is made
  in the browser with jsPDF (`frontend/vendor/`, loaded on first use).
- **Settings** — clock & demo mode, clear today's reports, on-time / critical
  thresholds (default: on time ≤ 5 min, critical ≥ 15 min, applied to the
  predicted delay at the final stop), start page, password, model, photo credits.

The model predicts **departure** delay at each stop; the "delay at final stop"
is the predicted departure delay there, and the expected time is the scheduled
departure at the final stop plus that delay.

Photos: Wikimedia Commons, credited in Settings (`frontend/img/trains/credits.json`).

### Running from Colab

```python
!pip -q install fastapi "uvicorn[standard]" pyngrok
!cd /content/slrgat-app/backend && nohup uvicorn main:app --port 8000 &
from pyngrok import ngrok; print(ngrok.connect(8000))
```

---

## The bundle

Produced by **NB08 Cell 4**. The app refuses to start without all six files
and says which are missing.

| file | contents |
|---|---|
| `config.json` | architecture, TCFG, FEATURES, SEED_LEN, normalisation stats |
| `scaler.json` | per-fold standardisation (mu / sd per column) |
| `model.pt` | weights — loaded with **strict** state-dict matching |
| `band.csv` | measured per-step MAE from the horizon study |
| `panel.parquet` | timetables and node features |
| `edges.parquet` | running (etype 0) and headway (etype 1) edges |

A bundle carrying `"synthetic": true` renders a warning banner in the UI. The
one shipped here is synthetic — random weights, meaningless numbers — so the
app can be run before the real model is in place.

---

## API

| endpoint | purpose |
|---|---|
| `GET /api/info` | deployed model metadata, or the load error |
| `GET /api/dates` | dates present in the bundle |
| `GET /api/services?date=YYYY-MM-DD` | services running that day |
| `POST /api/forecast` | `{train_id, date, seeds[], others_on_time}` → Manual |
| `POST /api/replay` | `{train_id, date}` → forecast, actual, MAE, skill |
| `GET /api/day?date=YYYY-MM-DD` | every service that day, forecast in one rollout |
| `GET /api/route` | stations in line order with typical running time |
| `GET /api/history` | per-run actual outcomes, delay hotspots, error band |
| `POST /api/auth/password` | `{current, new}` → change own password |
| `GET /api/live?date=YYYY-MM-DD` | today's plan: who runs, stops, reported delays, forecasts |
| `POST /api/live/delays` | `{date, train_id, delays[3]}` — report first-3-stop delays |
| `POST /api/live/run` | `{date, train_id, run}` — runs / not running that day |
| `POST /api/live/clear` | `{date}` — clear the day's reports |
| `GET /api/timetable` | every service's timetable |
| `POST /api/timetable` | add a train `{date, train_no, type, days, today_only, stops}` |
| `PUT /api/timetable/{id}` | `{date, scope: day\|permanent, days?, type?, stops?}` |
| `POST /api/timetable/{id}/reset` | back to the recorded timetable |
| `POST /api/timetable/reset-all` | every recorded train back to its recorded timetable and run days |
| `DELETE /api/timetable/{id}?date=` | remove an added train |
| `POST /api/timetable/draft` | suggested times for `{type, dep, seqs}` |

```bash
curl -X POST localhost:8000/api/forecast -H 'Content-Type: application/json' \
  -d '{"train_id":"1168","date":"2026-07-26","seeds":[5,9,14]}'
```

---

## Decisions taken from the measurements, not from taste

Each of these would misrepresent the research if changed.

**No trust cutoff.** The forecast runs to Rambukkana. Across all seven folds
the model beats persistence at every horizon on average (skill 0.133 at 1–5
stops rising to 0.450 at 26–30), so truncating it would discard a measured
advantage. The widening band carries the honesty instead.

**The band is measured, not invented.** Per-step mean absolute error from 2,967
historical forecasts, smoothed for display and made non-decreasing. It is a
*mean* absolute error, not a 95% interval — roughly half of actual values fall
outside it, and the UI footer says so.

**Manual mode assumes other services are on time.** The operator knows their
own train's delays, not every other service's; seeding others from history
would use information unavailable at forecast time. Because lateral propagation
measured zero, this costs nothing. `others_on_time: false` exists to
demonstrate exactly that.

**The rollout is identical to training and evaluation.** Same causal
seed-then-forecast procedure, same headway rewiring, same delta
parameterisation. That is what makes the app's numbers comparable to the
thesis tables.

---

## Prediction history (landing page)

**Replay** — a recorded day and evening; for the chosen train: the 3 seeds,
the model forecast with its band, the actual delay and the persistence
baseline on one chart, with MAE and skill. **Time–distance diagram** — every
Tier A train (1169, 1035, 1164, 1168, 1037) as a line, distance from Colombo
Fort against time: scheduled thin grey, forecast solid, actual dashed, the
model's headway edges dotted. Lines are coloured by service type, not per
train: five hues cannot pass the colour-blind checks when lines cross, so
identity comes from the train-number labels.

### Adding a train — measured

`backend/measure_added_train.py` → `frontend/data/added-train.json`. On all 91
recorded days each train in turn was removed and added back (604 cases) through
the dashboard's own path (`Engine.plan`: timetable → headway edges → rollout),
every other train seeded with its real delays. Max move per other train:

| added train | avg | linked by headway: avg / max | not linked: avg / max | moved > 1 min |
|---|---|---|---|---|
| no delays reported (on time) | 0.25 | 0.50 / 3.5 | 0.15 / 1.5 | 4% |
| real delays reported | 0.27 | 0.52 / 4.4 | 0.16 / 4.1 | 5% |
| 20 min late (stress) | 0.75 | 0.96 / 6.3 | 0.67 / 2.9 | 23% |

A third run keeps the added train in the graph with no headway links, which
splits the move: presence alone (graph-wide LayerNorm) 0.19 min average,
rising to 0.63 when the added train is late; the headway links add 0.47 min
for linked trains and 0.08 for the rest (two-hop). The largest moves are
1037 (express, overtakes) acting on 1168.

---

## A limitation the UI surfaces honestly

The model's per-stop increment is **near independent of the train's current
delay**: a punctual service and one 14 minutes late are both forecast to gain
about 0.55 min per stop. It encodes a *delay will accumulate* prior — correct
on average, because 71.3% of services depart late and delay grows along the
route, and wrong on quiet runs.

Measured across 23 Tier A runs:

| run's actual mean delay | runs | model MAE | persistence MAE | model wins |
|---|---|---|---|---|
| < 2 min (punctual) | 5 | 2.477 | **0.850** | 1/5 |
| 2–5 min | 2 | 1.949 | **1.000** | 0/2 |
| 5–10 min | 8 | **3.225** | 4.669 | 6/8 |
| > 10 min (delayed) | 8 | **7.069** | 8.632 | 6/8 |

When Replay shows negative skill the UI explains why rather than hiding it.
This cannot be turned into an operating rule: the seed does not predict which
regime a run belongs to — two runs of service 1169 with identical zero seeds
gave skill −39.3 and +0.47.

---

## Layout

```
backend/
  model_def.py   GNN + Head, ported verbatim from NB06 Cell 3
  engine.py      bundle loading, graph build, causal rollout
  main.py        FastAPI
  measure_added_train.py   the "adding a train" measurement
  auth.py        users, password hashing, signed session cookies
  ops.py         live state: timetable, day plans, reported delays
  state/         created at run time (git-ignored)
frontend/
  login.html     sign-in page (first page)
  img/           login photo, type photos, trains/ (one per train + credits.json)
  index.html     dashboard shell (sidebar + 5 pages)
  app.js         dashboard logic, inline SVG charts, no dependencies
bundle/          ← replace with 09_deploy/
```

`model_def.py` must not be tidied — any change to layer names or ordering
breaks strict weight loading.
