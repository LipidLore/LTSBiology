"""Recheck the exact reviewed revisions immediately before grouped publication."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from collections import namedtuple

sys.path.insert(0, str(Path(__file__).resolve().parent))
from current_revisions import query_for, validate


def eligible_group(repo, commit, members, read, held):
    """Return true only when every member is still eligible at the built base."""
    if not 1 <= len(members) <= 32 or len({member.pr for member in members}) != len(members):
        return False
    if any(member.pr in held for member in members):
        return False
    result = validate(repo, read(members), members)
    return result is not None and result.main == commit and len(result.current) == len(members)


def github_state(repo, batch, *, allow_missing=False):
    owner, name = repo.split('/')
    body = dict(query=query_for(member.pr for member in batch),
                variables=dict(owner=owner, name=name))
    # Match the workflow's exported gh wrapper and installation budget.
    result = subprocess.run(['bash', '-c', 'gh api graphql --input -'], input=json.dumps(body),
                            capture_output=True, text=True, timeout=8)
    if result.returncode and not allow_missing:
        result.check_returncode()
    response = json.loads(result.stdout)
    if result.returncode and not response.get('errors'):
        result.check_returncode()
    return response


def planning_subset(repo, main, members, read, held):
    """Identify rows to rebuild. A partial response never authorizes a push."""
    if not 1 <= len(members) <= 64 or len({member.pr for member in members}) != len(members):
        return None
    eligible = []
    try:
        for start in range(0, len(members), 32):
            chunk = members[start:start + 32]
            response = read(chunk)
            repository = response['data']['repository']
            aliases = {f'p{member.pr}' for member in chunk}
            missing = set()
            for error in response.get('errors', []):
                path = error.get('path')
                if (error.get('type') != 'NOT_FOUND' or not isinstance(path, list) or len(path) != 2
                        or path[0] != 'repository' or path[1] not in aliases or repository[path[1]] is not None):
                    return None
                missing.add(path[1])
            visible = [member for member in chunk if f'p{member.pr}' not in missing]
            result = validate(repo, dict(data=response['data']), visible)
            if result is None or result.main != main:
                return None
            eligible.extend(member for member in visible
                            if member.pr not in held and (member.pr, member.head) in result.current)
    except (AttributeError, KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError):
        return None
    return eligible


def eligible_chain(repo, main, members, read, held, deferred=None):
    """Require complete positive evidence for every member of the rebuilt chain."""
    eligible = planning_subset(repo, main, members, read, held)
    if eligible is None:
        return False
    if deferred is not None:
        confirmed = {(member.pr, member.head) for member in eligible}
        deferred.extend(member for member in members if (member.pr, member.head) not in confirmed)
    return len(eligible) == len(members)


def hold_list(repo, commit):
    # Read the hold rules from the actual proposed first parent. If main moves
    # while GitHub answers, the ordinary non-forced push must refuse the chain.
    entry = subprocess.check_output(
        ['git', '-C', repo, 'ls-tree', commit, '--', 'tools/merger_hold.txt'],
        text=True, timeout=5)
    if not entry:
        return set()
    if not entry.endswith('\ttools/merger_hold.txt\n') or '\n' in entry[:-1] or ' blob ' not in entry:
        raise ValueError('invalid hold file on main')
    held = subprocess.check_output(
        ['git', '-C', repo, 'show', commit + ':tools/merger_hold.txt'],
        text=True, timeout=5)
    # Match the existing trusted worker's handling of text and comments.
    numbers = [re.sub(r'[^0-9]', '', line.partition('#')[0]) for line in held.splitlines()]
    return {int(number) for number in numbers if re.fullmatch(r'[1-9][0-9]{0,8}', number)}


def validate_before_push(repo, github_repo, main, members, workspace):
    if (not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', github_repo)
            or not re.fullmatch(r'[0-9a-f]{40}', main)
            or (Path(workspace) / 'budget_low').exists()):
        return False
    try:
        return eligible_group(github_repo, main, members,
                              lambda batch: github_state(github_repo, batch),
                              hold_list(repo, main))
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def read_candidates(spool, results, requests):
    # Every selected request must have a usable result before any can settle.
    rows = [line.split('\t', 2) for line in results.read_text().splitlines()]
    if ([row[0] for row in rows] != requests or
            any(len(row) != 3 or row[1] not in ('OK', 'RULE') for row in rows)):
        raise ValueError('group has incomplete results')
    member = namedtuple('Member', ('pr', 'head'))
    candidates = []
    for request in requests:
        match = re.fullmatch(r'[0-9]+\.([1-9][0-9]{0,8})\.([0-9]+)\.handoff', request)
        if not match:
            raise ValueError('invalid handoff request')
        pr, head, _, _, pid, _, _ = (spool / request).read_text().strip().split('\t')
        if pr != match[1] or pid != match[2]:
            raise ValueError('request differs from its owner')
        os.kill(int(pid), 0)
        candidates.append(member(int(pr), head))
    return candidates


if __name__ == '__main__':
    repo, github_repo, main, spool, results, workspace, *requests = sys.argv[1:]
    try:
        members = read_candidates(Path(spool), Path(results), requests)
    except (OSError, ValueError):
        sys.exit(1)
    sys.exit(not validate_before_push(repo, github_repo, main, members, workspace))
