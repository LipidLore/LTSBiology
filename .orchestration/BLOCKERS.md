# Blockers

None blocking after Phase Zero and A01.

Known follow-ups (non-blocking):
- Production Cloudflare resources (D1 catalogue, KV) are not created yet; created at A19 (free tier, authorised).
- Supabase migrations are not applied to the new project yet (A02/A19).
- `next build` (plain Next.js) fails on upstream `content/letters/_README.md`; production target is `build:vinext` which passes.
