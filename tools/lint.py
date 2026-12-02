#!/usr/bin/env python3
"""Static gate for a submitted file, run BEFORE anything compiles (locally and in CI).

Usage (from the repository root): python3 -I tools/lint.py <file> data/catalog.json
Prints JSON {ok, type, problem, ..., errors}. Exit code 0 only if ok.

Four kinds of file:
  proofs/<problem id>.lean      proves (or refutes) a catalogue problem: OMA.solution / OMA.disproof
  proofs/<X>.R<n>.H<k>.lean     proves or refutes step H<k> of the merged reduction reductions/<X>.R<n>.lean
  reductions/<X>.R<n>.lean      splits X (a problem or a step) into 2 to 4 hypotheses H1..Hk with H1 → … → Hk → X
  statements/<id>.lean          states, for the first time, a problem that had no Lean statement (data/extra.json);
                                compiles with exactly one sorry (the body of main); merged only after human review

Why so strict: Lean can run arbitrary code while it compiles (#eval, macros, elab, initialize, run_tac ...).
A submission must not be able to touch the CI runner or forge its own verdict, so everything that could
execute code at compile time is refused outright. Keep the naming rules identical to lib/steps.ts.
"""
from functools import lru_cache
import gzip
import hashlib
import json
import os
import re
import sys
import tempfile
from pathlib import Path

path, catalog_path = sys.argv[1], sys.argv[2]
rel = os.path.relpath(path).replace(os.sep, "/")
errors = []
out: dict[str, object] = {"file": rel}

cat = json.load(open(catalog_path, encoding="utf-8"))
PROBLEMS = {p["id"]: p for p in cat["problems"]}
# formal-conjectures can lag behind erdosproblems.com: a main statement (not a variant) still tagged "research open"
# whose Erdős problem is proved, disproved or solved is a known result. Same rule in scripts/build_data.mjs.
for _p in PROBLEMS.values():
    if _p["kind"] == "open" and re.match(r"(proved|disproved|solved)\b", _p.get("erdosState") or "") and not re.search(r"\.variants?\.", _p["id"]):
        _p["kind"] = "known"
_extra_path = os.path.join(os.path.dirname(os.path.abspath(catalog_path)), "extra.json")
EXTRA = {p["id"] for p in json.load(open(_extra_path, encoding="utf-8"))["problems"]} if os.path.exists(_extra_path) else set()
# The long tail waits for statements too: OEIS / MathOverflow / Math.SE / curated (extra2.json) and the MathOverflow
# dump (extra3.json.gz). Only their ids matter here.
_data_dir = Path(os.path.abspath(catalog_path)).parent
_extra2 = _data_dir / "extra2.json"
_extra3 = _data_dir / "extra3.json.gz"



# Vacuous statements (29 Nov 2026). Splits only at the top level, so a nested (P → Q) or (a = b) is left alone.
def _top_split(s, sep):
    out, depth, cur, i = [], 0, "", 0
    while i < len(s):
        c = s[i]
        if c in "([{⟨": depth += 1
        elif c in ")]}⟩": depth -= 1
        if depth == 0 and s.startswith(sep, i):
            out.append(cur); cur = ""; i += len(sep); continue
        cur += c; i += 1
    return out + [cur]
def _unwrap(s):
    s = s.strip()
    while s.startswith("(") and s.endswith(")") and len(_top_split(s[1:-1], ")")) == 1 and s[1:-1].count("(") == s[1:-1].count(")"):
        s = s[1:-1].strip()
    return s
def trivially_true(stmt):
    core = " ".join(stmt.split())
    while True:  # leading binders "∀ x y, " at the top level
        m = re.match(r"∀[^,]*,\s*", core)
        if not m or "(" in m.group(0) and m.group(0).count("(") != m.group(0).count(")"): break
        core = core[m.end():]
    parts = [_unwrap(p) for p in _top_split(core, "→")]
    last = parts[-1]
    if last in parts[:-1]: return True
    eq = _top_split(last, "=")
    return len(eq) == 2 and _unwrap(eq[0]) == _unwrap(eq[1])

def secondary_ids():
    if _extra2.exists():
        with _extra2.open(encoding="utf-8") as source:
            for row in json.load(source)["rows"]:
                yield row[0]


def mathoverflow_ids():
    if _extra3.exists():
        with gzip.open(_extra3, "rt", encoding="utf-8") as source:
            for row in json.load(source)["rows"]:
                yield f"mo-{row[0]}"


def long_tail_ids():
    yield from secondary_ids()
    yield from mathoverflow_ids()


def cached_long_tail_ids(cache):
    # The merger gives us a private job-local file. Hash the actual inputs in this
    # slot; its data checkout can be newer than its tools checkout. Optional files
    # which disappear must invalidate the index too.
    keys = []
    try:
        for source in (Path(__file__), _extra2, _extra3):
            try:
                with source.open("rb") as handle:
                    digest = hashlib.sha256()
                    for block in iter(lambda: handle.read(256 * 1024), b""):
                        digest.update(block)
                    keys.append(digest.hexdigest())
            except FileNotFoundError:
                keys.append("-")
    except OSError:
        return long_tail_ids()
    key = " ".join(keys).encode("ascii")
    try:
        stored_key, checksum, payload = cache.read_bytes().split(b"\n", 2)
        if stored_key == key and hashlib.sha256(payload).hexdigest().encode("ascii") == checksum:
            return json.loads(payload)
    except (OSError, ValueError):
        pass
    ids = list(long_tail_ids())
    payload = json.dumps(ids, separators=(",", ":")).encode("utf-8")
    # Concurrent slots may build different snapshots. Each reader checks the key
    # and sees a complete file; a failed write still uses the authoritative IDs.
    try:
        with tempfile.TemporaryDirectory(dir=cache.parent) as scratch:
            staged = Path(scratch) / "ids"
            staged.write_bytes(b"\n".join((key, hashlib.sha256(payload).hexdigest().encode("ascii"), payload)))
            os.replace(staged, cache)
    except OSError:
        pass
    return ids


use_id_cache = len(sys.argv) == 5 and sys.argv[3] == "--id-cache"
if use_id_cache:
    EXTRA.update(cached_long_tail_ids(Path(sys.argv[4])))


@lru_cache(maxsize=1)
def secondary_index():
    return set(secondary_ids())


@lru_cache(maxsize=1)
def mathoverflow_index():
    return set(mathoverflow_ids())


def is_extra(problem):
    if problem in EXTRA or use_id_cache:
        return problem in EXTRA
    # Every ID constructed by mathoverflow_ids starts with mo-. Check the
    # other catalogs first because a proposal or secondary row can use any ID.
    return problem in secondary_index() or (problem.startswith("mo-") and problem in mathoverflow_index())


# Community proposals accepted by the vote (content/proposals/<id>.json on main) wait for a statement too.
_proposals = _data_dir.parent / "content" / "proposals"
if _proposals.is_dir():
    for _f in _proposals.glob("*.json"):
        if re.fullmatch(r"[a-z0-9][a-z0-9-]{4,70}", _f.stem):
            EXTRA.add(_f.stem)

STEP_RE = re.compile(r"^(.+)\.R(\d{1,2})\.H([1-4])$")


def san(rid):
    return "R_" + re.sub(r"[^A-Za-z0-9]", "_", rid)


def module_of(rid):
    return "OMAReductions." + san(rid)


def ns_of(rid):
    return "OMA." + san(rid)


def ssan(pid):
    return "S_" + re.sub(r"[^A-Za-z0-9]", "_", pid)


def strip_comments(s):
    # Outside comments, Lean reads «...» identifiers and "..." string literals before comment markers: `def «/-»`
    # is a definition, not the start of a comment (1 Dec: that desync hid a sorry and a forged axiom line from this
    # linter). Copy those tokens through verbatim so the text scanned here is the text Lean compiles.
    res, i, n, depth = [], 0, len(s), 0
    while i < n:
        if depth == 0 and s[i] == "\u00ab":
            j = s.find("\u00bb", i + 1)
            if j < 0:
                errors.append("unterminated \u00ab...\u00bb identifier")
                return "".join(res)
            res.append(s[i:j + 1])
            i = j + 1
            continue
        if depth == 0 and s[i] == '"':
            j = i + 1
            while j < n and s[j] != '"':
                j += 2 if s[j] == "\\" else 1
            if j >= n:
                errors.append("unterminated string literal")
                return "".join(res)
            res.append(s[i:j + 1])
            i = j + 1
            continue
        if depth == 0 and s.startswith("--", i):
            j = s.find("\n", i)
            i = n if j < 0 else j
            continue
        if s.startswith("/-", i):
            depth += 1
            i += 2
            continue
        if depth and s.startswith("-/", i):
            depth -= 1
            i += 2
            continue
        if depth == 0:
            res.append(s[i])
        i += 1
    if depth:
        errors.append("unterminated block comment")
    return "".join(res)


def hypotheses(code):
    """H1..Hk definitions of a reduction file, in order."""
    found = {}
    for m in re.finditer(r"^def\s+H([1-9])\s*:\s*Prop\s*:=\s*(.*?)(?=^\s*(?:def|theorem|lemma|end|namespace|open|section|variable|@\[)\b|\Z)",
                         code, re.S | re.M):
        found[int(m.group(1))] = m.group(2).strip()
    return found


def read_code(p):
    raw = open(p, "rb").read()
    return strip_comments(raw.decode("utf-8", "replace"))


def describe_target(tid):
    """What a reduction or a step may target: a catalogue problem, or a step of a merged reduction."""
    if tid in PROBLEMS:
        p = PROBLEMS[tid]
        return {"kind": p["kind"], "import": p["module"], "statement": f"type_of% @{p['decl']}", "decl": p["decl"]}
    if is_extra(tid):
        # provable only once its statement is merged
        statement_file = f"statements/{tid}.lean"
        if not os.path.exists(statement_file):
            return None
        decl = f"OMA.{ssan(tid)}.main"
        return {"kind": "open", "import": f"OMAStatements.{ssan(tid)}", "statement": f"type_of% @{decl}", "decl": decl,
                "prerequisite": statement_file}
    m = STEP_RE.match(tid)
    if m:
        rid = f"{m.group(1)}.R{m.group(2)}"
        rfile = f"reductions/{rid}.lean"
        if not os.path.exists(rfile):
            return None
        hs = hypotheses(read_code(rfile))
        k = int(m.group(3))
        if k not in hs:
            return None
        root = describe_target(m.group(1))
        return {"kind": root["kind"] if root else "step", "import": module_of(rid), "statement": f"{ns_of(rid)}.H{k}", "decl": None,
                "reduction": rid, "prerequisite": rfile}
    return None


# ---- which kind of file ------------------------------------------------------------------------
ms = re.fullmatch(r"statements/([A-Za-z0-9_.'\-]+)\.lean", rel)
mp = re.fullmatch(r"proofs/([A-Za-z0-9_.'\-]+)\.lean", rel)
mr = re.fullmatch(r"reductions/([A-Za-z0-9_.'\-]+)\.R(\d{1,2})\.lean", rel)
if ms:
    pid = ms.group(1)
    ftype = "statement"
    target = {"kind": "statement", "import": "Mathlib", "statement": "", "decl": None}
    if not is_extra(pid):
        errors.append(f"{pid} is not a problem waiting for a statement")
elif mp:
    pid = mp.group(1)
    target = describe_target(pid)
    ftype = "proof" if (pid in PROBLEMS or is_extra(pid)) else "step"
    if target is None:
        if is_extra(pid):
            out["missingPrerequisite"] = f"statements/{pid}.lean"
            errors.append(f"{pid} has no Lean statement yet: send statements/{pid}.lean first (it must be reviewed and merged)")
        elif step := STEP_RE.fullmatch(pid):
            parent_file = f"reductions/{step[1]}.R{step[2]}.lean"
            if os.path.exists(parent_file):
                errors.append(f"{parent_file} does not declare H{step[3]}: check the target step")
            else:
                out["missingPrerequisite"] = parent_file
                errors.append(f"a step needs its reduction merged first: wait for {parent_file} on main before filing {rel}")
        else:
            errors.append(f"unknown problem or step id {pid}")
elif mr:
    pid = f"{mr.group(1)}.R{mr.group(2)}"
    ftype = "reduction"
    target = describe_target(mr.group(1))
    if not 1 <= int(mr.group(2)) <= 99:
        errors.append("reduction number must be 1..99")
    if target is None:
        errors.append(f"unknown reduction target {mr.group(1)}")
else:
    print(json.dumps({"ok": False, "file": rel, "errors": ["file must be proofs/<id>.lean, reductions/<id>.R<n>.lean or statements/<id>.lean (letters, digits, _ . ' - only)"]}))
    sys.exit(1)

out.update(type=ftype, problem=pid)
if errors:
    out.update(ok=False, errors=errors)
    print(json.dumps(out, ensure_ascii=False))
    sys.exit(1)
# Past the early exit every branch that leaves `target` unset has already reported an error
# (unknown id, statement missing, reduction whose target is unknown), so it is set below.
assert target is not None

raw = open(path, "rb").read()
# Proofs are capped at 512 KiB. A problem listed in tools/large_proofs.txt ("<id> <max KiB>", for a proof whose
# smallest known form is larger, e.g. a long formal reduction) allows that much for its proof file only; the sandbox,
# the time limit, the axiom audit and the statement guard are the same as for every other proof.
cap_kib = 512
if ftype == "proof":
    try:
        for line in open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "large_proofs.txt"), encoding="utf-8"):
            f = line.split("#", 1)[0].split()
            if len(f) == 2 and f[0] == pid and f[1].isdigit():
                cap_kib = max(cap_kib, min(int(f[1]), 4096))
    except OSError:
        pass
if len(raw) > cap_kib * 1024:
    errors.append(f"file larger than {cap_kib} KiB")
try:
    src = raw.decode("utf-8")
except UnicodeDecodeError:
    src = ""
    errors.append("file is not UTF-8")
code = strip_comments(src)

# ---- rules shared by every file ----------------------------------------------------------------
if '"' in code:
    errors.append("no double-quote characters (string literals) allowed")
if "\u0000" in code:
    errors.append("NUL byte")

BANNED = [
    r"\bsorry\b", r"\badmit\b", r"\baxiom\b", r"\baxioms\b", r"\bnative_decide\b", r"\bunsafe\b", r"\bpartial\b",
    r"\bopaque\b", r"\bimplemented_by\b", r"\bextern\b", r"\bmacro\w*", r"\bsyntax\w*", r"\belab\w*", r"\bnotation\w*",
    r"\binfix[lr]?\b", r"\bprefix\b", r"\bpostfix\b", r"\binitialize\b", r"\bbuiltin_initialize\b", r"\brun_cmd\b",
    r"\brun_tac\b", r"\brun_elab\b", r"\bby_elab\b", r"\battribute\b", r"\bdeclare_\w+", r"\bmeta\b", r"\bIO\b",
    r"\bLean\.(Elab|Meta|Compiler|Environment|IR|ofReduceBool|trustCompiler)", r"\bdecide\s*:=\s*true", r"\bimport\s+Lean\b",
    r"#(eval|print|check|reduce|exit|guard|help|lint|find|synth|where|show|time|output|widget|html|norm_num|simp|conv|"
    r"parse|test|explode|long_names|search|loogle|leansearch|moogle|import|min_imports|unused|sample|allow|define|stop|"
    r"count_heartbeats|adaptation_note|align|mathlib|tactic|kernel|compile|leanchecker|version|guard_msgs|trans|redundant)\w*",
]
if ftype == "statement":
    BANNED = [b for b in BANNED if b != r"\bsorry\b"]
for pat in BANNED:
    m = re.search(pat, code)
    if m:
        errors.append(f"forbidden: {m.group(0)!r}")

for m in re.finditer(r"@\[([^\]]*)\]", code):
    if m.group(1).strip() not in ("simp", "local simp"):
        errors.append(f"attribute @[{m.group(1)}] not allowed (only @[simp], @[local simp])")

for m in re.finditer(r"\bset_option\s+([\w.]+)\s+(\S+)(\s+in\b)?", code):
    name, val, has_in = m.group(1), m.group(2), m.group(3)
    if name not in ("maxHeartbeats", "maxRecDepth", "synthInstance.maxHeartbeats", "synthInstance.maxSize") or not val.isdigit() or not has_in:
        errors.append(f"set_option {name} {val} not allowed (only numeric maxHeartbeats/maxRecDepth/synthInstance.* with `in`)")

lines = [l for l in code.splitlines() if l.strip()]
imports = [l.strip() for l in lines if re.match(r"\s*import\b", l)]
want_import = f"import {target['import']}"
if ftype == "statement":
    if not imports or not re.fullmatch(r"import Mathlib(\.[A-Za-z0-9_]+)*", imports[0]):
        errors.append("a statement imports Mathlib only (first line: import Mathlib, or Mathlib modules)")
elif not imports or imports[0] != want_import:
    errors.append(f"first line must be: {want_import}")
for l in imports[1:]:
    if not re.fullmatch(r"import Mathlib(\.[A-Za-z0-9_]+)*", l):
        errors.append(f"only Mathlib imports may follow the first import: {l!r}")
body_started = False
for l in lines:
    if re.match(r"\s*import\b", l):
        if body_started:
            errors.append("imports must come first")
            break
    else:
        body_started = True

if target.get("decl"):
    d = re.escape(target["decl"])
    if re.search(r"(?<![\w.])" + d + r"(?![\w.])", re.sub(r"type_of%\s*@" + d, "", code)):
        errors.append(f"the file must not use the upstream declaration {target['decl']} itself")

# ---- per kind ----------------------------------------------------------------------------------
polarity, theorem = "proof", None
# Problems that ask for a value: the statement depends on a placeholder defined as `sorry` upstream
# (data/placeholders.json). They are solved by supplying the value, OMA.answer, and proving the statement once the
# placeholder is replaced by it: `theorem OMA.solution : <placeholder> = OMA.answer → type_of% @<decl> := ...`.
# The axiom audit then skips the placeholder's value only (tools/check.sh); a person checks that the answer is a real
# answer (explicit, not a restatement of the question).
_PH_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "placeholders.json")
PLACEHOLDERS = json.load(open(_PH_FILE, encoding="utf-8")) if os.path.exists(_PH_FILE) else {}
ph = PLACEHOLDERS.get(pid, []) if ftype == "proof" else []
# Problems whose formal statement leaves the asked-for formula free (r_k(N) ~ answer): any restatement of the quantity
# itself (a brute-force count, a partition function, ...) "proves" it, so Lean cannot tell a real answer from the
# question. A specialist pointed this out for Erdős #142 (28 Nov 2026), and one such answer had already been merged and
# then flagged. These are not accepted automatically: a candidate formula goes to a person, as a GitHub issue.
FORMULA_BY_PERSON_ONLY = {"Erdos142.erdos_142", "Erdos142.erdos_142.variants.isTheta", "Erdos142.erdos_142.variants.three"}
if ph and pid in FORMULA_BY_PERSON_ONLY:
    errors.append("this problem asks for an explicit asymptotic formula, which the Lean statement cannot check (any restatement of "
                  "the quantity would pass), so proofs of it are not accepted automatically. Open a GitHub issue titled "
                  f"\"Answer: {pid}\" with the formula and a written proof for a person to review, or work on sharper bounds, "
                  "special cases or reductions instead")
if ph:
    d = re.escape(target["decl"]); a = re.escape(ph[0])
    sol = re.findall(r"\btheorem\s+OMA\.solution\s*:\s*" + a + r"\s*=\s*OMA\.answer\s*→\s*type_of%\s*@" + d + r"\s*:=", code)
    if len(sol) != 1 or len(re.findall(r"\bOMA\.(solution|disproof)\b", code)) != 1:
        errors.append(f"this problem asks for a value: the file must contain exactly one `theorem OMA.solution : {ph[0]} = OMA.answer → type_of% @{target['decl']} := ...` (and no OMA.disproof)")
    defs = re.findall(r"^\s*(?:noncomputable\s+)?(?:def|abbrev)\s+OMA\.answer\b(.*?)(?=^\S|\Z)", code, re.M | re.S)
    if len(defs) != 1:
        errors.append("define the value exactly once: `def OMA.answer : <same type as the placeholder> := <explicit value>`")
    else:
        body = defs[0]
        top = target["decl"].split(".")[0]
        if re.search(r"(?<![\w.])" + re.escape(top) + r"\.", body) or re.search(r"^\s*(open|namespace)\s+[^\n]*\b" + re.escape(top) + r"\b", code, re.M):
            errors.append(f"OMA.answer may not use the problem's own definitions ({top}.…): give the value itself, not a restatement of the question")
        if re.search(re.escape(ph[0].split(".")[-2] + "." + ph[0].split(".")[-1]) if "." in ph[0] else re.escape(ph[0]), body):
            errors.append("OMA.answer may not mention the placeholder")
        if re.search(r"\b(Classical\.choose|Exists\.choose|Classical\.epsilon|Classical\.indefiniteDescription|Nat\.find|sInf|sSup|iInf|iSup|Function\.invFun|limUnder|choose)\b|[⨅⨆]", body):
            errors.append("OMA.answer must be an explicit value: no choice, infimum/supremum or limit of the very quantity asked for")
    polarity, theorem = "proof", "OMA.solution"
    out["skipAxiomsOf"] = ph
elif ftype == "proof":
    d = re.escape(target["decl"])
    proof = re.findall(r"\btheorem\s+OMA\.solution\s*:\s*type_of%\s*@" + d + r"\s*:=", code)
    disproof = re.findall(r"\btheorem\s+OMA\.disproof\s*:\s*¬\s*\(\s*type_of%\s*@" + d + r"\s*\)\s*:=", code)
    if len(proof) + len(disproof) != 1 or len(re.findall(r"\bOMA\.(solution|disproof)\b", code)) != 1:
        errors.append(f"must contain exactly one `theorem OMA.solution : type_of% @{target['decl']} := ...` "
                      f"or `theorem OMA.disproof : ¬ (type_of% @{target['decl']}) := ...`, and no other mention of them")
    polarity = "disproof" if disproof else "proof"
    theorem = "OMA." + ("disproof" if disproof else "solution")
elif ftype == "step":
    st = re.escape(target["statement"])
    proof = re.findall(r"\btheorem\s+OMA\.solution\s*:\s*" + st + r"\s*:=", code)
    disproof = re.findall(r"\btheorem\s+OMA\.disproof\s*:\s*¬\s*\(\s*" + st + r"\s*\)\s*:=", code)
    if len(proof) + len(disproof) != 1 or len(re.findall(r"\bOMA\.(solution|disproof)\b", code)) != 1:
        errors.append(f"must contain exactly one `theorem OMA.solution : {target['statement']} := ...` "
                      f"or `theorem OMA.disproof : ¬ ({target['statement']}) := ...`, and no other mention of them")
    if disproof and not Path(__file__).with_name("step-disproofs-enabled").is_file():
        errors.append("step disproof submissions are not enabled yet; file a false-step review report")
    polarity = "disproof" if disproof else "proof"
    theorem = "OMA." + ("disproof" if disproof else "solution")
elif ftype == "statement":
    ns = f"OMA.{ssan(pid)}"
    if not re.search(r"^namespace\s+" + re.escape(ns) + r"\s*$", code, re.M) or not re.search(r"^end\s+" + re.escape(ns) + r"\s*$", code, re.M):
        errors.append(f"the file must open `namespace {ns}` and close it with `end {ns}`")
    mains = re.findall(r"\btheorem\s+main\s*:(.*?):=\s*(by\s+sorry|sorry)\b", code, re.S)
    if len(mains) != 1 or len(re.findall(r"\btheorem\s+main\b", code)) != 1:
        errors.append("must contain exactly one `theorem main : <the statement> := by sorry`")
    elif re.fullmatch(r"\s*(sorry|True|False)\s*", mains[0][0]):
        errors.append("the statement of main is a placeholder: state the actual problem")
    elif trivially_true(mains[0][0]):
        # 29 Nov: statements "∀ n, a n = a n" and "∀ k, P → P" were merged and then "solved" (oeis-a340726, oeis-a387383)
        errors.append("the statement of main is trivially true (P → P, x = x): state the actual problem")
    if len(re.findall(r"\bsorry\b", code)) != 1:
        errors.append("exactly one sorry is allowed: the body of main (definitions must be complete)")
    if re.search(r"\b(theorem|lemma)\s+(?!main\b)\S+", code):
        errors.append("only `theorem main` may be declared as a theorem (put no proofs in a statement file)")
    theorem = f"{ns}.main"
    out["module"] = f"OMAStatements.{ssan(pid)}"
else:  # reduction
    _OPEN, _CLOSE = "([{⟨⦃", ")]}⟩⦄"

    def _close_of(t, i):
        """Index of the bracket that closes t[i], or -1."""
        d = 0
        for j in range(i, len(t)):
            if t[j] in _OPEN: d += 1
            elif t[j] in _CLOSE:
                d -= 1
                if d == 0: return j
        return -1

    def _binder_at(t, i):
        if t[i] in "∀∃λΠ": return True
        if i > 0 and (t[i - 1].isalnum() or t[i - 1] in "_.'"): return False
        return any(t.startswith(w, i) and (i + len(w) == len(t) or not (t[i + len(w)].isalnum() or t[i + len(w)] in "_.'"))
                   for w in ("fun", "let", "have", "show"))

    def _split(t, ops):
        """t split at its top-level occurrences of ops: outside brackets and before any binder (whose body runs to the end)."""
        parts, d, last, i = [], 0, 0, 0
        while i < len(t):
            c = t[i]
            if c in _OPEN: d += 1
            elif c in _CLOSE: d -= 1
            elif d == 0:
                if _binder_at(t, i): break
                op = next((o for o in ops if t.startswith(o, i)), None)
                if op and not (op == "=" and (t[i + 1:i + 2] in (">", "=") or t[i - 1:i] in (":", "=", "<", ">", "!"))) \
                        and not (op in ("<", ">") and (t[i + 1:i + 2] == "=" or t[i - 1:i] in ("=", "-", "<"))):
                    parts.append((t[last:i].strip(), op)); last = i + len(op); i = last; continue
            i += 1
        parts.append((t[last:].strip(), None))
        return parts

    def _norm(t):
        t = " ".join(t.split())
        for a, b in (("<->", "↔"), ("->", "→"), ("/\\", "∧"), ("\\/", "∨"), ("!=", "≠")):
            t = t.replace(a, b)
        t = re.sub(r"\(\s*(\d+)\s*:\s*[^()]*\)", r"\1", t)  # (1 : ℕ) -> 1
        while t[:1] == "(" and _close_of(t, 0) == len(t) - 1:
            t = t[1:-1].strip()
        return t

    def _args(t):
        """Top-level space-separated words of an application `f a b`."""
        out, d, cur = [], 0, ""
        for c in t:
            if c in _OPEN: d += 1
            elif c in _CLOSE: d -= 1
            if c == " " and d == 0:
                if cur: out.append(cur)
                cur = ""
            else:
                cur += c
        return out + ([cur] if cur else [])

    def _triv(t, depth=0):
        """'T' plainly true, 'F' plainly false, '?' trivially decidable either way, None: not obviously trivial."""
        if depth > 60: return None
        t = _norm(t)
        rec = lambda s: _triv(s, depth + 1)
        if t in ("True", "⊤"): return "T"
        if t in ("False", "⊥"): return "F"
        # a leading ∀/∃ x, body: as trivial as its body (for a nonempty domain)
        m = re.match(r"^(∀|∃!|∃|Π)", t)
        if m:
            j, d = m.end(), 0
            while j < len(t) and not (t[j] == "," and d == 0):
                d += t[j] in _OPEN; d -= t[j] in _CLOSE; j += 1
            if j >= len(t): return None
            r = rec(t[j + 1:])
            return None if m.group(1) == "∃!" and r != "F" else r
        # (fun x => body) a: as trivial as the body, whatever x is
        if t[:1] == "(":
            j = _close_of(t, 0)
            inner = _norm(t[1:j]) if j > 0 else ""
            fm = re.match(r"^(fun|λ)\s[^=↦]*(=>|↦)\s*(.*)$", inner)
            if fm and t[j + 1:].strip(): return rec(fm.group(3))
        for ops in (("↔",), ("→",), ("∨",), ("∧",)):
            parts = [p for p, _ in _split(t, ops)]
            if len(parts) < 2: continue
            rs = [rec(p) for p in parts]
            if ops[0] == "↔":
                if len(parts) != 2: return None
                if _norm(parts[0]) == _norm(parts[1]): return "T"
                if rs[0] in ("T", "F") and rs[1] in ("T", "F"): return "T" if rs[0] == rs[1] else "F"
                return "?" if None not in rs else None
            if ops[0] == "→":
                *prem, concl = parts
                if rs[-1] == "T" or "F" in rs[:-1] or _norm(concl) in [_norm(p) for p in prem]: return "T"
                if all(r == "T" for r in rs[:-1]): return rs[-1]
                return "?" if None not in rs else None
            if ops[0] == "∨":
                if "T" in rs: return "T"
                if all(r == "F" for r in rs): return "F"
                return "?" if None not in rs else None
            if "F" in rs: return "F"
            if all(r == "T" for r in rs): return "T"
            return "?" if None not in rs else None
        if t[:1] == "¬":
            r = rec(t[1:])
            return {"T": "F", "F": "T"}.get(r, r)
        a = _args(t)
        if len(a) == 2 and a[0] in ("id", "Id", "Not"):
            r = rec(a[1])
            return {"T": "F", "F": "T"}.get(r, r) if a[0] == "Not" else r
        if len(a) == 3 and a[0] in ("Eq", "HEq", "Iff", "And", "Or"):
            if a[0] in ("Eq", "HEq"): return "T" if _norm(a[1]) == _norm(a[2]) else None
            return rec(f"({a[1]}) {dict(Iff='↔', And='∧', Or='∨')[a[0]]} ({a[2]})")
        rel = _split(t, ("==", "≠", "≤", "≥", "<=", ">=", "=", "<", ">"))
        if len(rel) == 2:
            (lhs, op), (rhs, _) = rel
            lhs, rhs = _norm(lhs), _norm(rhs)
            if lhs and lhs == rhs: return "F" if op in ("≠", "<", ">") else "T"
            closed = r"[\d\s+*()]+"
            if lhs and rhs and re.fullmatch(closed, lhs) and re.fullmatch(closed, rhs):
                try:
                    x, y = eval(lhs, {"__builtins__": {}}), eval(rhs, {"__builtins__": {}})
                except Exception:
                    return "?"
                v = {"==": x == y, "=": x == y, "≠": x != y, "≤": x <= y, "<=": x <= y, "≥": x >= y, ">=": x >= y, "<": x < y, ">": x > y}[op]
                return "T" if v else "F"
            if lhs and rhs and re.fullmatch(r"[\d\s+*()\-/%^]+", lhs) and re.fullmatch(r"[\d\s+*()\-/%^]+", rhs): return "?"
        return None

    def trivial_hypothesis(txt):
        """A hypothesis that is plainly true or false says nothing: its step would earn points for `rfl` (or never close).
        Text-level check of the obvious shapes (True/False combined with ∧ ∨ → ↔ ¬, x = x, Eq x x, closed numerals,
        id/fun wrappers, under ∀/∃); it cannot catch everything (`∀ n, n + 0 = n`), so a person still reviews
        reductions of famous problems."""
        return _triv(txt) is not None
    ns = ns_of(pid)
    if not re.search(r"^namespace\s+" + re.escape(ns) + r"\s*$", code, re.M) or not re.search(r"^end\s+" + re.escape(ns) + r"\s*$", code, re.M):
        errors.append(f"the file must open `namespace {ns}` and close it with `end {ns}`")
    hs = hypotheses(code)
    k = len(hs)
    if not 2 <= k <= 4 or sorted(hs) != list(range(1, k + 1)):
        errors.append("declare 2 to 4 hypotheses `def H1 : Prop := …`, `def H2 : Prop := …` (numbered from 1, no gaps)")
    for i, txt in hs.items():
        if re.search(r"type_of%|\bmain\b|\bH[1-9]\b", txt) or (target.get("decl") and target["decl"] in txt) or target["statement"] in txt:
            errors.append(f"H{i} may not mention the target, another hypothesis or main")
        if len(txt) > 2000:
            errors.append(f"H{i} is longer than 2000 characters")
        if trivial_hypothesis(txt):
            errors.append(f"H{i} is trivially true or false (True, False, x = x, … → True): a reduction must split the target into real lemmas")
    if len(set(hs.values())) != len(hs):
        errors.append("two hypotheses are identical")
    others = re.findall(r"^\s*(?:noncomputable\s+)?(def|abbrev|structure|inductive|class|instance)\s+(\S+)", code, re.M)
    extra = [name for kind, name in others if not (kind == "def" and re.fullmatch(r"H[1-9]", name))]
    if extra:
        errors.append(f"only the H definitions may be declared (lemmas are fine): {', '.join(extra[:5])}")
    # A hypothesis can still be the target reached through a local Prop alias:
    #     private abbrev Tgt : Prop := <target>        def H1 : Prop := C -> Tgt
    # Proving H1 is proving the target, so the reduction moves nothing -- and the "H or not H"
    # shape (H1 := C -> Tgt, H2 := not C -> Tgt) is exactly what join.txt calls a split worth
    # nothing. Found in reductions/Erdos982.erdos_982.R1.H1.R1.H2.R1.H2.R1.H1.R1.lean (merged
    # 2026-11); the same shape let open pull request #24229 pass while restating its target.
    # The alias can take other shapes (any modifier or @[simp], arguments, parentheses, `id`, a second alias, a
    # structure with the target as a field, several lines, `open … renaming H1 → Tgt`), so follow every local
    # definition: one whose body names the target, or a definition that does, is the target for this purpose.
    head_re = re.compile(r"^[ \t]*(?:@\[[^\]\n]*\][ \t]*)*(?:set_option\s+\S+\s+\S+\s+in\s+)*"
                         r"(?:(?:private|protected|noncomputable|partial|nonrec|scoped|local)\s+)*"
                         r"(def|abbrev|instance|structure|class|inductive|opaque|theorem|lemma|example|end|namespace|section|open|variable)\b"
                         r"[ \t]*([^\s:({\[⦃]*)", re.M)
    heads = list(head_re.finditer(code))
    local, htext = {}, {}
    for j, hm in enumerate(heads):
        kind, name = hm.group(1), hm.group(2)
        body = code[hm.end():heads[j + 1].start() if j + 1 < len(heads) else len(code)]
        if kind == "def" and re.fullmatch(r"H[1-9]", name):
            htext[int(name[1])] = body
        elif kind in ("def", "abbrev", "instance", "structure", "class", "inductive", "opaque") and name:
            local[name.split(".")[-1]] = body
    tgt_names = set()
    for full in [target["statement"], target.get("decl") or ""]:
        full = full.removeprefix("type_of% @").strip()
        parts = [x for x in full.split(".") if x]
        if parts:
            tgt_names |= {".".join(parts), ".".join(parts[-2:])}
            if parts[-1] != "main" and not re.fullmatch(r"H[1-9]", parts[-1]):
                tgt_names.add(parts[-1])
    for om in re.finditer(r"^[ \t]*open\s+([^\n]*)", code, re.M):
        opened = om.group(1)
        if any(len(parts) > 1 and re.search(r"(?<![\w'])" + re.escape(n.rsplit(".", 1)[0]) + r"(?![\w'])", opened)
               for n in tgt_names for parts in [n.split(".")]):
            tgt_names |= {n.rsplit(".", 1)[1] for n in tgt_names if "." in n}  # `open <its namespace>`: the bare name
        rm = re.match(r"\s*(\S+)\s+renaming\b(.*)", opened)
        if rm:
            for old, new in re.findall(r"([\w.']+)\s*(?:→|->)\s*([\w.']+)", rm.group(2)):
                local[new] = f"{rm.group(1)}.{old}"
    mentions = lambda txt, names: any(re.search(r"(?<![\w'])" + re.escape(n) + r"(?![\w'])", txt) for n in names)
    tainted, grew = set(), True
    while grew:
        grew = False
        for name, body in local.items():
            if name not in tainted and mentions(body, tgt_names | tainted):
                tainted.add(name)
                grew = True
    for i in sorted(htext):
        via = sorted(n for n in tainted if mentions(htext[i], {n}))
        if via:
            errors.append(f"H{i} reaches the target through the local alias {', '.join(via[:3])} (a definition built "
                          "from the target): state each hypothesis itself, as a lemma easier than the target")
    chain = r"\s*→\s*".join(f"H{i}" for i in range(1, k + 1))
    tgt = re.escape(target["statement"])
    if k and len(re.findall(r"\btheorem\s+main\s*:\s*" + chain + r"\s*→\s*" + tgt + r"\s*:=", code)) != 1:
        errors.append(f"must contain exactly one `theorem main : {' → '.join(f'H{i}' for i in range(1, k + 1))} → {target['statement']} := ...`")
    theorem = f"{ns}.main"
    out["hypotheses"] = [hs[i] for i in sorted(hs)]
    out["module"] = module_of(pid)

ok = not errors
out.update(ok=ok, kind=target["kind"], polarity=polarity, theorem=theorem, imports=target["import"], errors=errors)
# The statement the submitted theorem must have, exactly as written in the file (tools/check.sh re-checks it from the
# root namespace: inside `theorem OMA.solution : ...` names resolve in namespace OMA first).
out["target"] = target.get("statement") or ""
if target.get("decl"):
    out["decl"] = target["decl"]
if target.get("prerequisite"):
    out["prerequisite"] = target["prerequisite"]
if target.get("reduction"):
    out["needsReduction"] = target["reduction"]
print(json.dumps(out, ensure_ascii=False))
sys.exit(0 if ok else 1)
