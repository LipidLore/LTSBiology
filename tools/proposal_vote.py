#!/usr/bin/env python3
"""Community vote on problem proposals. Trusted stage: run from main by .github/workflows/proposals.yml.

It never checks out or runs pull request code: it reads the proposed file through the GitHub API (as a blob) and
validates it with tools/proposal_check.py from main.

A pull request titled "Problem proposal: ..." that adds exactly one file content/proposals/<id>.json is merged when
  - the file passes tools/proposal_check.py (schema, no HTML, not already listed, proposer = author);
  - at least APPROVALS reviewers approved the current head commit, each one qualified to vote (qualifies(), the same
    rule for tools/review_vote.py and tools/physics_review_vote.py) and not the author;
  - no reviewer qualified to object (qualifies(login, strict=False)) has a latest review that requests changes (an
    objection blocks until it is withdrawn or answered);
  - the pull request has been open at least MIN_OPEN_HOURS (time for objections);
  - it is not a draft and has no "proposal-hold" label (the maintainer's veto).
Each run updates one status comment on the pull request with the tally.

Physics proposals ("Physics proposal: ..." adding exactly one file content/physics/problems/<id>.json, checked with
tools/physics_check.py) go through the same vote, only when PHYSICS_PROPOSALS=1 (off by default, like the site's physics
section, NEXT_PUBLIC_PHYSICS=1).

Who may approve or confirm (qualifies(login), strict). A user account, not a bot, that is one of
  - listed in .github/trusted-reviewers (one login per line, kept by the maintainers: reviewers such as mathematicians
    who check results without submitting proofs);
  - a maintainer (write access), with an account at least MIN_ACCOUNT_DAYS old;
  - an established contributor: account at least MIN_ACCOUNT_DAYS old, with pull requests merged here on at least
    MIN_MERGED_DAYS different days (UTC), the first of them at least MIN_FIRST_MERGE_DAYS ago.
Who may object (qualifies(login, strict=False)): the same, except that one merged pull request here is enough for a
contributor (the rule before 1 Dec). A stricter rule must never make it easier to record or merge something over an
objection, and a fake objector can only delay an item, which a maintainer can still decide.
Why more than "one merged pull request" for a confirmation (1 Dec): with about 83k pull requests merged by automation,
one merged proof costs minutes, so one person could fill many old accounts with one merge each and outvote everyone (a
Sybil attack). Merges spread over several days, the first some days back, make each extra voter cost planning across
days instead of minutes. Anyone else a maintainer trusts goes in .github/trusted-reviewers.
The defaults (MIN_MERGED_DAYS 2, MIN_FIRST_MERGE_DAYS 3) fit a repository whose first merge was on 26 Nov 2026: higher
values would leave no contributor able to confirm or approve, and freeze the community vote. Raise them (for example
to 3 and 30) once the repository has merged for a few months and the regular reviewers meet the higher values: check
the "Not counted" lines of the open tallies first, or list those reviewers in .github/trusted-reviewers.

Env: GH_TOKEN, REPO (owner/name). Optional: DRY_RUN=1 (report only), APPROVALS, MIN_ACCOUNT_DAYS (60),
MIN_MERGED_DAYS (2), MIN_FIRST_MERGE_DAYS (3), MIN_OPEN_HOURS, PHYSICS_PROPOSALS=1.
"""
import base64
import datetime as dt
import json
import os
import subprocess
import sys
import time
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import proposal_check  # noqa: E402
import physics_check  # noqa: E402
import writeup_check  # noqa: E402

REPO = os.environ["REPO"]
DRY = os.environ.get("DRY_RUN") == "1"
APPROVALS = int(os.environ.get("APPROVALS", "3"))
MIN_ACCOUNT_DAYS = int(os.environ.get("MIN_ACCOUNT_DAYS", "60"))
# low while the repository is young (first merge 26 Nov 2026); raise them later, see the module docstring
MIN_MERGED_DAYS = int(os.environ.get("MIN_MERGED_DAYS", "2"))
MIN_FIRST_MERGE_DAYS = int(os.environ.get("MIN_FIRST_MERGE_DAYS", "3"))
TRUSTED_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".github", "trusted-reviewers")
MIN_OPEN_HOURS = int(os.environ.get("MIN_OPEN_HOURS", "48"))
PHYSICS = os.environ.get("PHYSICS_PROPOSALS") == "1"
MARK = "<!-- problem-proposal-tally -->"
LABEL = "problem-proposal"
HOLD = "proposal-hold"
NOW = dt.datetime.now(dt.timezone.utc)


def api(path, method="GET", fields=None, paginate=False):
    cmd = ["gh", "api", "-X", method, path, "-H", "Accept: application/vnd.github+json"]
    if paginate:
        cmd += ["--paginate", "--slurp"]
    inp = None
    if fields is not None:
        cmd += ["--input", "-"]
        inp = json.dumps(fields)
    r = subprocess.run(cmd, input=inp, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"{method} {path}: {r.stderr.strip()[:300]}")
    out = r.stdout.strip()
    if not out:
        return None
    data = json.loads(out)
    if paginate:  # --slurp: one array of pages, each a list
        return [x for page in data for x in page]
    return data


def ts(s):
    return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))


_qual = {}  # (login, strict) -> (ok, reason)
_hist = {}  # login -> merge_history(login)
_trusted = None


def trusted():
    """Lower-case logins listed in .github/trusted-reviewers (read from main's checkout; '#' starts a comment). An
    unreadable or missing file means nobody is listed."""
    global _trusted
    if _trusted is None:
        try:
            with open(TRUSTED_PATH, encoding="utf-8") as f:
                lines = f.read().splitlines()
        except OSError:
            lines = []
        _trusted = {x for x in (line.split("#", 1)[0].strip().lstrip("@").lower() for line in lines) if x}
    return _trusted


def merge_history(login):
    """(days, first): the distinct UTC days on which a pull request of `login` was merged here, and the first merge
    time (None when there is none). One search page of the 100 oldest is enough for nearly everyone; the 100 newest are
    read too only when there are more and the oldest fall on too few days (a batch of merges in one day). Cached per run."""
    if login in _hist:
        return _hist[login]
    q = urllib.parse.quote(f"repo:{REPO} is:pr is:merged author:{login}")
    days, first = set(), None
    for order in ("asc", "desc"):
        r = api(f"search/issues?q={q}&per_page=100&sort=created&order={order}") or {}
        items = r.get("items") or []
        for it in items:
            m = (it.get("pull_request") or {}).get("merged_at") or it.get("closed_at")
            if m:
                t = ts(m)
                days.add(t.date())
                first = t if first is None or t < first else first
        if r.get("total_count", 0) <= len(items) or len(days) >= MIN_MERGED_DAYS:
            break
    _hist[login] = (days, first)
    return days, first


def has_merged(login):
    """Whether `login` has at least one pull request merged here (one small search, or the merge history if read)."""
    if login in _hist:
        return _hist[login][1] is not None
    q = urllib.parse.quote(f"repo:{REPO} is:pr is:merged author:{login}")
    return api(f"search/issues?q={q}&per_page=1")["total_count"] > 0


def qualifies(login, strict=True):
    """(ok, reason) for a voter; cached per run. strict: the rule for an approval or a confirmation; strict=False: the
    lighter rule for an objection (one merged pull request is enough). The rules are in the module docstring."""
    key = (login, strict)
    if key in _qual:
        return _qual[key]
    res = (False, "unknown")
    try:
        u = api(f"users/{login}")
        if u.get("type") != "User":
            res = (False, "not a user account")
        elif login.lower() in trusted():
            res = (True, "trusted reviewer")
        elif (NOW - ts(u["created_at"])).days < MIN_ACCOUNT_DAYS:
            res = (False, f"account younger than {MIN_ACCOUNT_DAYS} days")
        else:
            perm = None
            try:
                perm = api(f"repos/{REPO}/collaborators/{login}/permission").get("permission")
            except RuntimeError:
                pass
            if perm in ("admin", "maintain", "write"):
                res = (True, "maintainer")
            elif not strict:
                res = ((True, "contributor") if has_merged(login)
                       else (False, "no merged contribution in this repository yet"))
            else:
                days, first = merge_history(login)
                if first is None:
                    res = (False, "no merged contribution in this repository yet")
                elif len(days) < MIN_MERGED_DAYS:
                    res = (False, f"pull requests merged here on {len(days)} of the {MIN_MERGED_DAYS} different days needed")
                elif (NOW - first).days < MIN_FIRST_MERGE_DAYS:
                    res = (False, f"first merged pull request here less than {MIN_FIRST_MERGE_DAYS} days ago")
                else:
                    res = (True, "contributor")
    except RuntimeError as e:
        res = (False, f"lookup failed ({e})")
    _qual[key] = res
    return res


def rule_text():
    """The voting rule in one sentence, for the tally comments (keep it in step with the module docstring)."""
    return (f"a GitHub account at least {MIN_ACCOUNT_DAYS} days old with pull requests merged here on at least "
            f"{MIN_MERGED_DAYS} different days, the first at least {MIN_FIRST_MERGE_DAYS} days ago, or a maintainer, "
            "or a reviewer listed in .github/trusted-reviewers (an objection counts already with one merged pull "
            "request here)")


def tally_comment(pr, body):
    if DRY:
        print(f"--- #{pr} comment ---\n{body}\n")
        return
    comments = api(f"repos/{REPO}/issues/{pr}/comments?per_page=100", paginate=True) or []
    mine = [c for c in comments if MARK in (c.get("body") or "") and c["user"]["login"] == "github-actions[bot]"]
    if mine:
        if mine[-1]["body"] != body:
            api(f"repos/{REPO}/issues/comments/{mine[-1]['id']}", "PATCH", {"body": body})
    else:
        api(f"repos/{REPO}/issues/{pr}/comments", "POST", {"body": body})


def process(num, kind="proposal"):
    """kind: 'proposal' (content/proposals/<id>.json), 'physics' (content/physics/problems/<id>.json) or 'writeup'
    (content/papers/<slug>.md), all with the same vote."""
    pr = api(f"repos/{REPO}/pulls/{num}")
    if pr["state"] != "open":
        return
    author = pr["user"]["login"]
    head = pr["head"]["sha"]
    labels = {l["name"] for l in pr.get("labels", [])}
    label = {"proposal": LABEL, "physics": "physics-proposal"}.get(kind, "writeup")
    if label not in labels and not DRY:
        try:
            api(f"repos/{REPO}/issues/{num}/labels", "POST", {"labels": [label]})
        except RuntimeError:
            pass
    lines, blockers = [], []
    files = api(f"repos/{REPO}/pulls/{num}/files?per_page=10") or []
    fname = None
    folder, ext = ("content/proposals/", ".json") if kind == "proposal" else ("content/papers/", ".md")
    if kind == "writeup" and len(files) == 1 and files[0]["status"] == "added" and files[0]["filename"].startswith(folder) \
            and files[0]["filename"].count("/") == 2 and files[0]["filename"].endswith(ext):
        fname = files[0]["filename"].split("/")[-1]
        blob = api(f"repos/{REPO}/git/blobs/{files[0]['sha']}")
        if blob.get("size", 0) > 100000:
            blockers.append("the file is larger than 100 KB")
        else:
            try:
                text = base64.b64decode(blob["content"]).decode("utf-8")
                blockers += [f"format: {e}" for e in writeup_check.check(text, fname, author, writeup_check.confirmed_results())]
            except Exception as e:
                blockers.append(f"the file could not be read ({str(e)[:120]})")
    elif kind == "writeup":
        blockers.append("the pull request must add exactly one new file `content/papers/<slug>.md` and change nothing else")
    elif kind == "physics":
        f0 = files[0] if len(files) == 1 else {}
        if not (f0.get("status") == "added" and f0.get("filename", "").startswith(physics_check.PR_FOLDER)
                and f0["filename"].count("/") == 3 and f0["filename"].endswith(".json")):
            blockers.append(f"the pull request must add exactly one new file `{physics_check.PR_FOLDER}<id>.json` and change nothing else")
        elif f0.get("changes", 0) > 400:
            blockers.append("the file is too long")
        else:
            fname = f0["filename"].split("/")[-1]
            blob = api(f"repos/{REPO}/git/blobs/{f0['sha']}")
            if blob.get("size", 0) > physics_check.MAX_BYTES:
                blockers.append(f"the file is larger than {physics_check.MAX_BYTES // 1000} KB")
            else:
                try:
                    obj = json.loads(base64.b64decode(blob["content"]).decode("utf-8"))
                    errs = physics_check.check(obj, fname, author, physics_check.known_catalogue(skip_file=fname))
                    blockers += [f"format: {e}" for e in errs]
                except Exception as e:
                    blockers.append(f"the file is not valid JSON ({str(e)[:120]})")
    elif len(files) != 1 or files[0]["status"] != "added" or not files[0]["filename"].startswith("content/proposals/") \
            or files[0]["filename"].count("/") != 2 or not files[0]["filename"].endswith(".json"):
        blockers.append("the pull request must add exactly one new file `content/proposals/<id>.json` and change nothing else")
    elif files[0].get("changes", 0) > 400:
        blockers.append("the file is too long")
    else:
        fname = files[0]["filename"].split("/")[-1]
        blob = api(f"repos/{REPO}/git/blobs/{files[0]['sha']}")
        if blob.get("size", 0) > 20000:
            blockers.append("the file is larger than 20 KB")
        else:
            try:
                obj = json.loads(base64.b64decode(blob["content"]).decode("utf-8"))
                errs = proposal_check.check(obj, fname, author, proposal_check.known_catalogue(skip_file=fname))
                blockers += [f"format: {e}" for e in errs]
            except Exception as e:
                blockers.append(f"the file is not valid JSON ({str(e)[:120]})")

    reviews = api(f"repos/{REPO}/pulls/{num}/reviews?per_page=100", paginate=True) or []
    latest = {}
    for r in reviews:
        if r["state"] in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED") and r.get("user"):
            latest[r["user"]["login"]] = r
    approvals, objections, ignored = [], [], []
    for login, r in sorted(latest.items()):
        if login.lower() == author.lower():
            continue
        # an objection needs only the lighter rule: a stricter rule must not let a contested item through
        ok, why = qualifies(login, strict=r["state"] != "CHANGES_REQUESTED")
        if not ok:
            ignored.append(f"@{login} ({why})")
            continue
        if r["state"] == "CHANGES_REQUESTED":
            objections.append(f"@{login}")
        elif r["state"] == "APPROVED":
            if r.get("commit_id") == head:
                approvals.append(f"@{login}")
            else:
                ignored.append(f"@{login} (approved an earlier version; approve the current one again)")

    hours = (NOW - ts(pr["created_at"])).total_seconds() / 3600
    if len(approvals) < APPROVALS:
        blockers.append(f"{len(approvals)} of {APPROVALS} approvals")
    if objections:
        blockers.append("changes requested by " + ", ".join(objections) + " (answer them, then they can approve)")
    if hours < MIN_OPEN_HOURS:
        blockers.append(f"open for {hours:.0f} h of the {MIN_OPEN_HOURS} h minimum (time for objections)")
    if pr.get("draft"):
        blockers.append("draft pull request")
    if HOLD in labels:
        blockers.append("on hold by a maintainer")

    lines.append(MARK)
    lines.append("**Community vote on this " + {"proposal": "problem proposal", "physics": "physics problem proposal"}.get(kind, "write-up") + "**\n")
    lines.append(f"- Approvals on the current version: {len(approvals)}/{APPROVALS}" + (f" ({', '.join(approvals)})" if approvals else ""))
    if objections:
        lines.append("- Changes requested: " + ", ".join(objections))
    if ignored:
        lines.append("- Not counted: " + "; ".join(ignored))
    lines.append("")
    lines.append(f"Who can vote: {rule_text()}, other than the author. Approve with GitHub's \"Review changes → Approve\" after checking that "
                 + ("the problem is genuinely open (see the references), stated precisely, and not already listed on lefttosolve.com. "
                    if kind == "proposal" else
                    "the problem is genuinely open (see the references), stated precisely, not already listed in the physics section, "
                    "and that its verification contract (`verify`) promises only what its check can establish "
                    "(https://lefttosolve.com/physics/verify). "
                    if kind == "physics" else
                    "the text states the result correctly, explains the Lean proof faithfully (every claim matches a lemma), credits "
                    "the solver and prior work, and is honestly labelled (status: ai-draft until a mathematician has checked it). ")
                 + "Request changes to object.")
    lines.append("")
    if blockers:
        lines.append("Not merged yet:\n" + "\n".join(f"- {b}" for b in blockers))
        tally_comment(num, "\n".join(lines))
        print(f"#{num}: waiting ({'; '.join(blockers)[:200]})")
        return
    lines.append("All conditions met: merging. It appears on the site after the next deploy.")
    tally_comment(num, "\n".join(lines))
    if DRY:
        print(f"#{num}: would merge")
        return
    api(f"repos/{REPO}/pulls/{num}/merge", "PUT", {"merge_method": "squash", "sha": head,
        "commit_title": (f"Add community problem {fname[:-5]} (#{num})" if kind == "proposal" else
                         f"Add physics problem {fname[:-5]} (#{num})" if kind == "physics" else f"Add write-up {fname[:-3]} (#{num})")})
    print(f"#{num}: merged")
    return True


def open_prs(phrase):
    """Every open pull request with the phrase in its title, all pages (one page of 50 silently left the rest out once
    more than 50 were open: 46 problem proposals on 30 Nov). A page that fails is retried, then the listing stops there
    with a message: the pull requests left are taken by the next pass."""
    q = urllib.parse.quote(f'repo:{REPO} is:pr is:open in:title "{phrase}"')
    out, seen = [], set()
    for page in range(1, 11):  # search answers at most 1,000 hits
        items = None
        for attempt in range(3):
            try:
                items = api(f"search/issues?q={q}&per_page=100&page={page}&sort=created&order=asc")["items"]
                break
            except Exception as e:  # secondary rate limit: wait, then retry
                print(f"search {phrase!r} page {page}: {e}")
                time.sleep(20 * (attempt + 1))
        if items is None:
            print(f"search {phrase!r}: stopped at page {page}, the rest waits for the next pass")
            break
        out += [i for i in items if i["number"] not in seen]
        seen.update(i["number"] for i in items)
        if len(items) < 100:
            break
    return out


def main():
    merged = 0
    todo = []
    kinds = [("problem proposal", "problem proposal", "proposal"), ("write-up", "write-up:", "writeup")]
    if PHYSICS:
        kinds.append(("physics proposal", "physics proposal:", "physics"))
    for phrase, prefix, kind in kinds:
        todo += [(it, kind) for it in open_prs(phrase) if it["title"].lower().startswith(prefix)]
    for it, kind in todo:
        try:
            merged += bool(process(it["number"], kind))
        except Exception as e:  # one bad pull request must not stop the others
            print(f"#{it['number']}: error {e}")
    if merged and not DRY:
        # Merges made with GITHUB_TOKEN do not trigger push workflows: start the deploy explicitly.
        try:
            api(f"repos/{REPO}/actions/workflows/deploy-cloudflare.yml/dispatches", "POST", {"ref": "main"})
        except RuntimeError as e:
            print(f"deploy dispatch failed: {e}")


if __name__ == "__main__":
    main()
