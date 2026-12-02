#!/usr/bin/env python3
"""
LTSBiology (A16) production admin bootstrap. Idempotent. Never prints secrets.

  python3 -I scripts/ops/bootstrap_admin.py --email owner@example.org [--secrets /workspace/.ltsbiology-secrets.env] [--role OWNER]

1. Reads SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY) and SUPABASE_PUBLISHABLE_KEY from the secrets file.
2. Finds the Supabase Auth user by e-mail (Auth Admin API). If missing, creates it with email_confirm=true and a random
   32-byte temporary password that is appended to the secrets file as ADMIN_INITIAL_PASSWORD (chmod 600). An existing
   user's password is never changed.
3. Inserts (user_id, email, role) into public.admin_users through PostgREST with the service role,
   `on_conflict=user_id` + `resolution=ignore-duplicates` (= ON CONFLICT DO NOTHING).
4. Verifies: ltsb_admin_role(user_id) returns the role; /auth/v1/settings reports disable_signup=true.
Output contains only the user id, the role and booleans.
"""
import argparse, json, os, secrets, stat, sys, urllib.error, urllib.parse, urllib.request


def load_env(path):
    env = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def call(method, url, key, body=None, extra=None):
    headers = {"apikey": key, "content-type": "application/json", "accept": "application/json"}
    if not key.startswith("sb_"):
        headers["authorization"] = f"Bearer {key}"
    headers.update(extra or {})
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--email", required=True)
    ap.add_argument("--secrets", default="/workspace/.ltsbiology-secrets.env")
    ap.add_argument("--role", default="OWNER", choices=["OWNER", "MODERATOR"])
    a = ap.parse_args()
    email = a.email.strip().lower()
    env = load_env(a.secrets)
    url = env["SUPABASE_URL"].rstrip("/")
    svc = env.get("SUPABASE_SECRET_KEY") or env["SUPABASE_SERVICE_ROLE_KEY"]
    pub = env.get("SUPABASE_PUBLISHABLE_KEY") or env.get("SUPABASE_ANON_KEY")

    # 1. find user (paginate the admin list; small projects have few users)
    user = None
    page = 1
    while user is None:
        st, body = call("GET", f"{url}/auth/v1/admin/users?page={page}&per_page=200", svc)
        if st != 200:
            sys.exit(f"auth admin list failed: HTTP {st}")
        users = (body or {}).get("users", [])
        user = next((u for u in users if (u.get("email") or "").lower() == email), None)
        if len(users) < 200:
            break
        page += 1

    created = False
    if user is None:
        if "ADMIN_INITIAL_PASSWORD" in env:
            password = env["ADMIN_INITIAL_PASSWORD"]
        else:
            password = secrets.token_urlsafe(32)
            with open(a.secrets, "a", encoding="utf-8") as f:
                f.write(f"\nADMIN_INITIAL_PASSWORD={password}\n")
        os.chmod(a.secrets, stat.S_IRUSR | stat.S_IWUSR)
        st, body = call("POST", f"{url}/auth/v1/admin/users", svc,
                        {"email": email, "password": password, "email_confirm": True, "app_metadata": {"ltsb_admin": True}})
        if st not in (200, 201) or not body or not body.get("id"):
            sys.exit(f"auth admin create failed: HTTP {st} {(body or {}).get('msg') or (body or {}).get('error_code') or ''}")
        user = body
        created = True
    else:
        os.chmod(a.secrets, stat.S_IRUSR | stat.S_IWUSR)
        if not user.get("email_confirmed_at"):
            st, _ = call("PUT", f"{url}/auth/v1/admin/users/{user['id']}", svc, {"email_confirm": True})
            if st != 200:
                sys.exit(f"auth admin confirm failed: HTTP {st}")

    uid = user["id"]
    # 2. admin_users membership (ON CONFLICT DO NOTHING)
    st, body = call("POST", f"{url}/rest/v1/admin_users?on_conflict=user_id", svc,
                    [{"user_id": uid, "email": email, "role": a.role, "require_mfa": False}],
                    {"prefer": "resolution=ignore-duplicates,return=minimal"})
    if st not in (200, 201, 204):
        sys.exit(f"admin_users insert failed: HTTP {st} {(body or {}).get('code', '')}")

    # 3. verify
    st, role = call("POST", f"{url}/rest/v1/rpc/ltsb_admin_role", svc, {"p_user_id": uid})
    st2, settings = call("GET", f"{url}/auth/v1/settings", pub or svc)
    factors = [f for f in (user.get("factors") or []) if f.get("status") == "verified"]
    print(json.dumps({
        "user_id": uid, "email_confirmed": True, "created": created, "admin_role": role,
        "signup_disabled": bool((settings or {}).get("disable_signup")), "verified_totp_factors": len(factors),
        "initial_password_stored_in": a.secrets if created or "ADMIN_INITIAL_PASSWORD" in load_env(a.secrets) else None,
    }))
    if role != a.role and role not in ("OWNER", "MODERATOR"):
        sys.exit(1)


if __name__ == "__main__":
    main()
