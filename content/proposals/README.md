# Community problem proposals

One open problem per file: `content/proposals/<id>.json`. A proposal is merged only after a community vote
(`tools/proposal_vote.py`, run every 30 minutes by `.github/workflows/proposals.yml`). Full rules:
https://lefttosolve.com/propose

## How to propose
1. Check the problem is not already listed: search https://lefttosolve.com.
2. Add one file, for example `content/proposals/sum-free-subsets-of-z-mod-n.json`:

```json
{
  "id": "sum-free-subsets-of-z-mod-n",
  "title": "Short, precise title",
  "statement": "The exact problem, in markdown with $\\TeX$ math. Define every object and quantifier.",
  "why_open": "Where and when it was stated as open, and the latest known progress. Cite the most recent source you know.",
  "references": ["https://arxiv.org/abs/....", "https://mathoverflow.net/questions/..."],
  "fields": ["Combinatorics"],
  "authors": ["Who posed the problem"],
  "year": 1990,
  "proposer": "your-github-login"
}
```

3. Check it locally: `python3 -I tools/proposal_check.py content/proposals/<id>.json`
4. Open a pull request titled `Problem proposal: <title>` that adds only this file.

## The vote
The pull request is merged automatically when all of these hold:
- the file passes `tools/proposal_check.py` (format, no HTML, not already listed, `proposer` is the pull request author);
- 3 approvals of the current version, from reviewers other than the author, each with a GitHub account at least 60 days old and pull requests merged here on at least 2 different days, the first at least 3 days ago (or write access, or listed in `.github/trusted-reviewers`);
- no such reviewer requests changes (an objection blocks until it is withdrawn);
- it has been open at least 48 hours;
- it is not a draft and has no `proposal-hold` label (maintainer veto).

What reviewers check: the problem is genuinely open (the references say so, and nothing more recent solved it), it is
stated precisely, it is research mathematics rather than homework or a vague question, and it is not a duplicate.

Accepted problems appear on the site as "Community proposals", without a Lean statement yet. Writing one
(`statements/<id>.lean`, human-reviewed) makes the problem provable. Texts are published under CC BY-SA 4.0.
