"""Find the newest artifact for each shard from complete GitHub workflow run listings."""
import json
import subprocess
import sys
import time
from datetime import datetime


def all_rows(read, route, field):
    # A moving or truncated page cannot establish which artifact is newest.
    rows = {}
    page = 1
    total = None
    while True:
        data = read(f"{route}?per_page=100&page={page}")
        if total is None:
            total = data["total_count"]
        if total != data["total_count"] or not 0 <= total <= 1000:
            raise ValueError("changing or oversized listing")
        batch = data[field]
        for item in batch:
            if type(item["id"]) is not int or item["id"] in rows:
                raise ValueError("ambiguous listing")
            rows[item["id"]] = item
        if len(rows) == total:
            return rows.values()
        if len(batch) != 100 or len(rows) > total:
            raise ValueError("incomplete listing")
        page += 1


def discover(repo, shards, read):
    runs = all_rows(read, "workflows/batch-check.yml/runs", "workflow_runs")
    eligible = [r for r in runs if r["path"] == ".github/workflows/batch-check.yml" and r["head_branch"] == "main"
                and r["event"] in ("workflow_dispatch", "push", "schedule") and r["repository"]["full_name"] == repo
                and (r["head_repository"] or {}).get("full_name") == repo]
    # A rerun can have an old run ID. Inspect every unfinished run first, then
    # completed runs by their last update, including cancelled and failed runs.
    eligible.sort(key=lambda r: (r["status"] != "completed", timestamp(r["updated_at"])), reverse=True)
    names = {f"bv-{i}" for i in range(shards)}
    found = {}
    for run in eligible:
        if len(found) == shards and run["status"] == "completed":
            oldest = min(timestamp(a["created_at"]) for a in found.values())
            # A completed run cannot create an artifact after completion. Read
            # tied runs too, allowing a minute for timestamp precision.
            if timestamp(run["updated_at"]) < oldest - 60:
                break
        for artifact in all_rows(read, f"runs/{run['id']}/artifacts", "artifacts"):
            if artifact["expired"] or artifact["name"] not in names:
                continue
            if artifact["workflow_run"]["id"] != run["id"]:
                raise ValueError("artifact belongs to another run")
            if run["status"] == "completed" and timestamp(artifact["created_at"]) > timestamp(run["updated_at"]):
                raise ValueError("inconsistent completion time")
            previous = found.get(artifact["name"])
            if previous is None or artifact["id"] > previous["id"]:
                found[artifact["name"]] = artifact
    if found.keys() != names:
        raise ValueError("missing shard")
    return [(a["id"], a["name"], a["workflow_run"]["id"]) for a in found.values()]


def timestamp(value):
    # GitHub returns UTC seconds. Refuse ambiguous clock values before using the cutoff.
    if not isinstance(value, str) or not value.endswith("Z"):
        raise ValueError("missing UTC time")
    return datetime.fromisoformat(value[:-1] + "+00:00").timestamp()


def main(repo, shards):
    start = time.monotonic()
    calls = 0

    def read(endpoint):
        nonlocal calls
        calls += 1
        remaining = 15 - (time.monotonic() - start)
        if calls > 12 or remaining <= 0:
            raise ValueError("discovery budget exhausted")
        # The merger exports gh as a shell function to use its current installation token.
        body = subprocess.check_output(["bash", "-c", 'gh "$@"', "_", "api", f"repos/{repo}/actions/{endpoint}"],
                                       stderr=subprocess.DEVNULL, timeout=min(8, remaining))
        return json.loads(body)

    for row in discover(repo, shards, read):
        print(*row, sep="\t")


if __name__ == "__main__":
    try:
        main(sys.argv[1], int(sys.argv[2]))
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as error:
        print(f"batch: using individual artifact listings ({error})", file=sys.stderr)
        sys.exit(1)
