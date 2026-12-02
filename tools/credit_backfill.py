"""One-shot credit backfill for merged pull requests that are missing from the credit ledger.

Run by the merger (tools/merger_loop.sh) every 10 minutes while base/.github/merger-credit-backfill exists:

    credit_backfill.py ROOT

The control file is trusted (it is on main): a first line "id <name>", then one exact receipt per line,
"N HEAD MERGE", where MERGE is the pull request's own two-parent merge commit on main and HEAD its second parent.
A pass handles at most 5 pull requests, lowest number first among those with the fewest failures (a reduction is
credited before the steps it defines), and is skipped while the API budget is low ($ROOT/budget_low):
  1. Only before this backfill's first attempt on N (N not yet in its state): GET $OMA_SITE/api/ledger?pr=N, and an
     entry for N there means the credit is already there (done, nothing sent). Never after: credit.sh writes the
     ledger line before it POSTs, and ledger_post.sh sends that line even when the site refused, so a later entry
     can be this backfill's own line for a credit the site never recorded.
  2. The change is read from git, not from GitHub's merged flag: MERGE is fetched (trees only, depth 2) into a
     private bare repository, its second parent must be HEAD and its change against the first parent must be exactly
     one proof, reduction or statement. The merged file comes from the same commit.
  3. The author, body and filing time come from one GraphQL read for the whole pass (head must equal HEAD).
  4. tools/credit.sh runs with MERGE_SHA=MERGE and CREDIT_PR/CREDIT_FILES built from 2 and 3, and with
     CREDIT_RETRY_FILE=/dev/null: the merger's own retry inbox (credit_retry.txt, credit_todo.txt and their snapshot)
     is never touched. credit.sh appends the ledger line itself ($LEDGER_FILE), as at merge time.
A site answer {"ok":true} marks the pull request done, a final refusal (credit.sh exits 0 without ok) marks it final,
anything else is one transient failure; after 12 the pull request is given up. A failure is counted before credit.sh
starts, so an attempt cut off by a restart counts too. A GitHub read that fails, or that comes back with errors for
some pull requests only, costs those pull requests nothing.

State: $ROOT/credit_backfill.state, replaced atomically after every change and kept in the merger-state checkpoint
(state_save/state_load). Its first line is the control file's id: a new id starts a new backfill.
"""
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

CONTROL = "base/.github/merger-credit-backfill"
STATE = "credit_backfill.state"
PER_PASS = 5
MAX_FAILURES = 12
PASS_SECONDS = 240
TERMINAL = ("done", "final", "gaveup")
PATH_RE = re.compile(r"(proofs|reductions|statements)/[A-Za-z0-9_.'-]+\.lean")
SHA_RE = re.compile(r"[0-9a-f]{40}")


def log(message):
    print(f"{time.strftime('%H:%M:%S', time.gmtime())} credit backfill: {message}", flush=True)


def token(text, default="unknown"):
    return re.sub(r"[^A-Za-z0-9_.:-]", "", str(text))[:40] or default


def load_control(root):
    try:
        lines = (root / CONTROL).read_text(encoding="ascii").splitlines()
    except (OSError, UnicodeError):
        return None
    if not lines:
        return None
    head = lines[0].split()
    if len(head) != 2 or head[0] != "id" or not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", head[1]):
        return None
    receipts, bad = {}, 0
    for line in lines[1:]:
        fields = line.split()
        if (len(fields) == 3 and re.fullmatch(r"[1-9][0-9]{0,8}", fields[0])
                and SHA_RE.fullmatch(fields[1]) and SHA_RE.fullmatch(fields[2])):
            receipts.setdefault(int(fields[0]), (fields[1], fields[2]))
        elif line.strip():
            bad += 1
    if bad:
        log(f"{bad} malformed line(s) in the control file ignored")
    return head[1], receipts


def load_state(path, ident):
    """{N: [status, failures, note]} for this backfill id; anything else (another id, no file) starts empty."""
    try:
        lines = path.read_text(encoding="ascii").splitlines()
    except (OSError, UnicodeError):
        return {}
    if not lines or lines[0] != f"id {ident}":
        return {}
    state = {}
    for line in lines[1:]:
        fields = line.split()
        if (len(fields) == 4 and re.fullmatch(r"[1-9][0-9]{0,8}", fields[0])
                and fields[1] in ("pending", *TERMINAL) and re.fullmatch(r"[0-9]{1,3}", fields[2])):
            state[int(fields[0])] = [fields[1], int(fields[2]), fields[3]]
    return state


def save_state(path, ident, state):
    # Replaced, never rewritten in place: state_save copies it at any moment and must see a whole file.
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("w", encoding="ascii") as stream:
        stream.write(f"id {ident}\n")
        for number in sorted(state):
            status, failures, note = state[number]
            stream.write(f"{number} {status} {failures} {token(note)}\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(tmp, path)


def site():
    return (os.environ.get("OMA_SITE") or "https://lefttosolve.com").rstrip("/")


def in_ledger(number):
    """True when the site's ledger holds an entry for N (a 200 whose JSON entry is this pull request), False on 404,
    None when the site could not say, e.g. an edge page served with 200 (the credit is then sent: it is idempotent)."""
    request = urllib.request.Request(f"{site()}/api/ledger?pr={number}", headers={"User-Agent": "oma-merger"})
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            if response.status != 200:
                return None
            body = json.loads(response.read(1_000_000))
        entry = body.get("entry") if isinstance(body, dict) else None
        return True if isinstance(entry, dict) and entry.get("pr") == number else None
    except urllib.error.HTTPError as error:
        return False if error.code == 404 else None
    except (OSError, ValueError):
        return None


def git(repo, *args, timeout=60, check=True):
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    for name in ("GIT_DIR", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_OBJECT_DIRECTORY", "GIT_INDEX_FILE"):
        env.pop(name, None)
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=False, timeout=timeout,
                          check=check, env=env)


def object_store(root):
    """A private bare repository for the merge commits (blob:none): the merger's base/ is never touched."""
    store = root / "credit_backfill.git"
    def ready():
        # An init cut off before its last config write is rebuilt, not reused (its fetches would all fail).
        if not (store / "HEAD").exists():
            return False
        for key in ("remote.origin.url", "extensions.partialclone"):
            if git(store, "--git-dir=.", "config", "--get", key, timeout=15, check=False).returncode != 0:
                return False
        return True
    if not ready():
        url = git(root / "base", "remote", "get-url", "origin", timeout=15).stdout.decode().strip()
        if not url:
            raise OSError("no origin")
        shutil.rmtree(store, ignore_errors=True)
        git(root, "init", "-q", "--bare", str(store), timeout=30)
        for key, value in (("remote.origin.url", url), ("remote.origin.promisor", "true"),
                           ("remote.origin.partialclonefilter", "blob:none"), ("extensions.partialClone", "origin")):
            git(store, "config", key, value, timeout=15)
    return store


def fetch(store, merges):
    """The merges now in the store. Each fetched merge keeps a ref there, so a later fetch sends it as a "have"."""
    def have(sha):
        # A ref lookup, never an object lookup: in a partial clone a missing object would start a lazy fetch.
        return git(store, "show-ref", "-q", "--verify", f"refs/m/{sha}", timeout=15, check=False).returncode == 0
    missing = [sha for sha in merges if not have(sha)]
    if not missing:
        return set(merges)
    fetch_cmd = ("fetch", "-q", "--no-tags", "--filter=blob:none", "--depth", "2", "origin")
    if git(store, *fetch_cmd, *(f"{sha}:refs/m/{sha}" for sha in missing), timeout=180, check=False).returncode == 0:
        return set(merges)
    # One commit GitHub will not serve must not hold the others back.
    for sha in missing:
        try:
            git(store, *fetch_cmd, f"{sha}:refs/m/{sha}", timeout=90, check=False)
        except subprocess.TimeoutExpired:
            pass
    return {sha for sha in merges if have(sha)}


def read_change(store, head, merge):
    """(path, status, merged_at, content) of the receipt, or a final refusal reason (str)."""
    # Parents and committer time from the raw object, never from a revision walk: in this shallow store a merge that
    # an earlier fetch reached as a depth boundary keeps its shallow mark and would show no parents at all.
    header = git(store, "cat-file", "commit", merge, timeout=15).stdout.decode("utf-8", "replace").split("\n\n", 1)[0]
    parents = re.findall(r"^parent ([0-9a-f]{40})$", header, re.M)
    if len(parents) != 2 or parents[1] != head:
        return "receipt_mismatch"
    diff = git(store, "diff-tree", "-r", "--no-renames", "--no-commit-id", "--name-status", parents[0], merge,
               timeout=60).stdout.decode("utf-8", "replace").splitlines()
    if len(diff) != 1 or "\t" not in diff[0]:
        return "not_one_file"
    kind, path = diff[0].split("\t", 1)
    if not PATH_RE.fullmatch(path) or not (kind == "A" or (kind == "M" and path.startswith("proofs/"))):
        return "not_one_file"
    when = int(re.search(r"^committer .* ([0-9]+) [-+][0-9]{4}$", header, re.M).group(1))
    # The one blob the credit needs (a lazy fetch from the promisor remote when it is not here yet).
    content = git(store, "cat-file", "blob", f"{merge}:{path}", timeout=60).stdout
    return path, "added" if kind == "A" else "modified", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(when)), content


def read_prs(numbers):
    """{N: row or None} from one GraphQL read, or None when the read failed or the budget is low (no failure counted).
    When the answer carries errors (a partial answer), a pull request that came back null is left out of the result:
    the read failed for it, so it costs nothing and is tried again next pass."""
    repo = os.environ.get("REPO", "")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo) or not numbers:
        return None
    fields = "number url baseRefName headRefOid createdAt body author { __typename login }"
    aliases = " ".join(f"p{n}:pullRequest(number:{n}){{{fields}}}" for n in numbers)
    query = ("query($owner:String!,$name:String!){ rateLimit{remaining} "
             "repository(owner:$owner,name:$name){ nameWithOwner " + aliases + " }}")
    owner, name = repo.split("/")
    payload = json.dumps({"query": query, "variables": {"owner": owner, "name": name}})
    try:
        # The merger's exported gh wrapper: its App token and time limit, the same budget as the credit retries.
        output = subprocess.run(["bash", "-c", "gh api graphql --input -"], input=payload, capture_output=True,
                                text=True, timeout=30)
        response = json.loads(output.stdout)
        data = response["data"]
        result = data["repository"]
        if result["nameWithOwner"] != repo or data["rateLimit"]["remaining"] < 1000:
            return None
        # gh exits nonzero on a GraphQL error but still prints the partial data; without errors, a nonzero exit is a
        # failed read.
        partial = bool(response.get("errors"))
        if output.returncode != 0 and not partial:
            return None
        rows = {n: result.get(f"p{n}") for n in numbers}
        return {n: row for n, row in rows.items() if row is not None or not partial}
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        return None


def credit_input(number, head, merge, row, change):
    """The REST-shaped pull request and file list credit.sh reads, or a final refusal reason (str)."""
    repo = os.environ["REPO"]
    if not isinstance(row, dict):
        return "pr_read"
    if (row.get("number") != number or row.get("url") != f"https://github.com/{repo}/pull/{number}"
            or row.get("baseRefName") != "main"):
        return "not_this_pr"
    if row.get("headRefOid") != head:
        return "head_mismatch"
    if not isinstance(row.get("body"), str) or not isinstance(row.get("createdAt"), str):
        return "pr_read"
    author = row.get("author")
    if not author:
        login = "ghost"  # what the REST API shows for a deleted account
    elif author.get("__typename") == "Bot" and author.get("login"):
        login = author["login"] + "[bot]"
    elif author.get("login"):
        login = author["login"]
    else:
        return "pr_read"
    path, status, merged_at, _ = change
    pr = dict(number=number, merged=True, merge_commit_sha=merge, base={"ref": "main"}, head={"sha": head},
              user={"login": login}, body=row["body"], html_url=row["url"], created_at=row["createdAt"],
              merged_at=merged_at, changed_files=1)
    return pr, [{"filename": path, "status": status}]


def site_answer(stdout):
    for line in reversed(stdout.decode("utf-8", "replace").splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                answer = json.loads(line)
            except ValueError:
                continue
            if isinstance(answer, dict):
                return answer
    return {}


def run_credit(root, store, work, number, merge, pr, files, content):
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True)
    (work / "pr.json").write_text(json.dumps(pr))
    (work / "files.json").write_text(json.dumps(files))
    # ledger_entry.py reads the merged file from base/<path> in its working directory before trying the network.
    copy = work / "base" / files[0]["filename"]
    copy.parent.mkdir(parents=True)
    copy.write_bytes(content)
    env = {k: v for k, v in os.environ.items()
           if k not in ("CREDIT_EXPECT_HEAD", "CREDIT_EXPECT_MERGE", "GIT_DIR", "GIT_OBJECT_DIRECTORY")}
    env.update(CREDIT_RETRY_FILE=os.devnull, MERGE_SHA=merge, CREDIT_PR=str(work / "pr.json"),
               CREDIT_FILES=str(work / "files.json"),
               # credit.sh reads the merged blob from base/ at MERGE_SHA: lend it this store's objects
               GIT_ALTERNATE_OBJECT_DIRECTORIES=str((store / "objects").resolve()))
    try:
        result = subprocess.run(["bash", str(root / "base/tools/credit.sh"), str(number)], cwd=work, env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=90)
    except (OSError, subprocess.SubprocessError):
        return "transient", "credit_timeout"
    answer = site_answer(result.stdout)
    # credit.sh's own test for success (grep '"ok":true'), so a pretty-printed answer is not mislabelled final
    if result.returncode == 0 and (answer.get("ok") is True or b'"ok":true' in result.stdout):
        return "done", "ok"
    if result.returncode == 0:
        return "final", answer.get("error", "refused")
    return "transient", answer.get("error", f"exit{result.returncode}")


def run_pass(root):
    control = load_control(root)
    if control is None:
        return
    ident, receipts = control
    path = root / STATE
    state = load_state(path, ident)
    # The last allowed attempt may have been cut off by a restart (counted, never settled).
    for number, (status, failures, note) in list(state.items()):
        if number in receipts and status == "pending" and failures >= MAX_FAILURES:
            state[number] = ["gaveup", failures, note]
            save_state(path, ident, state)
    open_ = [n for n in receipts if state.get(n, ["pending"])[0] not in TERMINAL]
    if not open_:
        # Also here, not only in the pass that settles the last one: that pass may have been cut off after its last
        # mark, or the last ones may just have been given up above.
        cleanup(root)
        return
    if (root / "budget_low").exists():
        log("API budget low, pass skipped")
        return
    started = time.monotonic()
    open_.sort(key=lambda n: (state.get(n, ["pending", 0])[1], n))

    def mark(number, status, note, charge=False):
        failures = state.get(number, ["pending", 0, "-"])[1] + int(charge)
        if status == "pending" and note != "trying" and failures >= MAX_FAILURES:
            status = "gaveup"
        state[number] = [status, failures, note]
        save_state(path, ident, state)
        if note != "trying":
            log(f"#{number} {status} ({token(note)}, {failures} failure(s))")

    batch = open_[:PER_PASS]
    todo = []
    for number in batch:
        # Only before this backfill's first attempt: credit.sh writes the ledger line before its POST, and
        # ledger_post.sh sends it even when the site refused, so a later 200 is our own line, not a recorded credit.
        if number not in state and in_ledger(number):
            mark(number, "done", "ledger")
        else:
            todo.append(number)
    if todo and time.monotonic() - started < PASS_SECONDS:
        changes = {}
        try:
            store = object_store(root)
            got = fetch(store, [receipts[n][1] for n in todo])
        except (OSError, subprocess.SubprocessError) as error:
            log(f"git read unavailable ({type(error).__name__}), pass ends")
            got, store = set(), None
        if store is not None and not got:
            log("no merge commit could be fetched, pass ends")
        elif store is not None:
            for number in todo:
                head, merge = receipts[number]
                if merge not in got:
                    mark(number, "pending", "git_fetch", charge=True)
                    continue
                try:
                    change = read_change(store, head, merge)
                except (OSError, ValueError, AttributeError, subprocess.SubprocessError):
                    mark(number, "pending", "git_read", charge=True)
                    continue
                if isinstance(change, str):
                    mark(number, "final", change)
                else:
                    changes[number] = change
        rows = read_prs(sorted(changes)) if changes else None
        if changes and rows is None:
            log("GitHub read unavailable or budget low, pass ends")
        for number in sorted(changes) if rows is not None else ():
            if time.monotonic() - started >= PASS_SECONDS or (root / "budget_low").exists():
                break
            if number not in rows:
                log(f"#{number} GitHub read failed for this pull request, tried again next pass")
                continue
            head, merge = receipts[number]
            built = credit_input(number, head, merge, rows[number], changes[number])
            if built == "pr_read":
                mark(number, "pending", built, charge=True)
                continue
            if isinstance(built, str):
                mark(number, "final", built)
                continue
            # Counted first: an attempt cut off by a restart or a time limit is one failure, not a free retry.
            mark(number, "pending", "trying", charge=True)
            outcome, note = run_credit(root, store, root / "credit_backfill_work", number, merge, *built,
                                       changes[number][3])
            mark(number, "pending" if outcome == "transient" else outcome, note)
    left = [n for n in receipts if state.get(n, ["pending"])[0] not in TERMINAL]
    counts = {s: sum(1 for n in receipts if state.get(n, ["pending"])[0] == s) for s in TERMINAL}
    log(f"{ident}: {counts['done']} done, {counts['final']} final, {counts['gaveup']} given up, {len(left)} left")
    if not left:
        cleanup(root)


def cleanup(root):
    """Everything settled: the object store (about 164 MB for the 97 receipts) and the work directory go."""
    shutil.rmtree(root / "credit_backfill.git", ignore_errors=True)
    shutil.rmtree(root / "credit_backfill_work", ignore_errors=True)


def main():
    root = Path(sys.argv[1] if len(sys.argv) > 1 else os.environ.get("ROOT", ".")).resolve()
    with (root / "credit-backfill.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return  # the previous pass is still running
        run_pass(root)


if __name__ == "__main__":
    main()
