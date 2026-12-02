# Decisions

## Phase Zero
- Product: LTSBiology, English, independent open source, Apache-2.0, free tier only (EUR 0/month).
- Infra: GitHub LipidLore/LTSBiology (public), Cloudflare Workers free (*.workers.dev), Supabase Free eu-central-1.
- Admin email: lipidlore@gmail.com (Supabase Auth + MFA, no public admin signup).
- Secrets live only in /workspace/.ltsbiology-secrets.env and official secret managers; Bitwarden holds account logins.

## A01
- Upstream cloned at commit 2b76c869512a541c68a9f90a3558b144faa059c4 (shallow, depth 1), `.git` removed, fresh repo on `main`
  (git history of upstream not carried over; attribution kept in NOTICE, README, docs/UPSTREAM_README.md).
- LICENSE (Apache-2.0) preserved unchanged. NOTICE prefixed with LTSBiology notice + explicit non-affiliation statement; upstream NOTICE kept verbatim.
- Removed Lean-specific bulk content: `proofs/` (1.8 GB, ~86k files), `reductions/` (363 MB), `statements/` (132 MB). They are not needed for a biology platform
  and would make the repo ~2.3 GB. `statements/.gitkeep` kept because `scripts/build_statements.mjs` reads that directory.
- Removed ALL upstream `.github/` content (workflows incl. deploy-cloudflare, merger/state files, issue templates, FUNDING) and `vercel.json`.
  New CI is to be written in A18 without deployment secrets.
- `cloudflare.config.ts` rewritten: worker `ltsbiology`, no custom domains, upstream account/D1/KV ids, Ko-fi URLs removed; D1/KV bindings are TODO until created in A19.
- `.env.example` rewritten with placeholders only. Fallback origins `https://lefttosolve.com` replaced by `https://ltsbiology.invalid`; REPO -> LipidLore/LTSBiology.
- Left for A03 (rebrand) deliberately: remaining mentions of upstream names in docs, content/, tools/, tests/, CONTRIBUTING*, SECURITY.md, VERIFY.md,
  `public/certificate-key.json` (upstream public key, must be regenerated for LTSBiology), data/ math catalogue (needed by build until A04 replaces it).
- Production build target is vinext/Cloudflare (`npm run build:vinext`); it generates `data/gen/*` (git-ignored) that `tsc` needs.
- Supabase project `ltsbiology` (ref anhclgppzhamipjmhqve) created; DB password stored only in /workspace/.ltsbiology-secrets.env.
