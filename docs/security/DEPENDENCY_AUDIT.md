# Dependency audit (A17, 2026-12-02)

Command: `npm audit --json` on the lockfile of `main` at d2505aa (268 packages: 137 prod, 37 dev, 73 optional, 53 peer).

Result: **0 critical, 5 high, 5 moderate, 1 low** — none reachable from attacker input in the deployed Worker.

| Package (via) | Severity | Advisory | Reachable in production? | Action |
|---|---|---|---|---|
| `ws` (via `miniflare` ← `@cloudflare/vite-plugin`, `cf`) | high | Memory exhaustion via unbounded automatic pong responses | **No.** Miniflare is the local Workers simulator used by `vite dev`/build tooling; it is not part of the deployed Worker bundle | Upgrade `@cloudflare/vite-plugin` / `cf` when a fixed release is out (orchestrator: `package.json` is a shared serial file) |
| `miniflare`, `@cloudflare/runtime-types`, `@cloudflare/vite-plugin`, `cf` | high | Inherit the `ws` advisory | No (dev/build tooling) | Same as above |
| `fflate` (via `satori` ← `@vercel/og` ← `vinext`) | moderate | `unzipSync` infinite loop on malformed ZIP64 | **No.** LTSBiology has no OG-image route and never unzips user input | Track vinext upgrade |
| `satori`, `@vercel/og`, `vinext`, `@vinext/cloudflare` | moderate | Inherit the `fflate` advisory | No | Track vinext upgrade |
| `katex` | low | Prototype-pollution can bypass `trust` restrictions | **No.** `katex` is an unused upstream leftover (0 imports in `app/`, `components/`, `lib/`) | Remove the dependency (orchestrator) |

Policy: versions are pinned exactly and installed from the lockfile; re-run `npm audit` before every production deploy
(A19) and treat any *reachable* high/critical as a release blocker.
