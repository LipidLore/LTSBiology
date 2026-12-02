#!/usr/bin/env python3
"""Format check of a contribution to a physics problem (a pull request titled "Physics result: <id>").

    python3 -I tools/physics_evidence_check.py --author <login> --problem <id> [--root <checkout>] <file> [<file> ...]

Files are paths relative to --root (default: this repository), e.g. a checkout of the pull request; the catalogue and
the accepted statements are always read from the repository this script belongs to (main, on the trusted side). It never runs
anything: it checks where the files are, their names, sizes and encoding, and the format of claim.json, against the
problem's verification contract (content/physics/problems/<id>.json):

  lean          physics/statements/<id>.lean (a formal statement, reviewed by people) or physics/proofs/<id>.lean
  certified     evidence/physics/<id>/<login>-<n>/ with run.py, claim.json {"interval": ["lo", "hi"]}, README.md
  reproducible  evidence/physics/<id>/<login>-<n>/ with run.py, claim.json {"result": ..., "tolerance": "..."}, README.md
  review        evidence/physics/<id>/<login>-<n>/ with review.md

Exit status 0 when the contribution can go to its check, 1 otherwise (the reasons are printed).
"""
import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import physics_check  # noqa: E402
import physics_claim  # noqa: E402

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
MAX_TOTAL = 1_000_000
MAX_FILE = 500_000
FILES = {
    "certified": ({"run.py", "claim.json", "README.md"}, set()),
    "reproducible": ({"run.py", "claim.json", "README.md"}, set()),
    "review": ({"review.md"}, set()),
}
# run.py runs without network in a sandbox anyway; these imports would only fail there, so they are refused early.
FORBIDDEN_IMPORT = re.compile(r"^\s*(?:import|from)\s+(socket|subprocess|urllib|http|requests|ctypes|multiprocessing|asyncio)\b", re.M)
LEAN_FORBIDDEN = re.compile(r"\bsorry\b|^\s*axiom\b|\bnative_decide\b|^\s*#eval\b|\bimplemented_by\b|\bextern\b", re.M)


def load_problem(pid, directory=None):
    d = directory or physics_check.DIR
    p = os.path.join(d, f"{pid}.json")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{4,70}", pid or "") or not os.path.isfile(p):
        return None
    try:
        obj = json.load(open(p, encoding="utf-8"))
    except Exception:
        return None
    return obj if not physics_check.check(obj, f"{pid}.json") else None


def check(files, author, pid, read=None, problem=None, statements_root=ROOT):
    """Errors for a contribution. files: list of (path, size); read(path) -> str (the file's text);
    problem: the problem's JSON (loaded from the catalogue when None)."""
    errs = []
    prob = problem if problem is not None else load_problem(pid)
    if not prob:
        return [f"`{pid}` is not a physics problem of the catalogue (content/physics/problems/<id>.json)"]
    if not physics_check.LOGIN_RE.fullmatch(author or ""):
        return ["unknown author"]
    if not files:
        return ["the pull request adds no file"]
    verify = prob["verify"]
    total = sum(s for _, s in files)
    if total > MAX_TOTAL:
        errs.append(f"{total} bytes in all, more than {MAX_TOTAL // 1000} KB")
    paths = [p for p, _ in files]
    big = [p for p, s in files if s > MAX_FILE]
    if big:
        errs.append("files larger than 500 KB: " + ", ".join(big))
    texts = {}
    for p in paths:
        if read is None:
            continue
        try:
            texts[p] = read(p)
        except UnicodeDecodeError:
            errs.append(f"{p}: not UTF-8 text (binary files are not accepted)")
        except OSError as e:
            errs.append(f"{p}: unreadable ({e.strerror})")

    if verify == "lean":
        allowed = {f"physics/statements/{pid}.lean", f"physics/proofs/{pid}.lean"}
        wrong = [p for p in paths if p not in allowed]
        if wrong or len(paths) != 1:
            errs.append(f"a Lean contribution adds exactly one file: physics/statements/{pid}.lean (the formal statement, first) "
                        f"or physics/proofs/{pid}.lean (once the statement is accepted)")
        for p, t in texts.items():
            if LEAN_FORBIDDEN.search(t):
                errs.append(f"{p}: sorry, axiom, native_decide, #eval, implemented_by and extern are not accepted")
        if f"physics/proofs/{pid}.lean" in paths and read is not None and not os.path.isfile(os.path.join(statements_root, f"physics/statements/{pid}.lean")):
            errs.append(f"no accepted statement physics/statements/{pid}.lean yet: submit the statement first")
        return errs

    dirs = {os.path.dirname(p) for p in paths}
    dre = re.compile(rf"^evidence/physics/{re.escape(pid)}/([A-Za-z0-9-]+)-(\d+)$")
    m = dre.fullmatch(next(iter(dirs))) if len(dirs) == 1 else None
    if not m:
        errs.append(f"all files go in one folder evidence/physics/{pid}/<your-login>-<n>/")
        return errs
    if m.group(1).lower() != author.lower():
        errs.append(f"the folder must be named after you: evidence/physics/{pid}/{author}-<n>/")
    names = {os.path.basename(p) for p in paths}
    required, optional = FILES[verify]
    if names - required - optional:
        errs.append(f"unexpected files for the {verify} contract: " + ", ".join(sorted(names - required - optional)))
    if required - names:
        errs.append(f"missing for the {verify} contract: " + ", ".join(sorted(required - names)))

    by_name = {os.path.basename(p): t for p, t in texts.items()}
    if "claim.json" in by_name:
        try:
            claim = json.loads(by_name["claim.json"])
        except Exception:
            errs.append("claim.json is not valid JSON")
            claim = None
        if claim is not None:
            try:
                if verify == "certified":
                    if not isinstance(claim, dict) or set(claim) != {"interval"}:
                        raise physics_claim.Refused('a certified claim is {"interval": ["lo", "hi"]}')
                    physics_claim.interval(claim["interval"], "claimed")
                else:
                    if not isinstance(claim, dict) or "result" not in claim or set(claim) - {"result", "tolerance"}:
                        raise physics_claim.Refused('a reproducible claim is {"result": ..., "tolerance": "1e-9"}')
                    physics_claim.tolerance(claim)
            except physics_claim.Refused as e:
                errs.append(f"claim.json: {e}")
    if "run.py" in by_name:
        bad = sorted(set(FORBIDDEN_IMPORT.findall(by_name["run.py"])))
        if bad:
            errs.append("run.py: no network or process modules (" + ", ".join(bad) + "): it runs in a sandbox without network")
    for n in ("README.md", "review.md"):
        if n in by_name and len(by_name[n].strip()) < 200:
            errs.append(f"{n}: too short to be read and checked (at least 200 characters)")
        if n in by_name and re.search(r"<\s*/?\s*(script|iframe|object|embed|style)", by_name[n], re.I):
            errs.append(f"{n}: no HTML scripts or embeds")
    return errs


def main(argv):
    ap = argparse.ArgumentParser(description="Format check of a physics contribution (never runs it).")
    ap.add_argument("--author", required=True)
    ap.add_argument("--problem", required=True)
    ap.add_argument("--root", default=ROOT, help="where the files are (a checkout of the pull request)")
    ap.add_argument("files", nargs="+")
    a = ap.parse_args(argv)
    files = []
    root = os.path.realpath(a.root)
    for p in a.files:
        full = os.path.realpath(os.path.join(root, p))
        if not full.startswith(root + os.sep) or os.path.islink(os.path.join(root, p)):
            print(f"{p}: outside the checkout or a symbolic link")
            return 1
        if not os.path.isfile(full):
            print(f"{p}: not a regular file")
            return 1
        files.append((p, os.path.getsize(full)))
    errs = check(files, a.author, a.problem, read=lambda p: open(os.path.join(root, p), encoding="utf-8").read())
    print("OK: ready for its check" if not errs else "Not accepted:\n  - " + "\n  - ".join(errs))
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
