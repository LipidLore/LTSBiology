"""Journal a verified grouped push and recover its credit requests."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

REF = 'refs/heads/merger-writer-receipts'
OID = re.compile(r'[0-9a-f]{40}')
NUMBER = re.compile(r'[1-9][0-9]{0,8}')
IDENTITY = ('-c', 'user.name=oma-merger', '-c', 'user.email=oma-merger@users.noreply.github.com')


def git(repo, *args, data=None):
    return subprocess.check_output(['git', '-C', repo, *args], input=data, timeout=25)


def remote_receipt(repo):
    result = git(repo, 'ls-remote', '--refs', 'origin', REF).decode('ascii').splitlines()
    if not result:
        return None
    if len(result) == 1:
        oid, ref = result[0].split('\t')
        if OID.fullmatch(oid) and ref == REF:
            return oid
    raise ValueError('invalid remote writer receipt ref')


def read_group(repo, spool, results, main, tip):
    return verify_members(repo, group_members(spool, results), main, tip)


def group_members(spool, results):
    members, seen = [], set()
    for line in results.read_text().splitlines():
        name, status, sha = line.split('\t', 2)
        if status != 'OK':
            continue
        if not re.fullmatch(r'[0-9]+\.[1-9][0-9]{0,8}\.[0-9]+(?:\.handoff)?', name) or not OID.fullmatch(sha):
            raise ValueError('invalid grouped result')
        pr, head, _ = (spool / name).read_text().split('\t', 2)
        if not NUMBER.fullmatch(pr) or pr in seen or not OID.fullmatch(head):
            raise ValueError('invalid or duplicate group member')
        members.append([pr, head, sha])
        seen.add(pr)
    return members


def verify_members(repo, members, main, tip):
    if not OID.fullmatch(main) or not OID.fullmatch(tip) or main == tip:
        raise ValueError('invalid group boundary')
    if not 1 <= len(members) <= 60 or members[-1][2] != tip:
        raise ValueError('group is incomplete')
    ordered = git(repo, 'log', '--stdin', '--no-walk=unsorted', '--format=%H %P',
                  data=('\n'.join(member[2] for member in members) + '\n').encode('ascii'))
    expected = [f'{sha} {parent} {head}' for (_, head, sha), parent in
                zip(members, [main, *(member[2] for member in members[:-1])], strict=True)]
    if ordered.decode('ascii').splitlines() != expected:
        raise ValueError('group has different merge parents')
    return members


def prepare(repo, spool, results, main, tip):
    members = read_group(repo, spool, results, main, tip)
    previous = remote_receipt(repo)
    if previous is not None:
        git(repo, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', '--depth=1', 'origin', REF)
        git(repo, 'cat-file', '-e', previous + '^{commit}')
    print(write_receipt(repo, main, tip, members, previous))


def write_receipt(repo, main, tip, members, previous):
    body = json.dumps(dict(version=1, base=main, tip=tip, members=members), separators=(',', ':'))
    blob = git(repo, 'hash-object', '-w', '--stdin', data=body.encode('ascii')).strip()
    tree = git(repo, 'mktree', data=b'100644 blob ' + blob + b'\tgroup.json\n').decode('ascii').strip()
    parents = ['-p', previous] if previous is not None else []
    return git(repo, *IDENTITY, 'commit-tree', tree, *parents, '-m', 'Merger writer receipt').decode('ascii').strip()


def prepare_chain(repo, spool, results, main, tip, previous):
    """Prepare compatible receipt segments for one atomic publication."""
    members = group_members(spool, results)
    if not 1 <= len(members) <= 64 or members[-1][2] != tip:
        raise ValueError('publisher group is incomplete')
    for start in range(0, len(members), 32):
        segment = members[start:start + 32]
        tip = segment[-1][2]
        verify_members(repo, segment, main, tip)
        previous = write_receipt(repo, main, tip, segment, previous)
        main = tip
    return previous


def read_receipt(repo, commit):
    group = json.loads(git(repo, 'show', commit + ':group.json'))
    if group['version'] != 1 or not OID.fullmatch(group['base']) or not OID.fullmatch(group['tip']):
        raise ValueError('unknown or invalid group receipt')
    members = group['members']
    if (not 1 <= len(members) <= 60 or members[-1][2] != group['tip']
            or any(not NUMBER.fullmatch(pr) or not OID.fullmatch(head) or not OID.fullmatch(sha)
                   for pr, head, sha in members) or len({member[0] for member in members}) != len(members)):
        raise ValueError('invalid writer receipt members')
    return [' '.join(member) for member in members]


def recover(repo, credit_inbox, cursor_file):
    tip = remote_receipt(repo)
    try:
        cursor = cursor_file.read_text().strip()
    except FileNotFoundError:
        cursor = None
    if cursor == tip:
        return
    if tip is None:
        raise ValueError('writer receipt ref disappeared')
    if cursor is not None and not OID.fullmatch(cursor):
        raise ValueError('invalid writer receipt cursor')
    # A stale checkpoint must retain its position. Stop if the entire interval
    # cannot be recovered, rather than advancing past unseen credit requests.
    git(repo, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', '--depth=512', 'origin', REF)
    chain = git(repo, 'log', '--first-parent', '--max-count=512', '--format=%H', tip).decode('ascii').splitlines()
    if cursor is not None:
        chain = chain[:chain.index(cursor)]
    elif len(chain) == 512:
        raise ValueError('writer receipt history exceeds the recovery window')
    if not chain:
        raise ValueError('missing receipt history')
    pending = dict.fromkeys(record for commit in reversed(chain) for record in read_receipt(repo, commit))
    if pending:
        with credit_inbox.open('ab', buffering=0) as stream:
            stream.write(('\n'.join(pending) + '\n').encode('ascii'))
            os.fsync(stream.fileno())
    staged = cursor_file.with_suffix('.new')
    with staged.open('w') as stream:
        stream.write(tip + '\n')
        stream.flush()
        os.fsync(stream.fileno())
    staged.replace(cursor_file)
    return len(pending)


if __name__ == '__main__':
    action, repo, *args = sys.argv[1:]
    if action == 'prepare':
        spool, results, main, tip = args
        prepare(repo, Path(spool), Path(results), main, tip)
    elif action == 'confirm':
        sys.exit(remote_receipt(repo) != args[0])
    elif action == 'recover':
        inbox, cursor = map(Path, args)
        count = recover(repo, inbox, cursor)
        if count:
            print(f'writer receipts: recovered {count} credit requests')
    else:
        raise SystemExit('unknown writer receipt operation')
