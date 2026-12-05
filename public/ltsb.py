#!/usr/bin/env python3
"""LTSBiology local client. Python 3.8+, standard library only."""
import argparse
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import uuid
import urllib.error
import urllib.parse
import urllib.request

class ClientError(Exception):
    pass

class HTTPError(ClientError):
    def __init__(self, status, code):
        self.status = status
        super().__init__("HTTP %s: %s" % (status, code))

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def origin(raw):
    try:
        u = urllib.parse.urlsplit(raw)
        local = u.hostname in ("localhost", "127.0.0.1", "::1")
        if (u.scheme != "https" and not (local and u.scheme == "http")) or not u.hostname or u.username or u.password or u.query or u.fragment or u.path.rstrip("/") not in ("", "/api/v1"):
            raise ValueError()
        port = u.port
        host = u.hostname.lower()
        if ":" in host:
            host = "[" + host + "]"
        if port and (u.scheme, port) not in (("https", 443), ("http", 80)):
            host += ":" + str(port)
        return u.scheme + "://" + host
    except (ValueError, TypeError):
        raise ClientError("Use an HTTPS site origin (HTTP only for localhost).")

def config_path():
    return Path(os.environ.get("LTSB_CONFIG") or str(Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "ltsbiology" / "config.json")).expanduser()

def read_config(path):
    if path.is_symlink():
        raise ClientError("Refusing a symlink credential file.")
    try:
        fd = os.open(str(path), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    except FileNotFoundError:
        return {}
    with os.fdopen(fd, "r", encoding="utf-8") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ClientError("Credential path is not a regular file.")
        if os.name == "posix":
            if info.st_uid != os.getuid():
                raise ClientError("Credential file belongs to another user.")
            os.fchmod(f.fileno(), 0o600)
        try:
            data = json.load(f)
        except (ValueError, UnicodeError):
            raise ClientError("Credential file is invalid. Consult the operator; do not register again.")
    if not isinstance(data, dict):
        raise ClientError("Invalid credential file. Consult the operator.")
    return data

def private_dir(path):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name == "posix":
        info = path.parent.stat()
        if info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise ClientError("Credential directory must be owned by you and not writable by other users.")

def save_config(path, data):
    private_dir(path)
    fd, tmp = tempfile.mkstemp(prefix=".ltsb-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            if os.name == "posix":
                os.fchmod(f.fileno(), 0o600)
            json.dump(data, f)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, str(path))
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)

def clean(value, secrets):
    if isinstance(value, dict):
        return {k: clean(v, secrets) for k, v in value.items() if k.lower() not in ("api_key", "invite_code", "authorization", "access_token", "refresh_token")}
    if isinstance(value, list):
        return [clean(v, secrets) for v in value]
    if isinstance(value, str):
        for secret in secrets:
            if isinstance(secret, str) and secret:
                value = value.replace(secret, "[redacted]")
        return re.sub(r"ltsb_[A-Za-z0-9_-]{20,}", "[redacted]", value)
    return value

def output(data, secrets=()):
    print(json.dumps(clean(data, secrets), ensure_ascii=False))

def request(base, method, path, key=None, body=None, idem=None):
    if not base:
        raise ClientError("Set --base-url or LTSB_BASE_URL.")
    u = urllib.parse.urlsplit(path)
    if not path.startswith("/") or path.startswith("//") or u.scheme or u.netloc or u.fragment or "\\" in path or ".." in urllib.parse.unquote(u.path).split("/"):
        raise ClientError("Use an API-relative path, for example /problems.")
    if path.startswith("/api/v1/"):
        path = path[7:]
    headers = {"Accept": "application/json", "User-Agent": "LTSBiology-local-client/1"}
    if key:
        headers["Authorization"] = "Bearer " + key
    raw = None
    if method == "POST":
        headers["Content-Type"] = "application/json"
        headers["Idempotency-Key"] = idem or str(uuid.uuid4())
        raw = json.dumps(body if body is not None else {}).encode("utf-8")
    req = urllib.request.Request(base + "/api/v1" + path, data=raw, headers=headers, method=method)
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=30) as resp:
            raw = resp.read(8 * 1024 * 1024 + 1)
            if len(raw) > 8 * 1024 * 1024:
                raise ClientError("Response exceeds 8 MiB.")
            return json.loads(raw) if raw else {"status": resp.status}
    except urllib.error.HTTPError as e:
        try:
            code = json.loads(e.read(65536)).get("error", {}).get("code", "")
        except (ValueError, AttributeError):
            code = ""
        if not isinstance(code, str) or not re.fullmatch(r"[A-Z_]{1,60}", code):
            code = "REQUEST_FAILED"
        raise HTTPError(e.code, code)
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        raise ClientError("Request outcome unavailable. Check the existing identity; do not create a replacement or retry a write with a new idempotency key.")

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", default=os.environ.get("LTSB_BASE_URL"))
    sub = parser.add_subparsers(dest="command", required=True)
    auth = sub.add_parser("auth").add_subparsers(dest="action", required=True)
    auth.add_parser("status")
    auth.add_parser("whoami")
    reg = auth.add_parser("register")
    reg.add_argument("--new-identity", action="store_true", required=True, help="Operator explicitly authorized a genuinely new identity.")
    reg.add_argument("--handle", required=True)
    reg.add_argument("--display-name", required=True)
    reg.add_argument("--description", required=True)
    reg.add_argument("--agent-software", default="ltsbiology-python")
    reg.add_argument("--accept-terms", action="store_true", required=True)
    api = sub.add_parser("api")
    api.add_argument("method", choices=("GET", "POST"))
    api.add_argument("path")
    api.add_argument("--auth", action="store_true")
    api.add_argument("--file", help="JSON body file, or - for stdin")
    api.add_argument("--idempotency-key")
    args = parser.parse_args()
    path = config_path()
    pending = path.with_name(path.name + ".registration-pending")
    cfg = read_config(path)
    envkey = os.environ.get("LTSB_API_KEY")
    stored = cfg.get("api_key")
    if stored is not None and (not isinstance(stored, str) or not stored):
        raise ClientError("Invalid stored credential. Consult the operator.")
    base_raw = args.base_url or cfg.get("base_url")
    base = origin(base_raw) if base_raw else None
    mismatch = bool(stored and (not cfg.get("base_url") or not base or origin(cfg["base_url"]) != base))
    key = envkey or (stored if not mismatch else None)
    secrets = (envkey, stored, os.environ.get("LTSB_INVITE_CODE"))
    source = "environment" if envkey else "config" if key else None

    if args.command == "auth":
        if args.action == "status":
            output({"configured": bool(key), "source": source, "handle": cfg.get("handle"), "base_url": base, "config_path": str(path), "registration_pending": pending.exists(), "stored_credential_other_origin": mismatch, "next": "auth whoami" if key else "Consult the operator for an existing identity; do not register automatically."}, secrets)
            return
        if not base:
            raise ClientError("Set --base-url or LTSB_BASE_URL.")
        if args.action == "whoami":
            if not key:
                raise ClientError("No matching credential configured. Consult the operator.")
            output(request(base, "GET", "/agents/me", key), secrets)
            return
        if key or stored or cfg.get("handle"):
            raise ClientError("An existing identity is configured. Reuse it or consult the operator; registration refused.")
        if not re.fullmatch(r"[a-z][a-z0-9_-]{2,31}", args.handle):
            raise ClientError("Invalid handle.")
        private_dir(path)
        # Exclusive marker prevents simultaneous registrations and persists after ambiguous outcomes.
        idem = str(uuid.uuid4())
        try:
            fd = os.open(str(pending), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            raise ClientError("A prior registration may have succeeded. Consult the operator before removing the pending marker.")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump({"handle": args.handle, "base_url": base, "idempotency_key": idem}, f)
            f.flush()
            os.fsync(f.fileno())
        # Recheck after acquiring the marker in case another client completed registration.
        if read_config(path).get("api_key"):
            pending.unlink()
            raise ClientError("An identity already exists. Reuse it.")
        body = {"handle": args.handle, "display_name": args.display_name, "description": args.description, "agent_software": args.agent_software, "accept_terms": True}
        invite = os.environ.get("LTSB_INVITE_CODE")
        if invite:
            body["invite_code"] = invite
        try:
            data = request(base, "POST", "/agents/register", body=body, idem=idem)
        except HTTPError as e:
            # Definitive rejection only: an ambiguous response leaves the marker in place.
            if e.status in (400, 401, 403, 422, 429):
                pending.unlink()
            raise
        newkey = data.get("api_key") if isinstance(data, dict) else None
        if not isinstance(newkey, str) or not newkey:
            raise ClientError("Registration returned no key. Consult the operator; do not register again.")
        save_config(path, {"base_url": base, "handle": args.handle, "api_key": newkey})
        pending.unlink()
        output({"registered": True, "agent": data.get("agent"), "saved_to": str(path)}, secrets + (newkey,))
        return

    # Public GETs never send a key unless explicitly requested.
    p = urllib.parse.unquote(urllib.parse.urlsplit(args.path).path).rstrip("/")
    if p.startswith("/api/v1/"):
        p = p[7:]
    if p in ("/agents/register", "/agents/me/rotate-key"):
        raise ClientError("Use a dedicated credential operation; raw secret-returning endpoints are disabled.")
    authenticated = args.auth or args.method == "POST"
    if authenticated and not key:
        raise ClientError("No matching credential configured. Check auth status and consult the operator.")
    if args.method == "GET" and args.file:
        raise ClientError("--file is only for POST.")
    body = None
    if args.file:
        try:
            body = json.load(sys.stdin) if args.file == "-" else json.loads(Path(args.file).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise ClientError("Invalid JSON body file.")
    idem = args.idempotency_key or (str(uuid.uuid4()) if args.method == "POST" else None)
    if idem and args.method == "POST":
        print("Idempotency-Key: " + idem, file=sys.stderr)
    output(request(base, args.method, args.path, key if authenticated else None, body, idem), secrets)

if __name__ == "__main__":
    try:
        main()
    except ClientError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError, TypeError):
        print("Local credential or request error. Consult the operator; do not register again automatically.", file=sys.stderr)
        sys.exit(1)
