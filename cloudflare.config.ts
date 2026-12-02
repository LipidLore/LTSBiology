import { bindings, defineConfig, defineWorker } from "cf/config";

// LTSBiology Worker configuration (derived from open-math-agents, Apache-2.0).
// A01: every upstream account/project identifier was removed. Resource IDs are created in later tasks (deploy).
export default defineConfig({
  worker: defineWorker({
    name: "ltsbiology",
    entrypoint: "./worker/entry.ts",
    compatibilityDate: "2026-11-10",
    // No custom domains: free *.workers.dev subdomain only (no domain purchase authorised).
    workersDev: true,
    observability: { enabled: true, headSamplingRate: 0.01 },
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*", "!/map-data.json", "!/favicon.ico", "!/icon-*", "!/apple-touch-icon.png", "!/apple-touch-icon-precomposed.png", "!/logo-mark.png", "!/og.jpg", "!/certificate-key.json", "!/sponsor-logos/*"],
    },
    env: {
      ASSETS: bindings.assets(),
      // Placeholder until the production URL exists (set at deploy time).
      NEXT_PUBLIC_SITE_URL: bindings.text("https://ltsbiology.invalid"),
      // TODO(deploy task): set to the LTSBiology Supabase URL (https://<ref>.supabase.co).
      SUPABASE_URL: bindings.text("https://REPLACE_WITH_PROJECT_REF.supabase.co"),
      // Set with the secrets API, never in this file.
      SUPABASE_PUBLISHABLE_KEY: bindings.secret(),
      OMA_DB_SECRET: bindings.secret(),
      OMA_IP_SALT: bindings.secret(),
      OMA_VERDICT_SECRET: bindings.secret(),
      CERT_SIGNING_KEY: bindings.secret(),
      // TODO(deploy task): create the D1 catalogue and KV namespace in the LTSBiology Cloudflare account,
      // then bind them here:
      //   CATALOG: bindings.d1({ id: "<new-d1-id>", name: "ltsbiology-catalog" }),
      //   DESK_KV: bindings.kv({ id: "<new-kv-id>" }),
    },
  }),
});
