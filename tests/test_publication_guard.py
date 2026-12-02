from dataclasses import dataclass
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from publication_guard import eligible_chain, eligible_group, hold_list, planning_subset, validate_before_push


@dataclass(frozen=True)
class Revision:
    pr: int
    head: str


class PublicationGuardTest(unittest.TestCase):
    repo = 'owner/repository'
    main = 'a' * 40

    def setUp(self):
        self.members = [Revision(number, f'{number:040x}') for number in range(1, 33)]

    def response(self, batch, changes=None, main=None):
        rows = {
            f'p{member.pr}': dict(number=member.pr, state='OPEN', isDraft=False,
                                 baseRefName='main', headRefOid=member.head)
            for member in batch
        }
        if changes is not None:
            rows['p1'].update(changes)
        return dict(data=dict(repository=dict(nameWithOwner=self.repo,
                         ref=dict(name='main', target=dict(oid=main or self.main)), **rows)))

    def test_all_members_must_still_match(self):
        self.assertTrue(eligible_group(self.repo, self.main, self.members, self.response, set()))
        for change in ({'state': 'CLOSED'}, {'state': 'MERGED'}, {'isDraft': True},
                       {'baseRefName': 'other'}, {'headRefOid': 'b' * 40}, {'number': 33}):
            with self.subTest(change=change):
                self.assertFalse(eligible_group(self.repo, self.main, self.members,
                                 lambda members: self.response(members, changes=change), set()))
        self.assertFalse(eligible_group(self.repo, self.main, self.members, self.response, {1}))
        self.assertFalse(eligible_group(self.repo, self.main, self.members,
                         lambda members: self.response(members, main='c' * 40), set()))
        self.assertFalse(eligible_group(self.repo, self.main, self.members,
                         lambda members: {**self.response(members), 'errors': [{'type': 'NOT_FOUND'}]}, set()))

    def test_prefers_deferring_to_a_second_snapshot(self):
        extra = Revision(33, 'c' * 40)
        self.assertFalse(eligible_group(self.repo, self.main, [*self.members, extra], self.response, set()))

    def test_partial_group_can_inform_a_rebuild_but_cannot_publish(self):
        rows = [*self.members, Revision(33, 'c' * 40), Revision(34, 'd' * 40)]
        reads = []

        def missing(batch):
            reads.append(len(batch))
            response = self.response(batch)
            if batch[0].pr == 1:
                response['data']['repository']['p1'] = None
                response['errors'] = [{'type': 'NOT_FOUND', 'path': ['repository', 'p1']}]
            else:
                response['data']['repository']['p34']['isDraft'] = True
            return response

        subset = planning_subset(self.repo, self.main, rows, missing, {2})
        self.assertEqual(reads, [32, 2])
        self.assertEqual(subset, rows[2:-1])
        self.assertFalse(eligible_chain(self.repo, self.main, rows, missing, set()))
        self.assertTrue(eligible_chain(self.repo, self.main, subset, self.response, {2}))
        self.assertFalse(eligible_chain(self.repo, self.main, subset,
                         lambda batch: self.response(batch, main='f' * 40), {2}))

    def test_other_graphql_errors_or_moved_main_defer_the_plan(self):
        for error in ({'type': 'RATE_LIMITED', 'path': ['repository', 'p1']},
                      {'type': 'NOT_FOUND', 'path': ['repository', 'ref']},
                      {'type': 'NOT_FOUND', 'path': ['repository', 'p1']}):
            with self.subTest(error=error):
                response = dict(self.response(self.members), errors=[error])
                self.assertIsNone(planning_subset(self.repo, self.main, self.members, lambda batch: response, set()))
        self.assertIsNone(planning_subset(self.repo, self.main, self.members,
                          lambda batch: self.response(batch, main='f' * 40), set()))

    def test_hold_loaded_from_first_parent_and_budget_blocks_remote_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            def git(*args):
                return subprocess.check_output(['git', '-C', temp, *args], text=True).strip()

            git('init', '-q')
            path = root / 'tools/merger_hold.txt'
            path.parent.mkdir()
            path.write_text('# a note\n4 # in review\n')
            git('add', '.')
            git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'hold 4')
            main = git('rev-parse', 'HEAD')
            path.write_text('3\n')
            self.assertEqual(hold_list(temp, main), {4})

            with patch('publication_guard.github_state', side_effect=subprocess.TimeoutExpired('gh', 8)) as read:
                self.assertFalse(validate_before_push(temp, self.repo, main, [self.members[3]], temp))
                read.assert_not_called()
                self.assertFalse(validate_before_push(temp, self.repo, main, [self.members[0]], temp))
                read.assert_called_once()
                (root / 'budget_low').touch()
                read.reset_mock()
                self.assertFalse(validate_before_push(temp, self.repo, main, [self.members[0]], temp))
                read.assert_not_called()


if __name__ == '__main__':
    unittest.main()
