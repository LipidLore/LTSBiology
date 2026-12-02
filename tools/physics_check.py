#!/usr/bin/env python3
"""Check a community physics problem proposal (content/physics/problems/<id>.json).

Used by tools/proposal_vote.py (trusted, from main; kind "physics") and by anyone locally:
    python3 -I tools/physics_check.py content/physics/problems/my-problem.json

The same rules are in lib/physics-core.ts (checkProposal), which the site's proposal form runs in the browser;
tests/physics_fixtures.json holds the cases both must agree on (tests/test_physics_check.py, tests/physics.test.mjs).

A proposal is data only: it is never executed, rendered as HTML or compiled. Every problem carries a verification
contract `verify` saying how a contribution can be checked:
  lean          a Lean 4 proof of a formal statement (written and reviewed first)
  certified     a program printing an interval enclosure, compared in exact rational arithmetic, read by a person
  reproducible  a program re-run in a sandbox and compared within a tolerance (reproduced, not true)
  review        a written argument read by independent reviewers (reviewed, never solved)
A question that no submission could settle (it needs new experiments, concerns one sample, or is too vague) is not
listed: there is no `none` contract.
"""
import json
import os
import re
import sys
import unicodedata

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
DIR = os.path.join(ROOT, "content", "physics", "problems")

FIELDS = [
    "Classical Mechanics", "Fluid Dynamics", "Electromagnetism & Optics", "Statistical Mechanics", "Thermodynamics",
    "Condensed Matter", "Quantum Mechanics", "Quantum Information", "Quantum Field Theory", "Particle Physics",
    "Nuclear Physics", "Atomic & Molecular", "General Relativity", "Cosmology", "Astrophysics", "Plasma Physics",
    "Nonlinear Dynamics & Chaos", "Mathematical Physics", "Quantum Gravity", "Soft Matter & Biophysics", "Computational Physics",
]
VERIFY = ["lean", "certified", "reproducible", "review"]
KEYS_REQUIRED = ["id", "title", "statement", "why_open", "references", "fields", "verify", "verify_note", "proposer"]
KEYS_OPTIONAL = ["quantity", "authors", "year"]
LIMITS = {"title": (8, 160), "statement": (80, 8000), "why_open": (40, 3000), "verify_note": (30, 600), "quantity": (10, 600)}
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{4,70}$")
# The patterns are written so that Python's re and JavaScript's RegExp (lib/physics-core.ts, no "u" flag) agree on every
# string: always matched with fullmatch (Python's "$" also matches before a final newline), ASCII-only case folding and
# word boundaries for BAD_RE (re.A), an explicit list of whitespace (the two engines' "\s" and strip() differ).
URL_RE = re.compile(r"^https://[A-Za-z0-9.-]+\.[A-Za-z]{2,}(/[^\x00-\x20\x7f-\x9f\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff<>\"'()\[\]`]*)?$")
LOGIN_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$")
BAD_RE = re.compile(r"<[\t\n\v\f\r ]*/?[\t\n\v\f\r ]*[a-zA-Z!]|javascript:|data:|\\(?:href|url|includegraphics|input|include|write|def|catcode)\b", re.I | re.A)
# what JavaScript's String.prototype.trim() removes (lengths are measured on the trimmed text, as in the form)
JS_WS = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
MAX_BYTES = 20000
PR_FOLDER = "content/physics/problems/"


def norm_title(t):
    """Title key for duplicate detection ('' when too short to compare); same as lib/physics-core.ts normTitle."""
    t = unicodedata.normalize("NFKD", t).encode("ascii", "ignore").decode().lower()
    t = re.sub(r"\$[^$]*\$", " ", t)
    t = re.sub(r"\b(the|a|an|conjecture|problem|question|on|of|is|it|true|that)\b", " ", t)
    t = re.sub(r"[^a-z0-9]+", "", t)
    return t if len(t) >= 8 else ""


def known_catalogue(skip_file=None, directory=None):
    """Ids and normalized titles of the physics problems already listed."""
    ids, titles = set(), set()
    d = directory or DIR
    if os.path.isdir(d):
        for f in sorted(os.listdir(d)):
            if not f.endswith(".json") or f == skip_file:
                continue
            try:
                p = json.load(open(os.path.join(d, f), encoding="utf-8"))
            except Exception:
                continue
            if isinstance(p, dict):
                ids.add(p.get("id", f[:-5]))
                n = norm_title(p.get("title") or "") if isinstance(p.get("title"), str) else ""
                if n:
                    titles.add(n)
    return ids, titles


def is_int(v):
    """An integer as JavaScript sees it: 2000 or 2000.0 (JSON.parse cannot tell them apart), never a boolean."""
    return (isinstance(v, int) and not isinstance(v, bool)) or (isinstance(v, float) and v.is_integer())


def check(obj, filename, author=None, known=None):
    """Return the list of format errors (empty when the proposal can go to the vote)."""
    errs = []
    if not isinstance(obj, dict):
        return ["the file must hold one JSON object"]
    missing = [k for k in KEYS_REQUIRED if k not in obj]
    unknown = [k for k in obj if k not in KEYS_REQUIRED and k not in KEYS_OPTIONAL]
    if missing:
        errs.append("missing keys: " + ", ".join(sorted(missing)))
    if unknown:
        errs.append("unknown keys: " + ", ".join(sorted(unknown)))
    if errs:
        return errs
    pid = obj["id"]
    if not isinstance(pid, str) or not ID_RE.fullmatch(pid):
        errs.append("id: 5 to 71 characters, lowercase letters, digits and hyphens")
    elif filename is not None and filename != f"{pid}.json":
        errs.append(f"the file must be named content/physics/problems/{pid}.json")

    def text(k):
        v = obj[k]
        lo, hi = LIMITS[k]
        if not isinstance(v, str) or not (lo <= len(v.strip(JS_WS)) <= hi):
            errs.append(f"{k}: text of {lo} to {hi} characters")
            return ""
        if BAD_RE.search(v):
            errs.append(f"{k}: no HTML, links or TeX file commands; use markdown and math only")
        return v

    title = text("title")
    text("statement")
    text("why_open")
    text("verify_note")
    refs = obj["references"]
    if not isinstance(refs, list) or not (1 <= len(refs) <= 10) or not all(isinstance(u, str) and len(u) <= 400 and URL_RE.fullmatch(u) for u in refs):
        errs.append("references: 1 to 10 https links (the paper, review or forum post where the problem is stated as open)")
    fields = obj["fields"]
    if not isinstance(fields, list) or not (1 <= len(fields) <= 3) or not all(isinstance(f, str) and f in FIELDS for f in fields) \
            or len(set(fields)) != len(fields):
        errs.append("fields: 1 to 3 different fields of " + ", ".join(sorted(FIELDS)))
    v = obj["verify"]
    if not isinstance(v, str) or v not in VERIFY:
        errs.append(f"verify: one of {', '.join(VERIFY)} (problems that no submission here could settle are not listed)")
    elif v in ("certified", "reproducible"):
        if "quantity" not in obj:
            errs.append(f"quantity: required when verify is {v} (the exact quantity to compute, with its definition, conventions and units)")
        else:
            text("quantity")
    elif "quantity" in obj:
        errs.append("quantity: only for the certified and reproducible contracts")
    prop = obj["proposer"]
    if not isinstance(prop, str) or not LOGIN_RE.fullmatch(prop):
        errs.append("proposer: your GitHub login")
    elif author and prop.lower() != author.lower():
        errs.append(f"proposer must be the pull request's author (@{author})")
    if "authors" in obj:
        a = obj["authors"]
        if not isinstance(a, list) or len(a) > 10 or not all(isinstance(x, str) and 1 <= len(x) <= 80 and not BAD_RE.search(x) for x in a):
            errs.append("authors: up to 10 names of the people who posed the problem")
    if "year" in obj and (not is_int(obj["year"]) or not (1600 <= obj["year"] <= 2100)):
        errs.append("year: the year the problem was posed")
    if known and not errs:
        ids, titles = known
        if pid in ids:
            errs.append(f"id {pid} is already used")
        if norm_title(title) and norm_title(title) in titles:
            errs.append("a physics problem with the same title is already listed; search the physics section first")
    return errs


def main(paths):
    if not paths:
        print(__doc__.strip().splitlines()[0])
        print("usage: python3 -I tools/physics_check.py content/physics/problems/<id>.json ...")
        return 2
    bad = 0
    for p in paths:
        name = os.path.basename(p)
        try:
            if os.path.getsize(p) > MAX_BYTES:
                print(f"{p}: larger than {MAX_BYTES // 1000} KB")
                bad += 1
                continue
            obj = json.load(open(p, encoding="utf-8"))
        except Exception as e:
            print(f"{p}: not valid JSON ({e})")
            bad += 1
            continue
        errs = check(obj, name, None, known_catalogue(skip_file=name))
        print(f"{p}: " + ("OK" if not errs else "\n  - " + "\n  - ".join(errs)))
        bad += bool(errs)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
