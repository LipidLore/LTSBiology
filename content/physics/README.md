# Physics problems (community catalogue)

The physics section of Left to Solve lists only problems proposed by community members and accepted by a community
vote. It starts empty: nobody adds problems on the community's behalf.

- `problems/<id>.json`: one accepted problem per file. Format and rules: `tools/physics_check.py`,
  the page /physics/propose on the site, and `lib/physics-core.ts` (the same rules, used by the site's form).
- `results.json`: checked contributions (Lean proofs, certified or reproducible computations, reviewed arguments).
- `reviews.json`: confirmed community findings about a listed problem (settled elsewhere, mis-stated, not checkable).

## How to propose
1. Search the physics section first: duplicates are refused.
2. Add one file `content/physics/problems/<id>.json` (template on /physics/propose, which can also fill it in for you).
3. Check it: `python3 -I tools/physics_check.py content/physics/problems/<id>.json`
4. Open a pull request titled `Physics proposal: <title>` that adds only this file.

The vote is the same as for mathematics proposals (`tools/proposal_vote.py`): 3 approvals of the current version from
established contributors other than the author, no objection, 48 hours open, no `proposal-hold` label.
Reviewers also check the verification contract (`verify`): it must promise only what the named check can establish.
