import importlib.util
import unittest
from pathlib import Path

tool = Path(__file__).resolve().parents[1] / "tools/batch_artifacts.py"
spec = importlib.util.spec_from_file_location("batch_artifacts", tool)
artifacts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(artifacts)
REPO = "example/repo"


def stamp(minute):
    return f"2026-11-29T09:{minute:02d}:00Z"


def run(n, minute, status="completed", **overrides):
    row = dict(id=n, status=status, updated_at=stamp(minute), event="push", path=".github/workflows/batch-check.yml",
               head_branch="main", repository={"full_name":REPO}, head_repository={"full_name":REPO})
    return dict(row, **overrides)


def artifact(n, rid, shard, minute, **overrides):
    row = dict(id=n, workflow_run={"id":rid}, name=f"bv-{shard}", expired=False, created_at=stamp(minute))
    return dict(row, **overrides)


class DiscoveryTest(unittest.TestCase):
    def test_partial_wave_older_rerun_and_expired_artifact(self):
        runs = [run(20,30,"queued"), run(19,24), run(2,25), run(1,2),
                run(18,33,event="pull_request"), run(14,33,head_repository={"full_name":"other/repo"})]
        pages = {"workflows/batch-check.yml/runs":{"workflow_runs":runs},
                 "runs/20/artifacts":{"artifacts":[artifact(60,20,0,29)]},
                 "runs/2/artifacts":{"artifacts":[artifact(55,2,1,25), artifact(56,2,2,25,expired=True)]},
                 "runs/19/artifacts":{"artifacts":[artifact(50,19,0,23),artifact(51,19,1,23),artifact(52,19,2,23)]}}
        def read(query):
            endpoint, params = query.split("?")
            self.assertEqual(params, "per_page=100&page=1")
            result = pages.pop(endpoint)
            return dict(result,total_count=len(next(iter(result.values()))))
        latest = artifacts.discover(REPO,3,read)
        self.assertEqual(sorted(latest),[(52,"bv-2",19),(55,"bv-1",2),(60,"bv-0",20)])
        self.assertFalse(pages)

    def test_incomplete_or_changing_pages_raise_before_returning_rows(self):
        records = [{"id":n} for n in range(100)]
        for second in ({"total_count":101, "artifacts":records[:1]},
                       {"total_count":102, "artifacts":[{"id":100}]},
                       {"total_count":101, "artifacts":[]}):
            pages = iter(({"total_count":101, "artifacts":records},second))
            with self.assertRaises(ValueError):
                artifacts.all_rows(lambda _: next(pages),"runs/1/artifacts","artifacts")
        pages = iter(({"total_count":101,"artifacts":records},{"total_count":101,"artifacts":[{"id":101}]}))
        self.assertEqual(len(artifacts.all_rows(lambda _: next(pages),"runs/1/artifacts","artifacts")),101)

    def test_missing_wrong_run_or_inconsistent_artifact_uses_fallback(self):
        for latest in ([],[artifact(9,2,0,10)],[artifact(8,1,0,22)]):
            pages = iter(({"total_count":1,"workflow_runs":[run(1,21)]},{"total_count":len(latest),"artifacts":latest}))
            with self.assertRaises(ValueError):
                artifacts.discover(REPO,1,lambda _:next(pages))


if __name__ == "__main__":
    unittest.main()
