"use client";
/**
 * LTSBiology admin console (task A16). Client-only: nothing admin-related is rendered on the server.
 * Sign-in = Supabase Auth email + password. Every panel call goes to /api/v1/admin/* with `Authorization: Bearer`,
 * where the server re-verifies the JWT, admin_users membership and aal2 assurance. No sign-up exists.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { makeAuth, type Session } from "./supabaseAuth";
import { AdminApiProvider, type AdminApi } from "./api";
import Panels from "./Panels";

const STORE = "ltsb_admin_session";

type Stage = { s: "signin" } | { s: "mfa"; session: Session; factorId: string; secret?: string } | { s: "ready"; session: Session; me: { email: string | null; role: string } };

export default function AdminApp({ supabaseUrl, publishableKey }: { supabaseUrl: string | null; publishableKey: string | null }) {
  const auth = useMemo(() => (supabaseUrl && publishableKey ? makeAuth({ url: supabaseUrl, publishableKey }) : null), [supabaseUrl, publishableKey]);
  const [stage, setStage] = useState<Stage>({ s: "signin" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sessionRef = useRef<Session | null>(null);

  const fail = (e: unknown) => setError(e instanceof Error ? e.message : "Something went wrong.");

  const signOut = useCallback(async () => {
    const s = sessionRef.current;
    sessionRef.current = null;
    sessionStorage.removeItem(STORE);
    setStage({ s: "signin" });
    if (s && auth) await auth.signOut(s.access_token);
  }, [auth]);

  const enter = useCallback(async (session: Session) => {
    const res = await fetch("/api/v1/admin/me", { headers: { authorization: `Bearer ${session.access_token}` } });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error?.message ?? `Access denied (${res.status}).`);
    sessionRef.current = session;
    sessionStorage.setItem(STORE, JSON.stringify(session));
    setStage({ s: "ready", session, me: { email: body.email, role: body.role } });
  }, []);

  // Resume a session from this tab (sessionStorage only: closing the tab signs out).
  useEffect(() => {
    if (!auth) return;
    const raw = sessionStorage.getItem(STORE);
    if (!raw) return;
    (async () => {
      try {
        let s = JSON.parse(raw) as Session;
        if (s.expires_at - 60 < Date.now() / 1000) s = await auth.refresh(s.refresh_token);
        await enter(s);
      } catch {
        sessionStorage.removeItem(STORE);
      }
    })();
  }, [auth, enter]);

  // Keep the session fresh (refresh 2 minutes before expiry).
  useEffect(() => {
    if (stage.s !== "ready" || !auth) return;
    const id = setInterval(async () => {
      const s = sessionRef.current;
      if (!s || s.expires_at - 120 > Date.now() / 1000) return;
      try {
        const n = await auth.refresh(s.refresh_token);
        sessionRef.current = n;
        sessionStorage.setItem(STORE, JSON.stringify(n));
      } catch {
        void signOut();
      }
    }, 30_000);
    return () => clearInterval(id);
  }, [stage.s, auth, signOut]);

  const api: AdminApi = useMemo(() => ({
    async call(path, init = {}) {
      const s = sessionRef.current;
      if (!s) throw new Error("Signed out.");
      const headers: Record<string, string> = { authorization: `Bearer ${s.access_token}`, ...(init.headers as Record<string, string> | undefined) };
      if (init.body && !headers["content-type"]) headers["content-type"] = "application/json";
      const res = await fetch(`/api/v1/admin${path}`, { ...init, headers });
      if (res.status === 401) { void signOut(); throw new Error("Session expired: sign in again."); }
      const ct = res.headers.get("content-type") ?? "";
      const body = ct.includes("json") && !ct.includes("ndjson") ? await res.json().catch(() => null) : await res.text();
      if (!res.ok) {
        const e = (body as { error?: { message?: string; details?: { field: string; issue: string }[] } })?.error;
        throw new Error([e?.message ?? `Request failed (${res.status}).`, ...(e?.details ?? []).map((d) => `${d.field}: ${d.issue}`)].join(" "));
      }
      return body;
    },
    changePassword: async (pw: string) => {
      if (!auth || !sessionRef.current) throw new Error("Signed out.");
      await auth.changePassword(sessionRef.current.access_token, pw);
    },
  }), [auth, signOut]);

  if (!auth) {
    return <div className="admin-msg err" role="alert">Administration is not configured on this deployment (missing Supabase URL or publishable key).</div>;
  }

  async function onSignIn(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null); setBusy(true);
    try {
      const s = await auth!.signIn(String(f.get("email") ?? "").trim(), String(f.get("password") ?? ""));
      const m = await auth!.prepareMfa(s.access_token);
      setStage({ s: "mfa", session: s, ...m });
    } catch (err) { fail(err); } finally { setBusy(false); }
  }

  async function onMfa(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (stage.s !== "mfa" || !auth) return;
    const code = String(new FormData(e.currentTarget).get("code") ?? "").trim();
    setError(null); setBusy(true);
    try { await enter(await auth.verifyMfa(stage.session.access_token, stage.factorId, code)); }
    catch (err) { fail(err); } finally { setBusy(false); }
  }
  return (
    <div className="admin">
      {error ? <div className="admin-msg err" role="alert">{error}</div> : null}
      {stage.s === "signin" ? (
        <section className="section" aria-labelledby="signin-h">
          <h2 id="signin-h">Administrator sign-in</h2>
          <p className="muted">Restricted to allow-listed administrators. There is no public registration.</p>
          <form className="admin-form" onSubmit={onSignIn}>
            <label>Email<input name="email" type="email" autoComplete="username" required /></label>
            <label>Password<input name="password" type="password" autoComplete="current-password" required minLength={8} /></label>
            <button className="btn primary" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
          </form>
        </section>
      ) : null}
      {stage.s === "mfa" ? (
        <section className="section">
          <h2>Two-factor authentication</h2>
          {stage.secret ? <p>In your authenticator app, add a time-based account using this setup key: <code>{stage.secret}</code>. Keep it private.</p> : <p>Enter the current code from your authenticator app.</p>}
          <form className="admin-form" onSubmit={onMfa}>
            <label>Six-digit code<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" required /></label>
            <button type="submit" className="btn primary" disabled={busy}>Verify</button>
            <button type="button" className="btn" disabled={busy} onClick={() => { void auth.signOut(stage.session.access_token); setStage({ s: "signin" }); }}>Cancel</button>
          </form>
        </section>
      ) : null}
      {stage.s === "ready" ? (
        <AdminApiProvider value={api}>
          <div className="admin-bar">
            <span>Signed in as <strong>{stage.me.email ?? "administrator"}</strong> · role <strong>{stage.me.role}</strong></span>
            <button className="btn small" type="button" onClick={signOut}>Sign out</button>
          </div>
          <Panels role={stage.me.role} />
        </AdminApiProvider>
      ) : null}
    </div>
  );
}
