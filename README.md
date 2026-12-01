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

The first page is a login screen (`/login`); the dashboard and every `/api`
route require a session. On first start an account is created:
**`admin` / `railway123`** — or set `SLRGAT_ADMIN_USER` and
`SLRGAT_ADMIN_PASSWORD` before the first run. Manage accounts from `backend/`:

```bash
python auth.py add <username>      # prompts for password (min 8 chars)
python auth.py passwd <username>
python auth.py remove <username>
python auth.py list
```

Passwords are stored as salted PBKDF2-SHA256 hashes in `backend/users.json`;
sessions are HMAC-signed HttpOnly cookies (8 h, or 30 days with "Keep me
signed in") keyed by `SLRGAT_SECRET` or an auto-generated `backend/.secret`.
Five failed attempts lock that username for five minutes. Both files are
git-ignored.

### Dashboard pages

After sign-in the dashboard has a collapsible sidebar with five pages:

- **Summary** — total trains, on time / delayed / critical, average predicted
  delay, trains running now, and every train's predicted arrival delay (± the
  measured error) at its terminus.
- **Trains** — one big card per service for the chosen day (photo, number,
  slow / semi-express / express, scheduled start and end station and time).
  Trains running or departing within the hour at the current time start
  selected (red); click to select / deselect. Selected trains get a full
  forecast chart, the actual delays, and a *What-if* re-forecast.
- **Map** — schematic line from Colombo Fort to Rambukkana with each train's
  expected position at the current time.
- **Insights** — forecast punctuality vs. the 30-day average, delay-minutes,
  punctuality trend, delay hotspots between adjacent stations, delay by
  service type, forecast error by distance, per-service reliability.
- **Settings** — on-time / critical thresholds, start page, change password,
  model details, photo credits.

The clock follows real time (LIVE); type a time to pin it, or open
`/?t=17:05` for a demo. All services in the data run 14:50–19:30.
Per-day forecasts come from one rollout (`GET /api/day?date=`), seeding every
train with its own first three observed stops.

Login photo: [M7 class](https://commons.wikimedia.org/wiki/File:M7_class.jpg)
by Hafiz Issadeen, CC BY 2.0 (credited on the page).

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
  auth.py        users, password hashing, signed session cookies
frontend/
  login.html     sign-in page (first page)
  img/           login photo + one photo per train type
  index.html     dashboard shell (sidebar + 5 pages)
  app.js         dashboard logic, inline SVG charts, no dependencies
bundle/          ← replace with 09_deploy/
```

`model_def.py` must not be tidied — any change to layer names or ordering
breaks strict weight loading.
