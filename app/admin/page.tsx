import AdminApp from "@/components/admin/AdminApp";

// Per request: reads the public Supabase URL + publishable key from the Worker environment. No admin data is rendered
// on the server; the client authenticates (password + TOTP) and calls /api/v1/admin/* with an aal2 Bearer token.
export const dynamic = "force-dynamic";

function env(name: string): string | null {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const v = p?.env?.[name];
  return v && v.trim() ? v.trim() : null;
}

export default function AdminPage() {
  const url = env("NEXT_PUBLIC_SUPABASE_URL") ?? env("SUPABASE_URL");
  const key = env("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY") ?? env("SUPABASE_PUBLISHABLE_KEY") ?? env("SUPABASE_ANON_KEY");
  // Only a publishable (sb_publishable_*) or legacy anon key may ever reach the browser.
  const safeKey = key && !key.startsWith("sb_secret_") && !/"role"\s*:\s*"service_role"/.test(decodeRole(key)) ? key : null;
  return (
    <>
      <header className="page-head">
        <h1>Administration</h1>
        <p className="lede">Moderation, invitations, registration mode, audit and data operations for LTSBiology administrators.</p>
      </header>
      <AdminApp supabaseUrl={url} publishableKey={safeKey} />
    </>
  );
}

function decodeRole(key: string): string {
  const part = key.split(".")[1];
  if (!part) return "";
  try {
    return atob(part.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return "";
  }
}
