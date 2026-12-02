#!/usr/bin/env python3
"""The community vote (tools/proposal_vote.py) on physics proposals, against a mocked GitHub API. No network.
Run: python3 -I tests/test_physics_vote.py
Every proposal here is a clearly marked example (tests/physics_fixtures.json), not a physics problem."""
import base64
import contextlib
import io
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "tools"))
os.environ.update({"REPO": "owner/repo", "DRY_RUN": "1", "PHYSICS_PROPOSALS": "1"})
import proposal_vote as pv  # noqa: E402

FAIL = 0


def ok(cond, name):
    global FAIL
    print(("ok   " if cond else "FAIL ") + name)
    FAIL += not cond


fx = json.load(open(os.path.join(HERE, "physics_fixtures.json"), encoding="utf-8"))
GOOD = next(c["obj"] for c in fx["cases"] if c["name"] == "valid review proposal")
HEAD = "abc123"


def world(obj, files=None, reviews=None, created="2020-01-01T00:00:00Z", labels=(), newcomers=()):
    content = base64.b64encode(json.dumps(obj).encode()).decode()
    files = files if files is not None else [{"filename": f"content/physics/problems/{obj.get('id')}.json", "status": "added", "changes": 12, "sha": "blob1"}]
    reviews = reviews if reviews is not None else [
        {"state": "APPROVED", "user": {"login": u}, "commit_id": HEAD} for u in ("rev-a", "rev-b", "rev-c")]

    def api(path, method="GET", fields=None, paginate=False):
        if path.endswith("/pulls/7"):
            return {"state": "open", "user": {"login": GOOD["proposer"]}, "head": {"sha": HEAD}, "labels": [{"name": l} for l in labels],
                    "created_at": created, "draft": False}
        if "/pulls/7/files" in path:
            return files
        if "/git/blobs/" in path:
            return {"size": len(content), "content": content}
        if "/pulls/7/reviews" in path:
            return reviews
        if path.startswith("users/"):
            return {"type": "User", "created_at": "2015-01-01T00:00:00Z"}
        if "/collaborators/" in path:
            return {"permission": "read"}
        if path.startswith("search/issues"):
            if any(f"author%3A{u}&" in path for u in newcomers):
                # one merged pull request, today: enough to object, not to approve
                merged = pv.NOW.strftime("%Y-%m-%dT%H:%M:%SZ")
                return {"total_count": 1, "items": [{"pull_request": {"merged_at": merged}}]}
            # an established contributor: merges on three different days, long ago (tools/proposal_vote.py qualifies)
            return {"total_count": 3, "items": [{"pull_request": {"merged_at": f"2020-01-0{d}T12:00:00Z"}} for d in (1, 2, 3)]}
        raise AssertionError(f"unexpected call {method} {path}")
    return api


def run(api):
    pv.api = api
    pv._qual.clear()
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        pv.process(7, "physics")
    return out.getvalue()


o = run(world(GOOD))
ok("#7: would merge" in o and "physics problem proposal" in o, "a valid proposal with 3 approvals would be merged")
ok("verification contract" in o, "the tally asks reviewers to check the contract")
o = run(world(dict(GOOD, verify="none")))
ok("waiting" in o and "format: verify: one of" in o, "a proposal with no checkable contract is blocked by the format check")
o = run(world(GOOD, files=[{"filename": "content/proposals/x.json", "status": "added", "changes": 3, "sha": "b"}]))
ok("must add exactly one new file `content/physics/problems/<id>.json`" in o, "a file outside the physics folder is refused")
o = run(world(GOOD, files=[{"filename": f"content/physics/problems/{GOOD['id']}.json", "status": "modified", "changes": 3, "sha": "b"}]))
ok("must add exactly one new file" in o, "an edit of an existing problem does not go through the vote")
o = run(world(GOOD, reviews=[{"state": "APPROVED", "user": {"login": "rev-a"}, "commit_id": HEAD}]))
ok("1 of 3 approvals" in o, "approvals are counted")
o = run(world(GOOD, reviews=[{"state": "APPROVED", "user": {"login": u}, "commit_id": HEAD} for u in ("rev-a", "rev-b", "rev-c")]
              + [{"state": "CHANGES_REQUESTED", "user": {"login": "rev-d"}, "commit_id": HEAD}]))
ok("changes requested by @rev-d" in o, "one objection blocks")
o = run(world(GOOD, reviews=[{"state": "APPROVED", "user": {"login": u}, "commit_id": HEAD} for u in ("rev-a", "rev-b", "rev-c")]
              + [{"state": "CHANGES_REQUESTED", "user": {"login": "rev-d"}, "commit_id": HEAD}], newcomers=("rev-d",)))
ok("changes requested by @rev-d" in o and "would merge" not in o,
   "an objector with one merged pull request still blocks (the stricter rule is only for approvals)")
o = run(world(GOOD, reviews=[{"state": "APPROVED", "user": {"login": u}, "commit_id": HEAD} for u in ("rev-a", "rev-b", "rev-d")],
              newcomers=("rev-d",)))
ok("2 of 3 approvals" in o and "@rev-d (pull requests merged here on 1 of the" in o,
   "an approval needs merges on several days")
o = run(world(GOOD, labels=["proposal-hold"]))
ok("on hold by a maintainer" in o, "the maintainer's hold blocks")
o = run(world(GOOD, created="2099-01-01T00:00:00Z"))
ok("h minimum" in o, "the 48 hour minimum applies")
o = run(world(dict(GOOD, proposer="someone-else")))
ok("proposer must be the pull request's author" in o, "the proposer must be the author")

# off by default: without PHYSICS_PROPOSALS=1 the bot never looks for physics proposals
src = open(os.path.join(HERE, "..", "tools", "proposal_vote.py"), encoding="utf-8").read()
ok('PHYSICS = os.environ.get("PHYSICS_PROPOSALS") == "1"' in src and "if PHYSICS:" in src, "physics proposals are only processed with PHYSICS_PROPOSALS=1")

print(f"\n{'FAILED' if FAIL else 'all passed'} ({FAIL} failures)")
sys.exit(1 if FAIL else 0)
