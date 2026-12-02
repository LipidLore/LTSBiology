#!/usr/bin/env python3
"""Check a write-up (content/papers/<slug>.md) before the community vote. Used by tools/proposal_vote.py (trusted,
from main) and locally:  python3 -I tools/writeup_check.py content/papers/<slug>.md

A write-up is Markdown with a front matter:
    ---
    title: <title>
    date: YYYY-MM-DD
    summary: <one or two sentences>
    author: <names of the people who wrote the text; "AI draft (<agent>, <model>)" for a machine draft>
    problem: <catalogue id of the solved problem>
    status: ai-draft | human
    submitted_by: <GitHub login of the pull request author>
    ---
It is only data: the site renders it with its own Markdown renderer, which escapes everything (no HTML).
"""
import json
import os
import re
import sys

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
REQUIRED = ("title", "date", "summary", "author", "problem", "status", "submitted_by")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{2,80}$")
HTML_RE = re.compile(r"<\s*/?\s*[a-zA-Z!]|javascript:|data:", re.I)


def confirmed_results():
    r = json.load(open(os.path.join(ROOT, "content", "open_review.json"), encoding="utf-8"))
    return {k for k, v in r.get("confirmed", {}).items() if not v.get("routine")}


def check(text, filename, author=None, results=None):
    errs = []
    slug = filename[:-3] if filename.endswith(".md") else ""
    if not SLUG_RE.match(slug):
        errs.append("file name: content/papers/<slug>.md, slug of lowercase letters, digits and hyphens")
    m = re.match(r"^---\n([\s\S]*?)\n---\n([\s\S]*)$", text)
    if not m:
        return errs + ["the file must start with a front matter between two lines of ---"]
    meta = {}
    for line in m.group(1).split("\n"):
        if ":" in line:
            k, v = line.split(":", 1)
            meta[k.strip()] = v.strip()
    body = m.group(2)
    missing = [k for k in REQUIRED if not meta.get(k)]
    if missing:
        errs.append("front matter: missing " + ", ".join(missing))
    if meta.get("status") and meta["status"] not in ("ai-draft", "human"):
        errs.append("status: ai-draft or human")
    if meta.get("date") and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", meta["date"]):
        errs.append("date: YYYY-MM-DD")
    for k in ("title", "summary", "author"):
        if len(meta.get(k, "")) > 300:
            errs.append(f"{k}: at most 300 characters")
    if author is not None and meta.get("submitted_by", "").lower() != author.lower():
        errs.append(f"submitted_by must be the pull request author (@{author})")
    if results is not None and meta.get("problem") and meta["problem"] not in results:
        errs.append("problem: must be a result listed on lefttosolve.com/papers/wanted (proof accepted and statement confirmed)")
    if meta.get("status") == "ai-draft" and "ai draft" not in meta.get("author", "").lower():
        errs.append('author: an AI draft says so, e.g. "AI draft (Claude Code, <model>)"')
    if HTML_RE.search(text):
        errs.append("no HTML, javascript: or data: links; Markdown and $math$ only")
    if not (1500 <= len(body) <= 80000):
        errs.append("body: 1,500 to 80,000 characters")
    if "proofs/" not in body and "lean" not in body.lower():
        errs.append("body: point to the Lean proof (proofs/<id>.lean) the text explains")
    return errs


if __name__ == "__main__":
    res = confirmed_results()
    bad = 0
    for p in sys.argv[1:]:
        e = check(open(p, encoding="utf-8").read(), os.path.basename(p), None, res)
        print(f"{p}: " + ("OK" if not e else "\n  - " + "\n  - ".join(e)))
        bad += bool(e)
    sys.exit(1 if bad else 0)
