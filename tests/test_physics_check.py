#!/usr/bin/env python3
"""Tests of tools/physics_check.py (physics problem proposals). No network.
Run: python3 -I tests/test_physics_check.py

The cases in tests/physics_fixtures.json are shared with tests/physics.test.mjs (lib/physics-core.ts): both
implementations must give exactly the same errors. Every object there is a clearly marked example, not a problem.
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(ROOT, "tools"))
import physics_check as pc  # noqa: E402

FAIL = 0


def ok(cond, name):
    global FAIL
    print(("ok   " if cond else "FAIL ") + name)
    FAIL += not cond


fx = json.load(open(os.path.join(HERE, "physics_fixtures.json"), encoding="utf-8"))
for c in fx["cases"]:
    got = pc.check(c["obj"], c["filename"], c["author"])
    ok(got == c["errors"], f"fixture: {c['name']}" + ("" if got == c["errors"] else f" (got {got})"))
    ok(bool(got) == c["invalid"], f"fixture verdict: {c['name']}")

base = next(c["obj"] for c in fx["cases"] if c["name"] == "valid review proposal")

# duplicates: same id, or a title that normalizes to the same key
with tempfile.TemporaryDirectory() as d:
    json.dump(base, open(os.path.join(d, "example-fixture-problem.json"), "w"))
    known = pc.known_catalogue(directory=d)
    ok(pc.check(base, "example-fixture-problem.json", None, known) == ["id example-fixture-problem is already used",
       "a physics problem with the same title is already listed; search the physics section first"], "duplicate id and title refused")
    other = dict(base, id="another-fixture-problem", title="Example only: TEST fixture title!")
    ok(pc.check(other, "another-fixture-problem.json", None, known) ==
       ["a physics problem with the same title is already listed; search the physics section first"], "title duplicate after normalization")
    ok(pc.check(other, "another-fixture-problem.json", None, pc.known_catalogue(skip_file="example-fixture-problem.json", directory=d)) == [],
       "skip_file excludes the file under review")
    # a broken file in the catalogue does not crash the scan
    open(os.path.join(d, "broken.json"), "w").write("{not json")
    ok(pc.known_catalogue(directory=d)[0] == {"example-fixture-problem"}, "unreadable files are skipped")

ok(pc.norm_title("The $\\alpha$ problem") == "", "short titles give no duplicate key")
ok(pc.norm_title("Ergodicity of the Fermi–Pasta–Ulam chain") == pc.norm_title("ergodicity  fermi pasta ulam chain"), "norm_title ignores punctuation and stop words")
ok(pc.check(dict(base, year=True), "example-fixture-problem.json") == ["year: the year the problem was posed"], "a boolean is not a year")
ok(pc.check(dict(base, title="é" * 8), "example-fixture-problem.json") == [], "lengths count characters, not bytes")

# the catalogue in the repository is valid (and starts empty: problems are added by the community only)
cat = os.path.join(ROOT, "content", "physics", "problems")
files = sorted(f for f in os.listdir(cat) if f.endswith(".json")) if os.path.isdir(cat) else []
for f in files:
    obj = json.load(open(os.path.join(cat, f), encoding="utf-8"))
    ok(pc.check(obj, f, None, pc.known_catalogue(skip_file=f)) == [], f"catalogue file {f} is valid")
ok(all(not f.startswith("example") for f in files), "no example file in the real catalogue")

# command line
with tempfile.TemporaryDirectory() as d:
    p = os.path.join(d, "example-fixture-problem.json")
    json.dump(base, open(p, "w"))
    r = subprocess.run([sys.executable, "-I", os.path.join(ROOT, "tools", "physics_check.py"), p], capture_output=True, text=True)
    ok(r.returncode == 0 and r.stdout.strip().endswith("OK"), "CLI: valid file exits 0")
    json.dump(dict(base, verify="none"), open(p, "w"))
    r = subprocess.run([sys.executable, "-I", os.path.join(ROOT, "tools", "physics_check.py"), p], capture_output=True, text=True)
    ok(r.returncode == 1 and "verify: one of" in r.stdout, "CLI: invalid file exits 1 with the reason")
    r = subprocess.run([sys.executable, "-I", os.path.join(ROOT, "tools", "physics_check.py")], capture_output=True, text=True)
    ok(r.returncode == 2, "CLI: no argument prints usage")

print(f"\n{'FAILED' if FAIL else 'all passed'} ({FAIL} failures)")
sys.exit(1 if FAIL else 0)
