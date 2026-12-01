"""FastAPI service for the SLR-GAT delay forecaster.

    uvicorn main:app --reload --port 8000     (from backend/)

Endpoints
    GET  /api/info                      deployed model metadata
    GET  /api/dates                     dates present in the bundle
    GET  /api/services?date=YYYY-MM-DD  services running that day
    POST /api/forecast                  {train_id, date, seeds[]}  -> Manual
    POST /api/replay                    {train_id, date}           -> Replay
    POST /api/auth/login                {username, password, remember}
    POST /api/auth/logout
    GET  /api/auth/me

Every /api route except /api/auth/login requires a signed-in session; the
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

ROOT = Path(__file__).resolve().parent.parent
BUNDLE = Path(os.environ.get("SLRGAT_BUNDLE", ROOT / "bundle"))
FRONTEND = ROOT / "frontend"

app = FastAPI(title="SLR-GAT Delay Forecaster", version="1.0")
auth.ensure_default_user()

PUBLIC_API = {"/api/auth/login", "/api/auth/logout"}


@app.middleware("http")
async def require_login(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/") and path not in PUBLIC_API:
        user = auth.read_token(request.cookies.get(auth.COOKIE))
        if user is None:
            return JSONResponse({"detail": "not signed in"}, status_code=401)
        request.state.user = user
    response = await call_next(request)
    if path.startswith("/static/") and path.endswith((".js", ".html", ".css")):
        response.headers["Cache-Control"] = "no-cache"   # always revalidate
    return response

try:
    engine = Engine(BUNDLE)
    LOAD_ERROR = None
except Exception as exc:                      # surfaced at /api/info
    engine, LOAD_ERROR = None, str(exc)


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
    username: str = Field(..., min_length=1, max_length=64)
    password: str = Field(..., min_length=1, max_length=256)
    remember: bool = False


@app.post("/api/auth/login")
def login(body: LoginIn, request: Request, response: Response):
    ip = request.client.host if request.client else "?"
    wait = auth.locked_out(body.username, ip)
    if wait:
        raise HTTPException(429, f"Too many failed attempts. Try again in "
                                 f"{max(1, wait // 60)} min.")
    if not auth.authenticate(body.username, body.password, ip):
        raise HTTPException(401, "Incorrect username or password.")
    ttl = auth.REMEMBER_TTL if body.remember else auth.SESSION_TTL
    response.set_cookie(
        auth.COOKIE, auth.make_token(body.username, ttl),
        max_age=ttl if body.remember else None,   # session cookie otherwise
        httponly=True, samesite="lax", path="/",
        secure=request.url.scheme == "https")
    return {"user": body.username.strip().lower()}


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
    new: str = Field(..., min_length=8, max_length=256)


@app.post("/api/auth/password")
def change_password(body: PasswordIn, request: Request):
    user = request.state.user
    ip = request.client.host if request.client else "?"
    if not auth.authenticate(user, body.current, ip):
        raise HTTPException(403, "Current password is incorrect.")
    auth.set_password(user, body.new)
    return {"ok": True}


@app.get("/api/auth/me")
def me(request: Request):
    return {"user": request.state.user}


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


@app.get("/api/route")
def route():
    return _engine().route()


@app.get("/api/history")
def history():
    return _engine().history()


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
