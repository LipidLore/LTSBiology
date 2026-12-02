#!/usr/bin/env python3
"""Differential test: tools/physics_check.py (the vote) and lib/physics-core.ts (the proposal form in the browser) must
give exactly the same errors on any proposal, not only on the shared fixtures. Generates a few thousand mutated
proposals from the valid fixtures (fixed seed, tricky characters: Unicode spaces, case-folding look-alikes, astral
characters, final newlines, floats) and compares both. Needs node 22.6+ (CI has it). No network.
Run: python3 -I tests/test_physics_parity.py [count] [seed]
"""
import json
import os
import random
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "tools"))
import physics_check as pc  # noqa: E402

COUNT = int(sys.argv[1]) if len(sys.argv) > 1 else 3000
rnd = random.Random(int(sys.argv[2]) if len(sys.argv) > 2 else 20261129)
ALPHA = list("aZ09-_ .:/<>!\\$`'\"()[]&#%\n\t\r\x0b\x0c") + [
    "\x1c", "\x85", "\xa0", " ", " ", "​", " ", "　", "﻿", "ſ", "ı", "K",
    "\xe9", "\U0001d538", "javascript:", "data:", "\\input", "\\def", "<s", "https://", "example.org"]
LIMITS = pc.LIMITS


def rs(n):
    return "".join(rnd.choice(ALPHA) for _ in range(n))


def mutate(o):
    o = json.loads(json.dumps(o))
    k = rnd.choice(list(o) + ["year", "authors", "quantity", "unknown"])
    if k == "references":
        o[k] = [rnd.choice(["https://example.org/", "https://a.bc", "https://x.org/p", "http://x.org/"]) + rs(rnd.randint(0, 8))
                for _ in range(rnd.randint(0, 3))]
    elif k == "authors":
        o[k] = [rs(rnd.randint(0, 90)) for _ in range(rnd.randint(0, 2))]
    elif k == "year":
        o[k] = rnd.choice([2000, 2000.0, 2000.5, True, "2000", 1599, 2101, None, 1e3])
    elif k in LIMITS:
        lo = LIMITS[k][0]
        text = o.get(k) if isinstance(o.get(k), str) else "x" * lo
        o[k] = rs(rnd.randint(0, 4)) + text[:rnd.randint(max(lo - 3, 0), lo + 3)] + rs(rnd.randint(0, 4))
    elif k in ("id", "proposer"):
        o[k] = (o[k] + rs(rnd.randint(0, 2))) if rnd.random() < 0.5 else rs(rnd.randint(3, 10))
    elif k == "fields":
        o[k] = rnd.choice([["Cosmology"], ["Cosmology", "Cosmology"], ["cosmology"], [], ["Cosmology ", "Astrophysics"], "Cosmology"])
    elif k == "verify":
        o[k] = rnd.choice(["lean", "certified", "reproducible", "review", "none", "Lean"])
    else:
        o[k] = 1
    return o


fx = json.load(open(os.path.join(HERE, "physics_fixtures.json"), encoding="utf-8"))
valid = [c["obj"] for c in fx["cases"] if not c["invalid"]]
cases = []
for _ in range(COUNT):
    o = rnd.choice(valid)
    for _ in range(rnd.randint(1, 3)):
        o = mutate(o)
    pid = o.get("id") if isinstance(o.get("id"), str) else "x"
    cases.append({"filename": f"{pid}.json", "author": rnd.choice([None, "fixture-user", "Fixture-User", "someone-else"]), "obj": o})

r = subprocess.run(["node", "--experimental-strip-types", "--no-warnings", os.path.join(HERE, "physics_parity.mjs")],
                   input=json.dumps(cases), capture_output=True, text=True, timeout=300)
if r.returncode != 0:
    print("FAIL node helper:", r.stderr[-2000:])
    sys.exit(1)
ts = json.loads(r.stdout)
diffs = [(c, pc.check(c["obj"], c["filename"], c["author"]), t) for c, t in zip(cases, ts) if pc.check(c["obj"], c["filename"], c["author"]) != t]
for c, py, t in diffs[:5]:
    print("FAIL", json.dumps(c, ensure_ascii=True)[:500], "\n  python:", py, "\n  typescript:", t)
invalid = sum(bool(t) for t in ts)
print(f"{len(cases)} generated proposals ({len(cases) - invalid} valid, {invalid} invalid): {len(diffs)} disagreements")
sys.exit(1 if diffs or len(ts) != len(cases) else 0)
