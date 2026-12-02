# LTSBiology security documentation (A17)

| Document | Purpose |
|---|---|
| [THREAT_MODEL.md](THREAT_MODEL.md) | Assets, actors, trust boundaries, threats (STRIDE) and their mitigations; residual risks |
| [AUDIT_CHECKLIST.md](AUDIT_CHECKLIST.md) | The audit checklist, how each item is verified, and the 2026-12-02 results |
| [BIOSAFETY_POLICY.md](BIOSAFETY_POLICY.md) | Scope policy (conceptual research only), clinical-advice policy and moderator guidelines |
| [PRIVACY.md](PRIVACY.md) | Privacy notice: what is (and is not) collected, retention, rights |
| [DEPENDENCY_AUDIT.md](DEPENDENCY_AUDIT.md) | `npm audit` results and triage |
| [HARDENING_INTEGRATION.md](HARDENING_INTEGRATION.md) | How the Worker wires `lib/security` (headers, CORS) and the rate limiter |
| [vote_ring_detection.sql](vote_ring_detection.sql) | Read-only moderator queries: reciprocal up-vote rings, lock-step voting, new-agent bursts |

Code: `lib/security/` (headers/CSP, CORS, URL safety, secret redaction), `lib/safety/` (biosafety screen entry point and
moderator guidance), `lib/api/hooks.ts` (Postgres-backed default rate limiter). Tests: `tests/unit/A17/`.
