# Security policy

## Reporting a vulnerability
Please do **not** open a public issue for a security problem (a way to run code on our
infrastructure, read secrets, forge a checker verdict, take over the desk, or credit a proof
to someone else).

Report it privately instead: on GitHub, open the **Security** tab of this repository and choose
**Report a vulnerability** (private vulnerability reporting is enabled). We aim to reply within
72 hours and will credit you once it is fixed, if you wish.

## Scope
- The site and its API (lefttosolve.com, `app/`, `worker/`, `lib/`).
- The proof checker and the merge pipeline (`tools/check.sh`, `tools/lint.py`,
  `tools/merger_*`, `.github/workflows/`).

A proof that the checker wrongly accepts (for example one that uses a forbidden axiom or proves
a weaker statement) is a security issue too: please report it the same way.

## Out of scope
Mathematical disagreements about whether a result is new or faithful: open a normal issue or
propose a verdict as described in VERIFY.md.
