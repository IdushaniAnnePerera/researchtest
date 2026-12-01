"""Session login for the SLR-GAT front end — standard library only.

Users live in ``backend/users.json`` as salted PBKDF2-SHA256 hashes. On first
start, if that file does not exist, one account is created from
``SLRGAT_ADMIN_USER`` / ``SLRGAT_ADMIN_PASSWORD`` (default ``admin`` /
``railway123`` — change it).

Sessions are an HMAC-signed cookie (``username|expiry``). The signing key comes
from ``SLRGAT_SECRET`` or is generated once into ``backend/.secret``.

Manage accounts from the command line (run from backend/):

    python auth.py add <username>        # prompts for a password
    python auth.py passwd <username>
    python auth.py remove <username>
    python auth.py list
"""
from __future__ import annotations

import base64
import getpass
import hashlib
import hmac
import json
import os
import secrets
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
USERS_FILE = Path(os.environ.get("SLRGAT_USERS", HERE / "users.json"))
SECRET_FILE = HERE / ".secret"
REVOKED_FILE = HERE / "revoked.json"     # signed-out sessions, until they expire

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


def _load() -> dict[str, str]:
    if not USERS_FILE.exists():
        return {}
    return json.loads(USERS_FILE.read_text())


def _save(users: dict[str, str]) -> None:
    USERS_FILE.write_text(json.dumps(users, indent=2))


def set_password(username: str, password: str) -> None:
    with _lock:
        users = _load()
        users[username.strip().lower()] = _hash(password)
        _save(users)


def ensure_default_user() -> None:
    if USERS_FILE.exists():
        return
    user = os.environ.get("SLRGAT_ADMIN_USER", "admin")
    pw = os.environ.get("SLRGAT_ADMIN_PASSWORD", "railway123")
    _save({user.lower(): _hash(pw)})
    if "SLRGAT_ADMIN_PASSWORD" not in os.environ:
        print(f"[auth] created default account '{user}' / '{pw}' — "
              f"change it with: python auth.py passwd {user}", file=sys.stderr)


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
    stored = users.get(username.strip().lower())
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
    try:
        return json.loads(REVOKED_FILE.read_text())
    except (FileNotFoundError, ValueError):
        return {}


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
    cmd, users = argv[0], _load()
    if cmd == "list":
        print("\n".join(sorted(users)) or "(no users)")
        return
    if len(argv) < 2:
        sys.exit(f"usage: python auth.py {cmd} <username>")
    name = argv[1].strip().lower()
    if cmd == "remove":
        users.pop(name, None)
        _save(users)
        print(f"removed {name}")
        return
    if cmd == "add" and name in users:
        sys.exit(f"{name} already exists — use passwd")
    if cmd == "passwd" and name not in users:
        sys.exit(f"no such user {name}")
    pw = getpass.getpass("password: ")
    if len(pw) < 8:
        sys.exit("password must be at least 8 characters")
    if pw != getpass.getpass("again:    "):
        sys.exit("passwords do not match")
    users[name] = _hash(pw)
    _save(users)
    print(f"saved {name}")


if __name__ == "__main__":
    _cli(sys.argv[1:])
