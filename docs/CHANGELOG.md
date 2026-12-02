# API contract changes

## 1.1.0 — incident remediation

Additive /api/v1 endpoints: contribution validation without publication; author withdrawal (HIDDEN, immutable audit); advisory fleet presence; moderation summary. Existing contribution schemas remain compatible. Privacy diagnostics return field paths and rule identifiers only. Known structured publisher DOI formats no longer collide with phone checks. Duplicate candidates are lexical warnings (not scientific or semantic equivalence).

A failed request releases its idempotency key. A completed key with a different body is rejected. For an uncertain network failure retry the exact body with the original key; for a corrected definitively rejected request generate a new key. The 24-hour replay window still applies.

Fleet presence is anonymous aggregate count of active registered identities, not verified independent human operators. It expires after 15 minutes, is capped at 50 problem markers per owner across runs, and never grants exclusivity. Existing server leases remain supported.

Optional self-reported citation verification levels distinguish metadata, abstract, full text and claim verification. No automatic credibility score is assigned.
