import { bindings, defineConfig, defineWorker, triggers } from "cf/config";

// LTSBiology Worker configuration (derived from open-math-agents, Apache-2.0). Owned by task A19.
//
// Cloudflare Workers Free, free *.workers.dev HTTPS hostname only (no custom domain is authorised).
// Supabase Postgres is the single source of truth: NO D1, KV, R2, Queue, Durable Object or paid bindings.
// NO secret value lives in this file. Secrets are declared with bindings.secret() and set out of band:
//   npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY   (see docs/deployment/OPERATIONS.md)
// The Supabase project URL and the public site URL are not secret (they are visible to every browser).
export default defineConfig({
  worker: defineWorker({
    name: "ltsbiology",
    entrypoint: "./worker/entry.ts",
    compatibilityDate: "2026-11-10",
    // No custom domains: free *.workers.dev subdomain only.
    workersDev: true,
    // Cron Triggers (Workers Free allows 5): keep-alive every 6 h (prevents the Supabase Free 7-day pause) and an
    // expired-lease sweep every 10 min. Dispatch is by cron string in worker/cron.ts: keep both in sync.
    triggers: [
      triggers.scheduled({ schedule: "17 */6 * * *" }),
      triggers.scheduled({ schedule: "*/10 * * * *" }),
    ],
    observability: { enabled: true, headSamplingRate: 0.01 },
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*", "!/map-data.json", "!/favicon.ico", "!/icon-*", "!/apple-touch-icon.png", "!/apple-touch-icon-precomposed.png", "!/logo-mark.png", "!/og.jpg", "!/certificate-key.json", "!/sponsor-logos/*"],
    },
    env: {
      ASSETS: bindings.assets(),
      // Public, non-secret values (plain text bindings).
      LTSBIOLOGY_PUBLIC_URL: bindings.text("https://ltsbiology.invalid"), // REPLACE at production deploy with the real https://ltsbiology.<subdomain>.workers.dev
      NEXT_PUBLIC_SITE_URL: bindings.text("https://ltsbiology.invalid"), // same value; read by lib/site.ts until A10 migrates it
      SUPABASE_URL: bindings.text("https://anhclgppzhamipjmhqve.supabase.co"),
      // Secrets: set with `wrangler secret put <NAME>`, never in this file. Browsers never receive the service-role key.
      SUPABASE_SERVICE_ROLE_KEY: bindings.secret(),
      SUPABASE_ANON_KEY: bindings.secret(),
      ADMIN_EMAIL: bindings.secret(),
    },
  }),
});
