/// <reference types="vite/client" />
// The few Workers runtime types this app uses (the full generated set, in .cloudflare/types, clashes with the DOM lib).
declare module "cloudflare:workers" {
  export const env: Record<string, unknown>;
}
// @vitejs/plugin-rsc: the client build's manifest (entry, chunks and stylesheets the pages link to), read by worker/entry.ts.
declare module "virtual:vite-rsc/assets-manifest" {
  const manifest: Record<string, unknown>;
  export default manifest;
}
