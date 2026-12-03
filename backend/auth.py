"""Session login for the SLR-GAT front end — standard library only.

Accounts are keyed by email address and live in ``backend/users.json``
(name, role and a salted PBKDF2-SHA256 hash). On first start, if that file does
not exist, one administrator is created from ``SLRGAT_ADMIN_EMAIL`` /
``SLRGAT_ADMIN_PASSWORD`` (default ``admin@slr.lk`` / ``railway123`` —
change it). An older file keyed by username is migrated on start.

New people ask for an account on the sign-in page ("Request access"); the
request waits in ``backend/requests.json`` until an administrator approves it
in Settings.

Sessions are an HMAC-signed cookie (``username|expiry``). The signing key comes
from ``SLRGAT_SECRET`` or is generated once into ``backend/.secret``.

Manage accounts from the command line (run from backend/):

    python auth.py add <email> [admin]   # prompts for a password
    python auth.py passwd <email>
    python auth.py remove <email>
    python auth.py list
"""
from __future__ import annotations

import base64
import getpass
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
USERS_FILE = Path(os.environ.get("SLRGAT_USERS", HERE / "users.json"))
SECRET_FILE = HERE / ".secret"
REVOKED_FILE = HERE / "revoked.json"     # signed-out sessions, until they expire
REQUESTS_FILE = HERE / "requests.json"   # access requests awaiting approval
DEFAULT_ADMIN = "admin@slr.lk"
EMAIL_RE = re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+")

COOKIE = "slrgat_session"
SESSION_TTL = 8 * 3600              # normal sign-in: one working shift
REMEMBER_TTL = 30 * 24 * 3600       # "keep me signed in"
PBKDF2_ITER = 240_000

MAX_FAILS = 5                        # per username+IP within the window
FAIL_WINDOW = 5 * 60

_lock = threading.Lock()
_fails: dict[str, list[float]] = {}


# ----------------------------------------------------------------- secrets
def _secret() -> bytes:
    env = os.environ.get("SLRGAT_SECRET")
    if env:
        return env.encode()
    if not SECRET_FILE.exists():
        SECRET_FILE.write_text(secrets.token_hex(32))
    return SECRET_FILE.read_text().strip().encode()


SECRET = _secret()


# ------------------------------------------------------------------- users
def _hash(password: str, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PBKDF2_ITER)
    return f"pbkdf2_sha256${PBKDF2_ITER}${salt.hex()}${dk.hex()}"


def _verify(password: str, stored: str) -> bool:
    try:
        _, it, salt, digest = stored.split("$")
        dk = hashlib.pbkdf2_hmac("sha256", password.encode(),
                                 bytes.fromhex(salt), int(it))
        return hmac.compare_digest(dk.hex(), digest)
    except (ValueError, TypeError):
        return False


def norm_email(email: str) -> str:
    return str(email or "").strip().lower()


def password_problems(pw: str) -> list[str]:
    """What a new password still needs (empty = acceptable)."""
    need = []
    if len(pw) < 8:
        need.append("at least 8 characters")
    if not re.search(r"\d", pw):
        need.append("a number")
    if not (re.search(r"[a-z]", pw) and re.search(r"[A-Z]", pw)):
        need.append("upper and lower case letters")
    if not re.search(r"[^A-Za-z0-9]", pw):
        need.append("a symbol")
    return need


def _read(path: Path) -> dict:
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, ValueError):
        return {}


def _write(path: Path, data: dict) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    tmp.replace(path)


def _load() -> dict[str, dict]:
    return _read(USERS_FILE)


def _save(users: dict[str, dict]) -> None:
    _write(USERS_FILE, users)


def _migrate() -> None:
    """Old files were {username: hash}; accounts are now {email: {...}}."""
    with _lock:
        users, changed = _load(), False
        out = {}
        for key, v in users.items():
            if isinstance(v, str):
                changed = True
                email = key if "@" in key else (
                    os.environ.get("SLRGAT_ADMIN_EMAIL", DEFAULT_ADMIN) if key == "admin"
                    else f"{key}@slr.lk")
                out[norm_email(email)] = dict(name="Administrator" if key == "admin" else key.title(), hash=v,
                                              role="admin" if key == "admin" else "user",
                                              created=int(time.time()))
            elif key == "admin@slt.com.lk" and DEFAULT_ADMIN not in users:
                out[DEFAULT_ADMIN] = v          # the earlier default address
                changed = True
            else:
                out[key] = v
        if changed:
            _save(out)


def user_info(email: str) -> dict | None:
    u = _load().get(norm_email(email))
    return None if u is None else dict(email=norm_email(email), name=u.get("name", ""),
                                        role=u.get("role", "user"))


def is_admin(email: str) -> bool:
    u = user_info(email)
    return bool(u) and u["role"] == "admin"


def set_password(email: str, password: str) -> None:
    with _lock:
        users = _load()
        users[norm_email(email)]["hash"] = _hash(password)
        _save(users)


def ensure_default_user() -> None:
    if USERS_FILE.exists():
        _migrate()
        return
    email = norm_email(os.environ.get("SLRGAT_ADMIN_EMAIL", DEFAULT_ADMIN))
    pw = os.environ.get("SLRGAT_ADMIN_PASSWORD", "railway123")
    _save({email: dict(name="Administrator", hash=_hash(pw), role="admin",
                       created=int(time.time()))})
    if "SLRGAT_ADMIN_PASSWORD" not in os.environ:
        print(f"[auth] created default administrator '{email}' / '{pw}' — "
              f"change it in Settings or with: python auth.py passwd {email}",
              file=sys.stderr)


# ------------------------------------------------------- access requests
def request_access(name: str, email: str, password: str) -> None:
    """Queue a new account for an administrator. Raises ValueError with a
    message the person can act on."""
    name, email = " ".join(str(name).split()), norm_email(email)
    if not 2 <= len(name) <= 80:
        raise ValueError("Enter your full name.")
    if not EMAIL_RE.fullmatch(email) or len(email) > 120:
        raise ValueError("Enter a valid email address.")
    need = password_problems(password)
    if need:
        raise ValueError("Password needs " + ", ".join(need) + ".")
    with _lock:
        if email in _load():
            raise ValueError("An account with this email already exists. Sign in instead.")
        reqs = _read(REQUESTS_FILE)
        if email in reqs:
            raise ValueError("A request for this email is already waiting for approval.")
        if len(reqs) >= 200:
            raise ValueError("Too many pending requests. Ask an administrator.")
        reqs[email] = dict(name=name, hash=_hash(password), requested=int(time.time()))
        _write(REQUESTS_FILE, reqs)


def pending(email: str, password: str) -> bool:
    """True when this email+password belongs to a request still awaiting approval."""
    r = _read(REQUESTS_FILE).get(norm_email(email))
    return bool(r) and _verify(password, r["hash"])


def list_requests() -> list[dict]:
    return sorted(({"email": e, "name": r["name"], "requested": r["requested"]}
                   for e, r in _read(REQUESTS_FILE).items()), key=lambda r: r["requested"])


def list_users() -> list[dict]:
    return sorted(({"email": e, "name": u.get("name", ""), "role": u.get("role", "user"),
                    "created": u.get("created")} for e, u in _load().items()),
                  key=lambda u: (u["role"] != "admin", u["email"]))


def decide(email: str, approve: bool, role: str = "user") -> None:
    email = norm_email(email)
    with _lock:
        reqs = _read(REQUESTS_FILE)
        r = reqs.pop(email, None)
        if r is None:
            raise ValueError("That request no longer exists.")
        if approve:
            users = _load()
            users[email] = dict(name=r["name"], hash=r["hash"],
                                role="admin" if role == "admin" else "user",
                                created=int(time.time()))
            _save(users)
        _write(REQUESTS_FILE, reqs)


def remove_user(email: str) -> None:
    email = norm_email(email)
    with _lock:
        users = _load()
        if email not in users:
            raise ValueError("No such account.")
        if users[email].get("role") == "admin" and \
                sum(u.get("role") == "admin" for u in users.values()) == 1:
            raise ValueError("This is the only administrator; it cannot be removed.")
        del users[email]
        _save(users)


# --------------------------------------------------------------- throttling
def _throttle_key(username: str, ip: str) -> str:
    return f"{username.lower()}|{ip}"


def locked_out(username: str, ip: str) -> int:
    """Seconds until another attempt is allowed (0 = allowed)."""
    now = time.time()
    with _lock:
        hits = [t for t in _fails.get(_throttle_key(username, ip), [])
                if now - t < FAIL_WINDOW]
        _fails[_throttle_key(username, ip)] = hits
        if len(hits) >= MAX_FAILS:
            return int(FAIL_WINDOW - (now - hits[0])) + 1
    return 0


def _record_fail(username: str, ip: str) -> None:
    with _lock:
        _fails.setdefault(_throttle_key(username, ip), []).append(time.time())


def _clear_fails(username: str, ip: str) -> None:
    with _lock:
        _fails.pop(_throttle_key(username, ip), None)


def authenticate(username: str, password: str, ip: str) -> bool:
    users = _load()
    stored = (users.get(norm_email(username)) or {}).get("hash")
    # hash anyway on unknown users so response time doesn't reveal them
    ok = _verify(password, stored or _hash("x", b"0" * 16))
    ok = ok and stored is not None
    if ok:
        _clear_fails(username, ip)
    else:
        _record_fail(username, ip)
    return ok


# ----------------------------------------------------------------- sessions
def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def make_token(username: str, ttl: int) -> str:
    nonce = secrets.token_hex(8)
    payload = f"{username.strip().lower()}|{int(time.time()) + ttl}|{nonce}".encode()
    sig = hmac.new(SECRET, payload, hashlib.sha256).digest()
    return f"{_b64(payload)}.{_b64(sig)}"


def read_token(token: str | None) -> str | None:
    """Return the username for a valid, unexpired token whose user still exists."""
    if not token or "." not in token:
        return None
    try:
        p, s = token.split(".", 1)
        payload, sig = _unb64(p), _unb64(s)
    except (ValueError, TypeError):
        return None
    good = hmac.new(SECRET, payload, hashlib.sha256).digest()
    if not hmac.compare_digest(sig, good):
        return None
    try:
        user, exp, nonce = payload.decode().rsplit("|", 2)
        if int(exp) < time.time():
            return None
    except ValueError:
        return None
    if nonce in _load_revoked():
        return None
    return user if user in _load() else None


def _load_revoked() -> dict[str, int]:
    return _read(REVOKED_FILE)


def revoke(token: str | None) -> None:
    """Invalidate one session server-side so a copied cookie stops working too."""
    if not token or "." not in token:
        return
    try:
        _, exp, nonce = _unb64(token.split(".", 1)[0]).decode().rsplit("|", 2)
    except (ValueError, TypeError):
        return
    with _lock:
        now = time.time()
        rev = {n: e for n, e in _load_revoked().items() if e > now}  # prune
        rev[nonce] = int(exp)
        REVOKED_FILE.write_text(json.dumps(rev))


# ---------------------------------------------------------------------- CLI
def _cli(argv: list[str]) -> None:
    if not argv or argv[0] not in {"add", "passwd", "remove", "list"}:
        print(__doc__)
        sys.exit(1)
    ensure_default_user()
    cmd, users = argv[0], _load()
    if cmd == "list":
        print("\n".join(f"{u['email']}  ({u['role']})" for u in list_users()) or "(no users)")
        for r in list_requests():
            print(f"{r['email']}  (awaiting approval)")
        return
    if len(argv) < 2:
        sys.exit(f"usage: python auth.py {cmd} <email>")
    email = norm_email(argv[1])
    if cmd == "remove":
        try:
            remove_user(email)
        except ValueError as e:
            sys.exit(str(e))
        print(f"removed {email}")
        return
    if cmd == "add" and email in users:
        sys.exit(f"{email} already exists — use passwd")
    if cmd == "add" and not EMAIL_RE.fullmatch(email):
        sys.exit("give an email address")
    if cmd == "passwd" and email not in users:
        sys.exit(f"no such user {email}")
    pw = getpass.getpass("password: ")
    need = password_problems(pw)
    if need:
        sys.exit("password needs " + ", ".join(need))
    if pw != getpass.getpass("again:    "):
        sys.exit("passwords do not match")
    if cmd == "add":
        users[email] = dict(name=email.split("@")[0].title(), hash=_hash(pw),
                            role="admin" if argv[2:3] == ["admin"] else "user",
                            created=int(time.time()))
    else:
        users[email]["hash"] = _hash(pw)
    _save(users)
    print(f"saved {email}")


if __name__ == "__main__":
    _cli(sys.argv[1:])
