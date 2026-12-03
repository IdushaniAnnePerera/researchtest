"""FastAPI service for the SLR-GAT delay forecaster.

    uvicorn main:app --reload --port 8000     (from backend/)

Endpoints
    GET  /api/info                      deployed model metadata
    GET  /api/dates                     dates present in the bundle
    GET  /api/services?date=YYYY-MM-DD  services running that day
    POST /api/forecast                  {train_id, date, seeds[]}  -> Manual
    POST /api/replay                    {train_id, date}           -> Replay
    GET  /api/live?date=YYYY-MM-DD      the day's plan, reported delays, forecasts
    POST /api/live/delays               {date, train_id, delays[3]}
    POST /api/live/run                  {date, train_id, run}  runs / not today
    POST /api/live/clear                {date}  wipe the day's reported delays
    GET  /api/timetable                 every service's timetable
    POST /api/timetable                 add a train
    PUT  /api/timetable/{id}            change stops/times (scope day|permanent)
    POST /api/timetable/{id}/reset      back to the recorded timetable
    POST /api/timetable/reset-all       every recorded train back to its recorded timetable
    DELETE /api/timetable/{id}          remove an added train
    POST /api/timetable/draft           suggested times for a stop pattern
    GET  /api/history/days              recorded dates with Tier A counts (Prediction history)
    GET  /api/history/operated          forecast outcomes of days run on this dashboard
    POST /api/auth/login                {email, password, remember}
    POST /api/auth/request              {name, email, password}  ask for an account
    POST /api/auth/logout
    GET  /api/auth/me
    GET  /api/admin/accounts            users + pending requests (administrators)
    POST /api/admin/requests/{email}    {approve, role}
    POST /api/admin/users/{email}/password  {new}
    DELETE /api/admin/users/{email}

Every /api route except login and access requests requires a signed-in session; the
dashboard at / redirects to /login when there is none.
"""
from __future__ import annotations

import os
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import auth
from engine import Engine
from ops import Ops, OpsError

ROOT = Path(__file__).resolve().parent.parent
BUNDLE = Path(os.environ.get("SLRGAT_BUNDLE", ROOT / "bundle"))
FRONTEND = ROOT / "frontend"

app = FastAPI(title="SLR-GAT Delay Forecaster", version="1.0")
auth.ensure_default_user()

PUBLIC_API = {"/api/auth/login", "/api/auth/logout", "/api/auth/request"}


@app.middleware("http")
async def require_login(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/") and path not in PUBLIC_API:
        user = auth.read_token(request.cookies.get(auth.COOKIE))
        if user is None:
            return JSONResponse({"detail": "not signed in"}, status_code=401)
        request.state.user = user
        if path.startswith("/api/admin/") and not auth.is_admin(user):
            return JSONResponse({"detail": "administrators only"}, status_code=403)
    response = await call_next(request)
    if path.startswith("/static/") and path.endswith((".js", ".html", ".css")):
        response.headers["Cache-Control"] = "no-cache"   # always revalidate
    return response

STATE = Path(os.environ.get("SLRGAT_STATE", Path(__file__).resolve().parent / "state"))

try:
    engine = Engine(BUNDLE)
    ops = Ops(engine, STATE)
    LOAD_ERROR = None
except Exception as exc:                      # surfaced at /api/info
    engine, ops, LOAD_ERROR = None, None, str(exc)


def _engine():
    if engine is None:
        raise HTTPException(503, f"model bundle not loaded: {LOAD_ERROR}")
    return engine


class ForecastIn(BaseModel):
    train_id: str
    date: str
    seeds: list[float] = Field(..., min_length=1, max_length=8)
    others_on_time: bool = True


class ReplayIn(BaseModel):
    train_id: str
    date: str


class LoginIn(BaseModel):
    email: str = Field(..., min_length=1, max_length=120)
    password: str = Field(..., min_length=1, max_length=256)
    remember: bool = False


def _ip(request: Request) -> str:
    return request.client.host if request.client else "?"


@app.post("/api/auth/login")
def login(body: LoginIn, request: Request, response: Response):
    ip, email = _ip(request), auth.norm_email(body.email)
    wait = auth.locked_out(email, ip)
    if wait:
        raise HTTPException(429, f"Too many failed attempts. Try again in "
                                 f"{max(1, wait // 60)} min.")
    if not auth.authenticate(email, body.password, ip):
        if auth.pending(email, body.password):
            raise HTTPException(403, "Your access request is waiting for an administrator's approval.")
        raise HTTPException(401, "Incorrect email address or password.")
    ttl = auth.REMEMBER_TTL if body.remember else auth.SESSION_TTL
    response.set_cookie(
        auth.COOKIE, auth.make_token(email, ttl),
        max_age=ttl if body.remember else None,   # session cookie otherwise
        httponly=True, samesite="lax", path="/",
        secure=request.url.scheme == "https")
    return {"user": email}


class AccessIn(BaseModel):
    name: str = Field(..., max_length=120)
    email: str = Field(..., max_length=120)
    password: str = Field(..., max_length=256)


@app.post("/api/auth/request")
def request_access(body: AccessIn, request: Request):
    ip = _ip(request)
    if auth.locked_out("access-request", ip):
        raise HTTPException(429, "Too many requests from this computer. Try again later.")
    auth._record_fail("access-request", ip)       # counts every request, not only failures
    try:
        auth.request_access(body.name, body.email, body.password)
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    return {"ok": True}


@app.post("/api/auth/logout")
def logout(request: Request, response: Response):
    auth.revoke(request.cookies.get(auth.COOKIE))
    response.delete_cookie(auth.COOKIE, path="/", httponly=True, samesite="lax")
    return {"ok": True}


@app.post("/logout")
def logout_form(request: Request):
    """Plain form POST from the dashboard's Sign out button — works without JS."""
    auth.revoke(request.cookies.get(auth.COOKIE))
    resp = RedirectResponse("/login", status_code=303)
    resp.delete_cookie(auth.COOKIE, path="/", httponly=True, samesite="lax")
    resp.headers["Cache-Control"] = "no-store"
    return resp


class PasswordIn(BaseModel):
    current: str = Field(..., min_length=1, max_length=256)
    new: str = Field(..., min_length=1, max_length=256)


def _check_new_password(pw: str) -> None:
    need = auth.password_problems(pw)
    if need:
        raise HTTPException(422, "New password needs " + ", ".join(need) + ".")


@app.post("/api/auth/password")
def change_password(body: PasswordIn, request: Request):
    user = request.state.user
    if not auth.authenticate(user, body.current, _ip(request)):
        raise HTTPException(403, "Current password is incorrect.")
    _check_new_password(body.new)
    auth.set_password(user, body.new)
    return {"ok": True}


@app.get("/api/auth/me")
def me(request: Request):
    u = auth.user_info(request.state.user)
    return {"user": u["email"], "name": u["name"], "role": u["role"]}


# ---------------------------------------------------------------- admin
@app.get("/api/admin/accounts")
def admin_accounts():
    return {"users": auth.list_users(), "requests": auth.list_requests()}


class DecideIn(BaseModel):
    approve: bool
    role: str = Field("user", pattern="^(user|admin)$")


@app.post("/api/admin/requests/{email}")
def admin_decide(email: str, body: DecideIn):
    try:
        auth.decide(email, body.approve, body.role)
    except ValueError as exc:
        raise HTTPException(404, str(exc))
    return admin_accounts()


class SetPasswordIn(BaseModel):
    new: str = Field(..., max_length=256)


@app.post("/api/admin/users/{email}/password")
def admin_set_password(email: str, body: SetPasswordIn):
    if auth.user_info(email) is None:
        raise HTTPException(404, "No such account.")
    _check_new_password(body.new)
    auth.set_password(email, body.new)
    return {"ok": True}


@app.delete("/api/admin/users/{email}")
def admin_remove(email: str, request: Request):
    if auth.norm_email(email) == request.state.user:
        raise HTTPException(422, "You cannot remove your own account.")
    try:
        auth.remove_user(email)
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    return admin_accounts()


@app.get("/api/info")
def info():
    if engine is None:
        return {"loaded": False, "error": LOAD_ERROR, "bundle_path": str(BUNDLE)}
    return {"loaded": True, **engine.info()}


@app.get("/api/dates")
def dates():
    return _engine().dates()


@app.get("/api/services")
def services(date: str = Query(..., description="YYYY-MM-DD")):
    out = _engine().services(date)
    if not out:
        raise HTTPException(404, f"no services found for {date}")
    return out


@app.get("/api/day")
def day(date: str = Query(..., description="YYYY-MM-DD")):
    try:
        return _engine().day(date)
    except ValueError as exc:
        raise HTTPException(404, str(exc))


@app.get("/api/history/days")
def history_days():
    return _engine().day_index()


@app.get("/api/route")
def route():
    return _engine().route()


@app.get("/api/history")
def history():
    return _engine().history()


@app.get("/api/history/operated")
def history_operated(until: str = Query(..., description="YYYY-MM-DD, the dashboard's date")):
    """Days run on this dashboard after the recorded data, up to `until`:
    each forecast train's predicted delay at its final stop."""
    return _ops().operated(until)


# ------------------------------------------------------------ live operations
def _ops():
    _engine()
    return ops


@app.exception_handler(OpsError)
def _ops_error(request: Request, exc: OpsError):
    return JSONResponse({"detail": str(exc)}, status_code=422)


class DelaysIn(BaseModel):
    date: str
    train_id: str
    delays: list[float | None] = Field(..., max_length=3)


class RunIn(BaseModel):
    date: str
    train_id: str
    run: bool


class DateIn(BaseModel):
    date: str


class StopIn(BaseModel):
    seq: int
    arr: str
    dep: str


class TrainIn(BaseModel):
    date: str
    train_no: str = Field(..., max_length=10)
    type: str
    days: list[int] = []
    today_only: bool = False
    stops: list[StopIn]


class TrainEditIn(BaseModel):
    date: str
    scope: str = Field("permanent", pattern="^(day|permanent)$")
    type: str | None = None
    days: list[int] | None = None
    stops: list[StopIn] | None = None


class DraftIn(BaseModel):
    type: str
    dep: str
    seqs: list[int] = Field(..., max_length=38)


@app.get("/api/live")
def live(date: str = Query(..., description="YYYY-MM-DD")):
    return _ops().live(date)


@app.post("/api/live/delays")
def live_delays(body: DelaysIn):
    _ops().set_delays(body.train_id, body.date, body.delays)
    return ops.live(body.date)


@app.post("/api/live/run")
def live_run(body: RunIn):
    _ops().set_run(body.train_id, body.date, body.run)
    return ops.live(body.date)


@app.post("/api/live/clear")
def live_clear(body: DateIn):
    _ops().clear_delays(body.date)
    return ops.live(body.date)


@app.get("/api/timetable")
def timetable():
    return _ops().timetable()


@app.post("/api/timetable/draft")
def timetable_draft(body: DraftIn):
    return _ops().draft(body.type, body.dep, body.seqs)


@app.post("/api/timetable")
def timetable_add(body: TrainIn):
    o = _ops()
    o.add_train(dict(body.model_dump(), stops=[s.model_dump() for s in body.stops]), body.date)
    return o.live(body.date)


@app.put("/api/timetable/{tid}")
def timetable_edit(tid: str, body: TrainEditIn):
    o = _ops()
    data = body.model_dump(exclude_none=True)
    if body.stops is not None:
        data["stops"] = [s.model_dump() for s in body.stops]
    o.update_train(tid, data, body.date)
    return o.live(body.date)


@app.post("/api/timetable/reset-all")
def timetable_reset_all(body: DateIn):
    _ops().reset_all(body.date)
    return ops.live(body.date)


@app.post("/api/timetable/{tid}/reset")
def timetable_reset(tid: str, body: DateIn):
    _ops().reset_train(tid, body.date)
    return ops.live(body.date)


@app.delete("/api/timetable/{tid}")
def timetable_delete(tid: str, date: str = Query(...)):
    _ops().delete_train(tid)
    return ops.live(date)


@app.post("/api/forecast")
def forecast(body: ForecastIn):
    e = _engine()
    if len(body.seeds) < e.SEED_LEN:
        raise HTTPException(
            422, f"this model needs {e.SEED_LEN} observed delays, "
                 f"got {len(body.seeds)}")
    try:
        return e.forecast(body.train_id, body.date, seeds=body.seeds,
                          others_on_time=body.others_on_time)
    except ValueError as exc:
        raise HTTPException(404, str(exc))


@app.post("/api/replay")
def replay(body: ReplayIn):
    try:
        return _engine().replay(body.train_id, body.date)
    except ValueError as exc:
        raise HTTPException(404, str(exc))


if FRONTEND.exists():
    app.mount("/static", StaticFiles(directory=FRONTEND), name="static")

    def _signed_in(request: Request) -> bool:
        return auth.read_token(request.cookies.get(auth.COOKIE)) is not None

    @app.get("/")
    def index(request: Request):
        if not _signed_in(request):
            return RedirectResponse("/login", status_code=303)
        return FileResponse(FRONTEND / "index.html",
                            headers={"Cache-Control": "no-store"})

    @app.get("/login")
    def login_page(request: Request):
        if _signed_in(request):
            return RedirectResponse("/", status_code=303)
        return FileResponse(FRONTEND / "login.html",
                            headers={"Cache-Control": "no-store"})
