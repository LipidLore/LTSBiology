#!/usr/bin/env python3
"""Tests of tools/physics_claim.py (claims vs output, exact arithmetic) and tools/physics_evidence_check.py (format of a
physics contribution). No network; nothing is executed. Run: python3 -I tests/test_physics_evidence.py
Problems here are clearly marked examples (tests/physics_fixtures.json)."""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "tools"))
import physics_claim as pc  # noqa: E402
import physics_evidence_check as ev  # noqa: E402

FAIL = 0


def ok(cond, name):
    global FAIL
    print(("ok   " if cond else "FAIL ") + name)
    FAIL += not cond


def cmp(claim, out):
    return pc.compare(claim, out)


# certified: exact containment
ok(cmp({"interval": ["1/4", "1/2"]}, 'log\n{"interval": ["1/3", "0.34"]}\n')[0], "certified: inside")
ok(cmp({"interval": ["1/3", "1/3"]}, '["1/3", "1/3"]')[0], "certified: a point interval, list output")
r = cmp({"interval": ["0.3334", "0.34"]}, '{"interval": ["1/3", "0.34"]}')
ok(not r[0] and r[1].startswith("not contained"), "certified: 1/3 < 0.3334 exactly, not contained")
r = cmp({"interval": [0.25, "1/2"]}, '{"interval": ["1/3", "0.34"]}')
ok(not r[0] and "floats are not trusted" in r[1], "certified: float endpoints in the claim refused")
r = cmp({"interval": ["1/4", "1/2"]}, '{"interval": [0.3, 0.4]}')
ok(not r[0] and "not a string" in r[1], "certified: float endpoints in the output refused")
r = cmp({"interval": ["1/2", "1/4"]}, '{"interval": ["1/3", "0.34"]}')
ok(not r[0] and "lo > hi" in r[1], "certified: reversed interval refused")
r = cmp({"interval": ["1/4", "1e5000"]}, '{"interval": ["1/3", "0.34"]}')
ok(not r[0] and "exponent" in r[1], "certified: huge exponents refused (no denial of service)")
r = cmp({"interval": ["1.5/2", "1"]}, '{"interval": ["1/3", "0.34"]}')
ok(not r[0], "certified: mixed decimal fraction refused")
r = cmp({"interval": ["1/0", "1"]}, '["1/3", "1/2"]')
ok(not r[0] and "refused" in r[1], "certified: division by zero refused")
r = cmp({"interval": ["0", "1"], "extra": 1}, '["0", "1"]')
ok(not r[0], "certified: extra keys refused")
# reproducible
ok(cmp({"result": {"e": -0.4431, "n": 3}, "tolerance": "1e-6"}, '{"e": -0.44310000001, "n": 3}') == (True, "reproduced"), "reproducible: within tolerance")
r = cmp({"result": {"e": -0.4431}, "tolerance": "1e-6"}, '{"e": -0.4432}')
ok(not r[0] and r[1].startswith("mismatch"), "reproducible: outside tolerance")
ok(not cmp({"result": [1, 2]}, "[1, 2, 3]")[0], "reproducible: lengths must match")
ok(not cmp({"result": True}, "1")[0], "reproducible: true is not 1")
ok(not cmp({"result": 1.0}, "NaN")[0], "reproducible: NaN refused")
ok(not cmp({"result": 1, "tolerance": 0.5}, "1")[0], "reproducible: tolerance must be a string")
ok(not cmp({"result": 1, "tolerance": "0.5"}, "1")[0], "reproducible: tolerance at most 0.1")
ok(not cmp({"result": 1}, "")[0], "no output")
ok(not cmp({"result": 1}, "not json")[0], "last line must be JSON")
ok(not cmp({"result": 1, "interval": ["0", "1"]}, "1")[0], "a claim is one kind or the other")
r = cmp({"result": 1.0}, "1" + "0" * 400)
ok(not r[0] and r[1].startswith("mismatch"), "reproducible: an integer beyond the float range is a mismatch, not a crash")
ok(cmp({"result": 10 ** 400}, "1" + "0" * 400)[0], "reproducible: the same huge integer matches exactly")

# evidence format
fx = json.load(open(os.path.join(HERE, "physics_fixtures.json"), encoding="utf-8"))
REVIEW = next(c["obj"] for c in fx["cases"] if c["name"] == "valid review proposal")
CERT = next(c["obj"] for c in fx["cases"] if c["name"] == "valid certified proposal with quantity")
LEAN = dict(REVIEW, verify="lean")
pid = REVIEW["id"]
D = f"evidence/physics/{pid}/alice-1"
README = "EXAMPLE ONLY. " + "x" * 220


def files(d):
    return [(p, len(t.encode())) for p, t in d.items()], (lambda p: d[p])


f, rd = files({f"{D}/run.py": "import math\nprint('{\"interval\": [\"0\", \"1\"]}')\n", f"{D}/claim.json": '{"interval": ["0", "1"]}', f"{D}/README.md": README})
ok(ev.check(f, "alice", pid, rd, CERT) == [], "certified: a complete contribution passes")
ok(any("named after you" in e for e in ev.check(f, "bob", pid, rd, CERT)), "certified: the folder carries the author's login")
f2, rd2 = files({f"{D}/run.py": "import socket\n", f"{D}/claim.json": '{"interval": [0, 1]}', f"{D}/README.md": "short"})
e = ev.check(f2, "alice", pid, rd2, CERT)
ok(any("socket" in x for x in e) and any("claim.json" in x for x in e) and any("too short" in x for x in e), "certified: network import, float claim and short README refused")
f3, rd3 = files({f"{D}/run.py": "print(1)", f"{D}/claim.json": '{"result": 1}', f"{D}/README.md": README, f"{D}/data.bin": "x"})
e = ev.check(f3, "alice", pid, rd3, dict(CERT, verify="reproducible"))
ok(any("unexpected files" in x for x in e) and not any("claim.json" in x for x in e), "reproducible: extra files refused, result claim accepted")
f4, rd4 = files({f"{D}/review.md": README})
ok(ev.check(f4, "alice", pid, rd4, REVIEW) == [], "review: review.md passes")
f5, rd5 = files({f"evidence/physics/{pid}/alice-1/review.md": README, f"evidence/physics/{pid}/alice-2/review.md": README})
ok(any("one folder" in x for x in ev.check(f5, "alice", pid, rd5, REVIEW)), "review: one folder per contribution")
f6, rd6 = files({f"evidence/physics/other-problem/alice-1/review.md": README})
ok(any("one folder" in x for x in ev.check(f6, "alice", pid, rd6, REVIEW)), "files of another problem refused")
ok(any("500 KB" in x for x in ev.check([(f"{D}/review.md", 600_000)], "alice", pid, None, REVIEW)), "size limit per file")
f7, rd7 = files({f"physics/statements/{pid}.lean": "theorem t : True := trivial\n"})
ok(ev.check(f7, "alice", pid, rd7, LEAN) == [], "lean: a statement file passes")
f8, rd8 = files({f"physics/proofs/{pid}.lean": "theorem t : True := by sorry\n"})
e = ev.check(f8, "alice", pid, rd8, LEAN)
ok(any("sorry" in x for x in e) and any("statement first" in x for x in e), "lean: sorry refused; proof needs an accepted statement")
ok(any("exactly one file" in x for x in ev.check(f4, "alice", pid, rd4, LEAN)), "lean: evidence folder refused for a Lean contract")
ok(ev.check(f4, "alice", "no-such-problem-xyz", rd4) != [], "unknown problem refused")

# recording a checked contribution (tools/physics_record.py)
import tempfile  # noqa: E402
import physics_record as rec  # noqa: E402
with tempfile.TemporaryDirectory() as d:
    for obj in (CERT, dict(REVIEW, id="example-fixture-lean", verify="lean")):
        json.dump(obj, open(os.path.join(d, obj["id"] + ".json"), "w"))
    new, err = rec.record({"results": []}, pid, 5, "certified", ["alice"], "EXAMPLE ONLY: bound", True, "2026-01-01", d)
    ok(err is None and new["results"][0]["verify"] == "certified" and new["results"][0]["signed_off"], "record: a certified result")
    _, err = rec.record({"results": []}, pid, 5, "proved", ["alice"], "EXAMPLE ONLY: bound", False, None, d)
    ok(err and "allows only" in err, "record: an outcome the contract does not allow is refused")
    _, err = rec.record(new, pid, 5, "certified", ["alice"], "EXAMPLE ONLY: bound", False, None, d)
    ok(err and "already recorded" in err, "record: no duplicate")
    _, err = rec.record({"results": []}, "example-fixture-lean", 6, "proved", ["bob"], "EXAMPLE ONLY: proof", True, None, d)
    ok(err is None, "record: a signed-off Lean proof")
    _, err = rec.record({"results": []}, "nope-nope", 6, "proved", ["bob"], "x x x x x", False, None, d)
    ok(err is not None, "record: unknown problem")
    _, err = rec.record({"results": []}, pid, 7, "certified", ["bad login!"], "EXAMPLE ONLY: bound", False, None, d)
    ok(err is not None, "record: logins checked")

# the untrusted check workflow: pull_request only, read-only, no secrets, off by default, contribution data only via env
wf = open(os.path.join(HERE, "..", ".github", "workflows", "physics-check.yml"), encoding="utf-8").read()
ok("pull_request_target" not in wf.replace("never pull_request_target", ""), "workflow: never pull_request_target")
ok("secrets." not in wf, "workflow: uses no secret")
ok("permissions:\n  contents: read\n  pull-requests: read\n" in wf and "write" not in wf.split("jobs:")[0], "workflow: read-only token")
ok("vars.PHYSICS_CHECKS == '1'" in wf.split("runs-on:")[0], "workflow: the job is off unless PHYSICS_CHECKS=1")
ok(wf.count("actions/checkout@") == wf.count("persist-credentials: false") == 2, "workflow: checkouts keep no credentials")
ok("ref: main, path: base" in wf and "base/tools/physics_evidence_check.py" in wf and "base/tools/physics_run.sh" in wf,
   "workflow: the checks run from main, never from the pull request")
import re as _re
expr_lines = [l for l in wf.splitlines() if "${{" in l]
ok(all(_re.match(r"^\s*([A-Z_]+|run-name|group|if):", l) for l in expr_lines),
   "workflow: expressions only in env/if/names, never inside a run script")
ok(wf.count("::stop-commands::") == 3, "workflow: contribution output printed with workflow commands stopped")

print(f"\n{'FAILED' if FAIL else 'all passed'} ({FAIL} failures)")
sys.exit(1 if FAIL else 0)
