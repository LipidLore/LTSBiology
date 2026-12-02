"""Exercise cold recovery through the regular merger batch poll with a frozen GitHub fixture."""
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile
import json
import os
import shutil
import subprocess
import sys
import time
import unittest


class BatchHandover(unittest.TestCase):
    def test_rehydrate_original_run(self):
        src = Path(__file__).resolve().parents[1]
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for d in ("base/tools", "base/.github", "done", "bin", "batchv/runs", "batchv/art"):
                (root / d).mkdir(parents=True)
            shutil.copy(src / "tools/batch_handover.py", root / "base/tools")
            gh = root / "bin/gh"
            gh.write_text("""#!/bin/sh
echo "$2" >> "$ROOT/api-calls"
case "$2" in
  *'actions/artifacts?per_page='*) exit 0 ;;
  *'actions/runs/42') cat "$ROOT/run" ;;
  *'actions/runs/43') cat "$ROOT/run43" ;;
  *'runs/42/artifacts?'*) cat "$ROOT/list" ;;
  *'runs/43/artifacts?'*) cat "$ROOT/list43" ;;
  *'actions/artifacts/24/zip') cat "$ROOT/24.zip" ;;
  *'actions/artifacts/25/zip') cat "$ROOT/25.zip" ;;
  *) exit 2 ;;
esac
""")
            gh.chmod(0o755)
            git = root / "bin/git"
            git.write_text('#!/bin/sh\ncat "$ROOT/refs"\n')
            git.chmod(0o755)
            when = int(time.time()) - 15000
            start = when + 15000
            run = dict(id=42, status="completed", event="push", path=".github/workflows/batch-check.yml",
                       head_branch="main", repository={"full_name": "test/repo"}, head_repository={"full_name": "test/repo"})
            (root / "run").write_text(json.dumps(run))
            artifact = dict(id=24, name="bv-0", expired=False, workflow_run={"id": 42})
            (root / "list").write_text(json.dumps(dict(total_count=1, artifacts=[artifact])))
            (root / "batchv/last_full").write_text(str(start))
            gate = root / "base/.github/merger-batch-recovery"
            head = "a" * 40
            merge = "b" * 40
            stamp = datetime.fromtimestamp(when, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            url = "https://github.com/test/repo/actions/runs/42"
            def row(pr):
                return f"b{pr}-{head[:12]}\t{head}\t3\t{url}#pr-{pr}-{head[:12]}\t{stamp}\tfailure\tbatch #{pr}\tbatch\n"
            # One still queued, one consumed while its result was missing, and
            # controls for revised, closed, already delivered and mismatching rows.
            (root / "queue.tsv").write_text(row(1))
            (root / "restored-queue.tsv").write_text("".join(map(row, range(1, 7))) + row(7).replace("failure", "success") +
                                                       row(8).replace(stamp, "2020-01-01T00:00:00Z"))
            (root / "done" / f"pr.6.{head}").touch()
            (root / "done" / f"b5-{head[:12]}.3").touch()
            (root / "refs").write_text("".join(f"{head if n != 3 else merge}\trefs/pull/{n}/head\n" for n in range(1, 10)) +
                                       "".join(f"{merge}\trefs/pull/{n}/merge\n" for n in range(1, 10) if n != 4))
            with ZipFile(root / "24.zip", "w") as archive:
                archive.writestr("verdicts.jsonl", "".join(json.dumps(dict(pr=n, head=head, t=when, verdict="rejected",
                                                                           reason=f"reason {n}")) + "\n"
                                                           for n in range(1, 10)))
            env = {**os.environ, "ROOT": str(root), "START": str(start), "FLOOR": str(start-10800), "REPO": "test/repo",
                   "PATH": str(root/"bin")+":"+os.environ["PATH"]}
            def poll():
                return subprocess.check_output(["bash", str(src / "tools/batch_verdicts.sh")], env=env, text=True)
            self.assertEqual(poll(), "")
            gate.write_text(f"42 {start - 1}\n")
            self.assertEqual(poll(), "")
            gate.write_text(f"42 {start+600}\n")
            (root / "budget_low").touch()
            self.assertEqual(poll(), "")
            (root / "budget_low").unlink()
            # The wrong originating workflow can never hydrate a result.
            (root / "run").write_text(json.dumps({**run, "event": "pull_request"}))
            self.assertEqual(poll(), "")
            self.assertNotIn("artifacts/24/zip", (root / "api-calls").read_text())
            (root / "run").write_text(json.dumps(run))
            self.assertEqual(poll(), row(2))
            self.assertEqual({p.name for p in (root / "batch").iterdir()}, {f"b1-{head[:12]}", f"b2-{head[:12]}"})
            self.assertEqual(json.loads((root / "batch" / f"b1-{head[:12]}" / "verdict.json").read_text())["reason"], "reason 1")
            (root / "queue.tsv").write_text(row(1) + row(2))
            self.assertEqual(poll(), "")
            self.assertEqual((root / "api-calls").read_text().count("artifacts/24/zip"), 1)
            self.assertFalse(any(p.name.startswith("pr.2.") for p in (root / "done").iterdir()))
            with (root / "refs").open("a") as refs:
                refs.write(f"{merge}\trefs/pull/4/merge\n")
            self.assertEqual(poll(), row(4))
            self.assertEqual((root / "api-calls").read_text().count("artifacts/24/zip"), 1)

            # Historical run 42 also contains a row for PR 9. The frozen
            # checkpoint names 43, so only that run's bytes are eligible.
            row9 = row(9).replace("runs/42", "runs/43")
            with (root / "restored-queue.tsv").open("a") as restored:
                restored.write(row9)
            (root / "run43").write_text(json.dumps({**run, "id": 43}))
            (root / "list43").write_text(json.dumps(dict(total_count=1, artifacts=[
                {**artifact, "id": 25, "workflow_run": {"id": 43}}])))
            with ZipFile(root / "25.zip", "w") as archive:
                archive.writestr("verdicts.jsonl", json.dumps(dict(pr=9, head=head, t=when,
                    verdict="rejected", reason="from run 43")) + "\n")
            gate.write_text(f"42 {start+600}\n43 {start+600}\n43 {start+600}\n")
            self.assertNotIn(row9, poll())
            gate.write_text(f"42 {start+600}\n43 {start+600}\n")
            self.assertIn(row9, poll())
            self.assertEqual(json.loads((root / "batch" / f"b9-{head[:12]}" / "verdict.json").read_text())["reason"],
                             "from run 43")
            self.assertEqual((root / "api-calls").read_text().count("artifacts/25/zip"), 1)
            self.assertFalse((root / "done" / f"pr.9.{head}").exists())

    def test_read_shards_until_time_is_spent(self):
        # A cold runner reads every shard of a recovered run it has time for in one pass, across runs, instead of 4
        # of one run (30 Nov: about 3 hours for 7 runs of 64 shards, again on every runner); and none once spent.
        src = Path(__file__).resolve().parents[1]
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for d in ("base/tools", "base/.github", "done", "bin", "batchv/runs", "batchv/art"):
                (root / d).mkdir(parents=True)
            shutil.copy(src / "tools/batch_handover.py", root / "base/tools")
            gh = root / "bin/gh"
            gh.write_text("""#!/bin/sh
echo "$2" >> "$ROOT/api-calls"
case "$2" in
  *'actions/artifacts?per_page='*) exit 0 ;;
  *'actions/runs/'[0-9][0-9]) cat "$ROOT/run.${2##*/}" ;;
  *'runs/'[0-9][0-9]'/artifacts?'*) r=${2#*runs/}; cat "$ROOT/list.${r%%/*}" ;;
  *'actions/artifacts/'*'/zip') a=${2#*artifacts/}; cat "$ROOT/${a%%/*}.zip" ;;
  *) exit 2 ;;
esac
""")
            gh.chmod(0o755)
            git = root / "bin/git"
            git.write_text('#!/bin/sh\ncat "$ROOT/refs"\n')
            git.chmod(0o755)
            when = int(time.time()) - 15000
            start = when + 15000
            stamp = datetime.fromtimestamp(when, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            head, merge = "a" * 40, "b" * 40
            (root / "batchv/last_full").write_text(str(start))
            rows, refs = [], []
            for run in (42, 43):
                (root / f"run.{run}").write_text(json.dumps(dict(
                    id=run, status="completed", event="schedule", path=".github/workflows/batch-check.yml",
                    head_branch="main", repository={"full_name": "test/repo"}, head_repository={"full_name": "test/repo"})))
                ids = [run * 100 + k for k in range(10)]
                (root / f"list.{run}").write_text(json.dumps(dict(total_count=10, artifacts=[
                    dict(id=a, name=f"bv-{a % 100}", expired=False, workflow_run={"id": run}) for a in ids])))
                for a in ids:
                    with ZipFile(root / f"{a}.zip", "w") as archive:
                        archive.writestr("verdicts.jsonl", json.dumps(dict(pr=a, head=head, t=when, verdict="accepted",
                                                                           reason="")) + "\n")
                    url = f"https://github.com/test/repo/actions/runs/{run}"
                    rows.append(f"b{a}-{head[:12]}\t{head}\t3\t{url}#pr-{a}-{head[:12]}\t{stamp}\tsuccess\tbatch #{a}\tbatch\n")
                    refs += [f"{head}\trefs/pull/{a}/head\n", f"{merge}\trefs/pull/{a}/merge\n"]
            (root / "refs").write_text("".join(refs))
            (root / "queue.tsv").write_text("")
            (root / "restored-queue.tsv").write_text("".join(rows))
            (root / "base/.github/merger-batch-recovery").write_text(f"42 {start + 600}\n43 {start + 600}\n")
            env = {**os.environ, "ROOT": str(root), "START": str(start), "FLOOR": str(start - 10800), "REPO": "test/repo",
                   "PATH": str(root / "bin") + ":" + os.environ["PATH"]}
            out = subprocess.check_output(["bash", str(src / "tools/batch_verdicts.sh")], env=env, text=True)
            self.assertEqual(sorted(out.splitlines(keepends=True)), sorted(rows))
            self.assertEqual((root / "api-calls").read_text().count("/zip"), 20)
            # Spent: a pass whose time is gone starts no read.
            sys.path.insert(0, str(root / "base/tools"))
            import batch_handover
            directory = root / "batchv/historical/44"
            spent = list(batch_handover.fetch_historical_sources(
                root, "test/repo", [(directory, "u", {}, set(), start + 600)], time.monotonic() + 1))
            self.assertEqual(spent, [])
            self.assertFalse(directory.exists())


if __name__ == "__main__":
    unittest.main()
