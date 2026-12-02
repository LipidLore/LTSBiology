"""Checkpoint and retry merger credits, including exact grouped merge receipts."""
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import time


def records(path):
    try:
        stream = path.open("rb")
    except FileNotFoundError:
        return
    with stream:
        for line in stream:
            # An interrupted write or a concurrent append cannot confirm a PR.
            if line.endswith(b"\n"):
                yield line[:-1]


def receipt(record):
    fields = record.split(b" ")
    if (len(fields) == 3 and re.fullmatch(rb"[1-9][0-9]{0,8}", fields[0])
            and all(re.fullmatch(rb"[0-9a-f]{40}", oid) for oid in fields[1:])):
        return fields
    return None


def pending(root):
    inbox = Path(os.environ["CREDIT_RETRY_FILE"])
    waiting = {}
    # A reload from the old dispatcher may have removed its active batch from
    # the inbox. The old worker can finish it too. Site credits are idempotent.
    exact_numbers = set()
    for path in (inbox, root / "credit_todo.txt"):
        for record in records(path):
            if record.isdigit():
                waiting[record] = None
            elif (fields := receipt(record)) is not None:
                exact_numbers.add(fields[0])
                waiting[record] = None
    for number in exact_numbers:
        waiting.pop(number, None)
    tries = {}
    for event in records(root / "credit_attempts.log"):
        kind, _, record = event.partition(b" ")
        if record in waiting:
            if kind == b"done":
                del waiting[record]
            elif kind == b"try":
                tries[record] = tries.get(record, 0) + 1
    # Fewest failed tries first (a failed or interrupted retry gives other PRs a turn), then parents first: a
    # reduction's children are merged after it (higher PR number), and their credit fails with
    # step_not_registered_yet until the parent's is recorded, so one pass in this order settles a whole chain.
    return dict.fromkeys(sorted(waiting, key=lambda r: (tries.get(r, 0), int(r.split(b" ")[0]))))


def batch_limit(root):
    """The existing 30 serial retries remain the baseline throughout the trial."""
    try:
        control = (root / "base/.github/merger-credit-retries").read_text().split()
    except (OSError, UnicodeError):
        return 0
    if (root / "budget_low").exists() or len(control) != 3:
        return 0
    mode, limit, expiry = control
    if (mode != "batch" or limit not in ("30", "60") or not re.fullmatch(r"[1-9][0-9]{9}", expiry)
            or time.time() >= int(expiry)):
        return 0
    return int(limit)


def merged_input(repo, number, row):
    # credit.sh and ledger_entry.py consume this subset of the REST PR and
    # files responses. Any incomplete or different kind of PR uses REST.
    if not isinstance(row, dict):
        return None
    author = row.get("author") or {}
    sha = (row.get("mergeCommit") or {}).get("oid") or ""
    files = row.get("files") or {}
    nodes = files.get("nodes") or []
    if (row.get("number") != int(number) or row.get("merged") is not True
            or row.get("url") != f"https://github.com/{repo}/pull/{int(number)}"
            or row.get("baseRefName") != "main" or author.get("__typename") != "User"
            or not author.get("login") or not re.fullmatch(r"[0-9a-f]{40}", sha)
            or not row.get("mergedAt") or not row.get("createdAt") or not isinstance(row.get("body"), str)
            or row.get("changedFiles") != 1 or files.get("totalCount") != 1 or len(nodes) != 1):
        return None
    file = nodes[0] or {}
    status = file.get("changeType")
    path = file.get("path") or ""
    if (not re.fullmatch(r"(proofs|statements|reductions)/[A-Za-z0-9_.'-]+\.lean", path)
            or not (status == "ADDED" or (status == "MODIFIED" and path.startswith("proofs/")))):
        return None
    pr = dict(number=int(number), merged=True, merge_commit_sha=sha, base={"ref": "main"},
              user={"login": author["login"]}, body=row["body"], html_url=row["url"],
              created_at=row["createdAt"], merged_at=row["mergedAt"])
    return pr, [{"filename": path, "status": status.lower()}]


def batch_inputs(numbers, *, exact=None):
    repo = os.environ.get("REPO", "")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        return {}
    numbers = [n for n in numbers if re.fullmatch(rb"[1-9][0-9]{0,8}", n)]
    if not numbers:
        return {}
    fields = """number merged mergedAt createdAt baseRefName mergeCommit { oid } url
                author { __typename login } body changedFiles files(first:2) { totalCount nodes { path changeType } }"""
    if exact is not None:
        fields += " headRefOid"
    aliases = " ".join(f"p{int(n)}:pullRequest(number:{int(n)}){{{fields}}}" for n in numbers)
    query = ('query($owner:String!,$name:String!){ rateLimit{remaining} '
             'repository(owner:$owner,name:$name){ nameWithOwner ' + aliases + ' }}')
    owner, name = repo.split("/")
    payload = {"query": query, "variables": {"owner": owner, "name": name}}
    try:
        # Use the same exported gh wrapper and App budget as direct credit reads.
        output = subprocess.run(["bash", "-c", "gh api graphql --input -"], input=json.dumps(payload),
                                capture_output=True, text=True, timeout=15, check=True)
        response = json.loads(output.stdout)
        data = response["data"]
        result = data["repository"]
        if response.get("errors") or result["nameWithOwner"] != repo or data["rateLimit"]["remaining"] < 1000:
            return {}
        entries = {}
        for number in numbers:
            row = result.get(f"p{int(number)}")
            entry = merged_input(repo, number, row)
            if entry and (exact is None or (row.get("headRefOid"), entry[0]["merge_commit_sha"]) == exact.get(number)):
                entries[number] = entry
        return entries
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        return {}


def credit_acknowledged(result):
    try:
        return result.returncode == 0 and json.loads(result.stdout).get("ok") is True
    except (ValueError, TypeError, AttributeError):
        return False


def retry(root, waiting):
    work = root / "credit_retry_work"
    work.mkdir(exist_ok=True)
    limit = batch_limit(root)
    # Reserve a small share of the ordinary budget to recover new atomic
    # receipts even when older, one-number retries have their own backlog.
    exact = {}
    for record in waiting:
        if (fields := receipt(record)) is not None:
            number, head, sha = fields
            exact.setdefault(number, (record, head, sha))
            if len(exact) == 5:
                break
    numbers = [*exact, *(record for record in waiting if record.isdigit())][:max(30, limit)]
    confirmations = 0
    attempts = 0
    env = {**os.environ, "CREDIT_RETRY_FILE": os.devnull}
    with (root / "credit_attempts.log").open("ab", buffering=0) as journal:
        for offset in range(0, len(numbers), 10):
            chunk = numbers[offset:offset + 10]
            active_limit = batch_limit(root) if limit else 0
            if offset >= 30 and (offset >= active_limit or confirmations < 24):
                break
            inputs = batch_inputs([number for number in chunk if number not in exact]) if active_limit else {}
            for number in chunk:
                extra = attempts >= 30
                if extra and (number not in inputs or batch_limit(root) <= attempts):
                    return
                call_env = env
                record = number
                if number in exact:
                    record, head, sha = exact[number]
                    call_env = {**env, "CREDIT_EXPECT_HEAD": head.decode("ascii"),
                                "CREDIT_EXPECT_MERGE": sha.decode("ascii")}
                elif number in inputs:
                    pr, files = inputs[number]
                    (work / "retry-pr.json").write_text(json.dumps(pr))
                    (work / "retry-files.json").write_text(json.dumps(files))
                    call_env = {**env, "MERGE_SHA": pr["merge_commit_sha"], "CREDIT_PR": str(work / "retry-pr.json"),
                                "CREDIT_FILES": str(work / "retry-files.json")}
                started = time.monotonic()
                journal.write(b"try " + record + b"\n")
                result = subprocess.run(["bash", root / "base/tools/credit.sh", number], cwd=work,
                                        env=call_env, stdout=subprocess.PIPE if active_limit or number in exact else subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL)
                attempts += 1
                confirmed = credit_acknowledged(result)
                if confirmed or (number not in exact and result.returncode == 0):
                    journal.write(b"done " + record + b"\n")
                # credit.sh also returns zero for a final refusal. Only a site
                # acknowledgement can expand the retry budget beyond the usual 30.
                if active_limit:
                    confirmations += int(confirmed)
                    if extra and not confirmed:
                        return
                if number in inputs:
                    time.sleep(max(0, 1 - (time.monotonic() - started)))
            if active_limit:
                with (root / "merger_out.txt").open("a") as log:
                    print(f"credit retries: {attempts} attempted, {confirmations} acknowledged, "
                          f"{len(inputs)}/{len(chunk)} batched inputs in this group", file=log)


def main():
    mode = sys.argv[1]
    root = Path(os.environ["CREDIT_RETRY_FILE"]).parent
    waiting = pending(root)
    if mode == "snapshot":
        for number in waiting:
            print(number.decode("ascii"))
        return
    if mode != "retry":
        raise ValueError("expected snapshot or retry")
    # Only the retry worker writes this journal. The surrounding flock also
    # covers workers still finishing across an in-place dispatcher reload.
    retry(root, waiting)


if __name__ == "__main__":
    main()
