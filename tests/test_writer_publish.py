"""Exercise the dedicated publisher against a disposable remote."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

TOOLS = Path(__file__).resolve().parents[1] / 'tools'
sys.path.insert(0, str(TOOLS))
import writer_publish as writer


class PublisherTest(unittest.TestCase):
    github = 'fixture/repository'

    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.repo = self.root / 'base'
        self.remote = self.root / 'remote.git'
        writer.git(self.root, 'init', '-q', '-b', 'main', self.repo)
        writer.git(self.root, 'init', '-q', '--bare', '-b', 'main', self.remote)
        self.git('config', 'user.name', 'Writer test')
        self.git('config', 'user.email', 'writer@example.test')
        self.git('remote', 'add', 'origin', self.remote.as_uri())
        (self.repo / 'tools').mkdir()
        for name in ('lint.py', 'prooflen.py', 'group_commits.py'):
            shutil.copy(TOOLS / name, self.repo / 'tools' / name)
        (self.repo / 'tools/merge_by_git').touch()
        (self.repo / 'data').mkdir()
        (self.repo / 'data/catalog.json').write_text(json.dumps({'problems': [
            dict(id=f'known{pr}', kind='known', module='Example', decl='Example.target') for pr in (1, 2, 3)]}))
        self.git('add', '.')
        self.git('commit', '-qm', 'main')
        self.main = self.git('rev-parse', 'HEAD')
        tree = self.git('mktree', data='')
        owner = self.git('commit-tree', tree, '-m', 'owner')
        self.git('push', '-q', 'origin', f'{self.main}:{writer.MAIN}', f'{owner}:{writer.OWNER}')
        self.tips = writer.remote_tips(self.repo)
        self.rows = []
        for pr in (1, 2, 3):
            self.git('switch', '-q', '--detach', self.main)
            path = f'proofs/known{pr}.lean'
            file = self.repo / path
            file.parent.mkdir(exist_ok=True)
            file.write_text('import Example\n\ntheorem OMA.solution : type_of% @Example.target := by\n  exact?\n')
            self.git('add', path)
            self.git('commit', '-qm', f'proof {pr}')
            head = self.git('rev-parse', 'HEAD')
            self.rows.append(dict(id=pr, pr=pr, head=head, path=path, mode='new', checked_base=self.main,
                                  policy_tree=self.git('rev-parse', f'{self.main}:tools'),
                                  blob=self.git('rev-parse', f'{head}:{path}')))
        self.git('switch', '-q', 'main')

    def setup_handoff(self):
        shared = self.root / 'base/.github'
        shared.mkdir()
        (self.root / 'done').mkdir()
        (self.root / 'review-rows').mkdir()
        order = self.root / 'order'
        order.mkdir()
        deadline = int(time.time()) + 300
        (shared / 'merger-dedicated-writer').write_text(f'use 8 {deadline} 32\n')
        (shared / 'merger-review-order').write_text(f'use {deadline}\n')
        private = self.root / 'publisher/base'
        shutil.copytree(self.repo, private)
        for row in self.rows:
            row['queue_row'] = f"{100+row['pr']}\t{row['head']}\t1\turl\ttime\tsuccess\tcheck-proof #{row['pr']}"
            self.git('push', '-q', 'origin', f"{row['head']}:refs/pull/{row['pr']}/head")
        return private, order, deadline

    def git(self, *args, **kwargs):
        return writer.git(self.repo, *args, **kwargs)

    def read(self, members, missing=None):
        state = {f'p{member.pr}': dict(number=member.pr, state='OPEN', isDraft=False,
                                      baseRefName='main', headRefOid=member.head) for member in members}
        reply = dict(data=dict(repository=dict(nameWithOwner=self.github,
                         ref=dict(name='main', target=dict(oid=self.main)), **state)))
        if missing is not None and f'p{missing}' in state:
            reply['data']['repository'][f'p{missing}'] = None
            reply['errors'] = [dict(type='NOT_FOUND', path=['repository', f'p{missing}'])]
        return reply

    def prepare(self):
        return writer.prepare(self.repo, self.github, self.tips, self.rows,
                              lambda members: self.read(members, missing=1), lambda row: True, {}, self.root)

    def test_publisher_rechecks_the_shared_push_gap_at_transport(self):
        private, _, _ = self.setup_handoff()
        config = self.repo / '.github/merger-push-gap'
        (private / '.github/merger-push-gap').write_text('90\n')
        (self.root / 'writer-block-main').touch()
        (self.root / 'writer-next-push').write_text(f'{int(time.time()) + 60}\n')
        config.write_text('90\n')
        clock = self.root / 'writer-clock'
        clock.write_text(f'{int(time.time()) - 120}\n')
        ref = 'refs/heads/pacing-test'
        with patch.dict(os.environ, GITHUB_WORKSPACE=str(self.root), OMA_WRITER_CLOCK=str(clock)):
            self.assertTrue(writer.pacing_ready())
            config.write_text('300\n')
            self.assertFalse(writer.pacing_ready())
            with self.assertRaises(subprocess.CalledProcessError) as refusal:
                writer.locked_transport(private, 'push', '-q', 'origin', f'{self.main}:{ref}')
            self.assertEqual(refusal.exception.returncode, 75)
            self.assertEqual(self.git('ls-remote', 'origin', ref), '')
            clock.write_text(f'{int(time.time()) - 300}\n')
            self.assertTrue(writer.pacing_ready())
            writer.locked_transport(private, 'push', '-q', 'origin', f'{self.main}:{ref}')
            self.assertEqual(self.git('ls-remote', 'origin', ref), f'{self.main}\t{ref}')
            self.assertFalse(writer.pacing_ready())

    def test_rebuilt_chain_is_verified_then_atomically_published(self):
        plan, rows = self.prepare()
        self.assertEqual([row['pr'] for row in rows], [2, 3])
        self.assertEqual(writer.remote_tips(self.repo), self.tips)
        self.assertFalse((self.repo / 'proofs/known2.lean').exists())
        with patch.object(writer, 'store', return_value='f') as store:
            self.assertFalse(writer.publish(self.repo, self.github, plan, rows, self.root, self.read, lambda row: True))
            store.assert_called_once_with('SELECT merger_handoff.cooled_down();')
        with patch.object(writer, 'store', return_value='t') as store:
            self.assertFalse(writer.publish(self.repo, self.github, plan, rows, self.root,
                                            lambda members: self.read(members, missing=2), lambda row: True))
            store.assert_called_once_with('SELECT merger_handoff.cooled_down();')
        with patch.object(writer, 'store', return_value='t') as store:
            self.assertTrue(writer.publish(self.repo, self.github, plan, rows, self.root, self.read, lambda row: True))
            self.assertEqual(store.call_count, 3)
        remote = writer.remote_tips(self.repo)
        self.assertEqual(remote, {writer.MAIN: plan['main_after'], writer.JOURNAL: plan['journal_after'],
                                  writer.OWNER: plan['owner_after']})
        before = self.main
        for row, member in zip(rows, plan['members'], strict=True):
            self.assertEqual(self.git('show', '-s', '--format=%P', member['merge']), f"{before} {row['head']}")
            self.assertEqual(self.git('diff', '--name-only', before, member['merge']), row['path'])
            self.assertEqual(self.git('rev-parse', f"{member['merge']}:{row['path']}"), row['blob'])
            before = member['merge']

    def test_unknown_older_turn_and_diff_cannot_authorize_a_plan(self):
        self.assertIsNone(writer.prepare(self.repo, self.github, self.tips, self.rows, self.read,
                                         lambda row: False, {}, self.root))
        (self.repo / 'data/catalog.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'clean checkout'):
            self.prepare()

    def test_disabling_git_writer_stops_durable_admission_and_publication(self):
        _, _, deadline = self.setup_handoff()
        self.assertEqual(writer.control(self.root, deadline), (32, deadline))
        self.git('rm', '-q', 'tools/merge_by_git')
        self.git('commit', '-qm', 'disable git writer')
        self.tips[writer.MAIN] = self.main = self.git('rev-parse', 'HEAD')
        self.assertIsNone(writer.control(self.root, deadline))
        plan = {f'{name}_{phase}': self.tips[ref] for name, ref in
                (('main', writer.MAIN), ('journal', writer.JOURNAL), ('owner', writer.OWNER))
                for phase in ('before', 'after')}
        with patch.object(writer, 'store') as store:
            self.assertFalse(writer.publish(self.repo, self.github, plan, self.rows, self.root,
                                            self.read, lambda row: True))
        store.assert_not_called()

    def test_ordinary_turn_blocks_only_its_own_file(self):
        _, order, _ = self.setup_handoff()
        older = order / '0001.lock'
        older.touch()
        older.with_suffix('.lock.row').write_text('80.1\n')
        older.with_suffix('.lock.path').write_text('proofs/known2.lean\n')
        pr_dir = self.root / 'review-rows/.pr'
        pr_dir.mkdir()
        (pr_dir / '80.1').write_text('1\n')
        (pr_dir.parent / '80.1').write_text(f"80\t{'a'*40}\t1\turl\ttime\tsuccess\tcheck-proof #1\n")
        blockers = writer.writer_blockers(self.root, order, [])
        self.assertFalse(writer.writer_turn_clear(blockers, 2, 'proofs/known2.lean'))
        self.assertTrue(writer.writer_turn_clear(blockers, 2, 'proofs/known3.lean'))
        self.assertEqual(writer.scan_candidates(self.rows, 2, blockers, set()),
                         ([self.rows[0], self.rows[2]], 3, 1, 'full'))
        older.with_suffix('.lock.path').unlink()
        blockers = writer.writer_blockers(self.root, order, [])
        self.assertFalse(writer.writer_turn_clear(blockers, 2, 'proofs/known3.lean'))

    def test_scan_fills_past_blocked_files_and_preserves_first_sibling(self):
        rows = [dict(pr=n, head=f'{n:040x}', path=f'proofs/{n}.lean') for n in range(1, 66)]
        blocked = [(0, row['path']) for row in rows[:31]]
        deferred = {writer.Revision(rows[31]['pr'], rows[31]['head'])}
        rows.insert(32, dict(pr=100, head='a' * 40, path=rows[31]['path']))
        self.assertEqual(writer.scan_candidates(rows, 32, blocked, deferred),
                         (rows[33:65], 65, 32, 'full'))
        self.assertEqual(writer.scan_candidates(rows[:36], 32, blocked, deferred),
                         (rows[33:36], 36, 32, 'queue-exhausted'))
        with patch.object(writer, 'SCAN_LIMIT', 35):
            self.assertEqual(writer.scan_candidates(rows, 32, blocked, deferred),
                             (rows[33:35], 35, 32, 'scan-limit'))

    def test_failed_final_members_leave_other_files_publishable(self):
        private, order, deadline = self.setup_handoff()
        calls = []

        def read(members):
            calls.append([member.pr for member in members])
            if len(calls) == 2:
                changed = self.read(members, missing=1)
                changed['data']['repository']['p2']['headRefOid'] = 'a' * 40
                return changed
            return self.read(members)

        publisher = writer.Publisher(self.root, order, private, self.github, deadline,
                                     self.root / 'main.lock', read, lambda: True, None)
        with (patch.object(writer, 'store', return_value='t'),
              patch.object(writer, 'current_plan', return_value=None),
              patch.object(writer, 'waiting', return_value=self.rows),
              patch.object(writer, 'restore_completed')):
            publisher.tick()
            fenced = writer.remote_tips(private)
            self.assertEqual(fenced[writer.MAIN], self.main)
            self.assertIsNone(fenced[writer.JOURNAL])
            self.assertEqual({member.pr for member in publisher.deferred}, {1, 2})
            publisher.tick()
        self.assertEqual(calls, [[1, 2, 3], [1, 2, 3], [3], [3]])
        after = writer.remote_tips(private)
        self.assertEqual(writer.git(private, 'diff', '--name-only', self.main, after[writer.MAIN]),
                         self.rows[2]['path'])

    @unittest.skipUnless(os.environ.get('OMA_TEST_WRITER_LIFECYCLE_DB') == '1', 'requires isolated Postgres fixture')
    def test_process_replacement_after_lost_push_and_confirmation_reply(self):
        private, order, deadline = self.setup_handoff()
        from writer_admission import offer, review_state, snapshot

        def transport(*args):
            # While metadata and transport run, ordinary admission must wait.
            with writer.exclusive(self.root / 'writer-dispatch.lock') as acquired:
                self.assertFalse(acquired)
            writer.git(private, *args)
            raise subprocess.TimeoutExpired('git push', 35)

        def publisher(send):
            return writer.Publisher(self.root, order, private, self.github, deadline, self.root / 'main.lock',
                                    self.read, lambda: True, send)

        original = publisher(transport)
        original.tick()
        self.assertTrue((self.root / 'writer-publisher-ready').is_file())
        for row in self.rows:
            self.assertEqual(offer(row, 8), 'acknowledged')

        real_store = writer.store

        def missed_reply(sql):
            if 'merger_handoff.confirm(' in sql:
                raise RuntimeError('database reply unavailable')
            return real_store(sql)

        with patch.object(writer, 'store', side_effect=missed_reply):
            with self.assertRaisesRegex(RuntimeError, 'database reply unavailable'):
                original.tick()
        self.assertTrue((self.root / 'writer-block-main').exists())
        self.assertIsNotNone(writer.current_plan())
        self.assertFalse(list((self.root / 'done').glob('pr.*')))

        # The successor inspects the actual Git receipts before permitting a
        # second attempt or any ordinary writer to reuse the cooldown.
        successor = publisher(lambda *_: self.fail('recovery opened transport'))
        successor.tick()
        self.assertIsNone(writer.current_plan())
        self.assertEqual(real_store('SELECT merger_handoff.cooled_down();'), 'f')
        self.assertTrue((self.root / 'writer-block-main').exists())
        self.assertEqual(len(list((self.root / 'done').glob('pr.*'))), 3)
        for row in self.rows:
            self.assertEqual(review_state(row['pr'], row['head']), 'merged')
        self.assertEqual(real_store('SELECT count(*) FROM merger_handoff.credit;'), '3')

        cold = self.root / 'cold-runner'
        (cold / 'done').mkdir(parents=True)
        (cold / 'review-rows').mkdir()
        snapshot(cold, restore=True)
        self.assertEqual(len(list((cold / 'done').glob('pr.*'))), 3)
        self.assertFalse(list((cold / 'review-rows').iterdir()))

        extra = self.rows[0] | {'pr': 5, 'queue_row': self.rows[0]['queue_row'].replace('101\t', '105\t', 1)}
        writer.admission(self.root, deadline)
        self.assertEqual(offer(extra, 8), 'acknowledged')
        real_store("UPDATE merger_handoff.publisher SET settled_at = now() - interval '2 minutes', attempted_at = NULL;")
        (self.root / 'base/.github/merger-dedicated-writer').unlink()
        successor.tick()
        self.assertFalse((self.root / 'writer-publisher-ready').exists())
        self.assertFalse((self.root / 'writer-block-main').exists())
        self.assertEqual(review_state(5, extra['head'], extra['path']), 'ordinary')
        self.assertEqual((self.root / 'review-rows/105.1').read_text(), extra['queue_row'] + '\n')
        snapshot(cold, restore=True)
        self.assertEqual((cold / 'review-rows/105.1').read_text(), extra['queue_row'] + '\n')
        self.assertEqual((cold / 'writer-turns/105.1').read_text(), f"5\t{extra['path']}\n")
        from writer_admission import verify_teardown
        from merger_turn import checkpoint

        saved = self.root / 'stopped-checkpoint'
        saved.mkdir()
        (saved / 'queue.tsv').touch()
        (saved / 'done.list').write_text(''.join(f'{p.name}\n' for p in (cold / 'done').iterdir()))
        checkpoint(cold / 'review-rows', saved)
        self.assertIn('credits have not settled', verify_teardown(saved))
        real_store('UPDATE merger_handoff.credit SET acknowledged_at = now();')
        (saved / 'writer-turns.tsv').write_text('')
        self.assertIn('filing-order claim for PR #5', verify_teardown(saved))
        checkpoint(cold / 'review-rows', saved)
        self.assertIsNone(verify_teardown(saved))


if __name__ == '__main__':
    unittest.main()
