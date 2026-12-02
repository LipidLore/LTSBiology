// A05 live, read-only smoke against the real Supabase Auth JWKS (no secrets). Run:
//   SUPABASE_URL=https://<ref>.supabase.co npx tsx tests/unit/A05/live.smoke.ts
import { authenticateAdmin, clearJwksCache, setAuthDeps } from "../../../lib/auth";

async function main() {
  const url = process.env.SUPABASE_URL;
  if (!url) { console.log("A05 live smoke: SKIPPED (SUPABASE_URL not set)"); return; }
  setAuthDeps({ env: () => ({ SUPABASE_URL: url }), db: () => { throw new Error("db must not be reached for forged tokens"); } });
  clearJwksCache();
  const jwks = (await (await fetch(`${url}/auth/v1/.well-known/jwks.json`)).json()) as { keys: { alg?: string; kid?: string }[] };
  const k = jwks.keys.find((x) => x.alg === "ES256" || x.alg === "RS256");
  let fails = 0;
  if (!k) { console.log("FAIL no asymmetric signing key published"); fails++; }
  // Forge an aal2 admin token signed with our own key but claiming the project's kid: must be rejected.
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const b64 = (u: Uint8Array) => { let s = ""; for (const b of u) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
  const enc = (o: unknown) => b64(new TextEncoder().encode(JSON.stringify(o)));
  const now = Math.floor(Date.now() / 1000);
  const input = `${enc({ alg: "ES256", kid: k?.kid, typ: "JWT" })}.${enc({ sub: crypto.randomUUID(), aud: "authenticated", role: "authenticated", iss: `${url}/auth/v1`, exp: now + 600, iat: now, aal: "aal2" })}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, new TextEncoder().encode(input)));
  let code = "OK";
  try { await authenticateAdmin(new Request("https://x/", { headers: { authorization: `Bearer ${input}.${b64(sig)}` } })); } catch (e: any) { code = e?.code; }
  if (code !== "UNAUTHENTICATED") { console.log("FAIL forged token not rejected:", code); fails++; }
  console.log(`A05 live smoke: ${fails ? "FAILED" : "PASS"} (jwks alg=${k?.alg ?? "none"}, forged aal2 token -> ${code})`);
  if (fails) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
