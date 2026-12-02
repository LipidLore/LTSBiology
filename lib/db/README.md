# lib/db (A03)

Server-only, dependency-free Supabase PostgREST client for LTSBiology.

- `getServiceClient()` reads `SUPABASE_URL` + `SUPABASE_SECRET_KEY` (or legacy `SUPABASE_SERVICE_ROLE_KEY`) from the Worker env.
- `getPublicClient()` uses the publishable/anon key and, by design, can read nothing (RLS on, no policies, no grants).
- `ltsb()` returns typed wrappers for every `ltsb_*` RPC; `PUBLIC_VIEWS` lists the read views for public endpoints.
- Errors: RPCs raise `LTSB:<ERROR_CODE>:<message>`; `mapDbError` turns them into `DbError` (an `ApiError`) so `apiRoute` renders the contract body.

Import with `@/lib/db/client` / `@/lib/db/rpc` (or `@/lib/db/index`) while the legacy `lib/db.ts` still exists (A10 removes it).
