"""Build and acknowledge a durable request from an accepted, re-linted verdict."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qsl, unquote, urlsplit

OID = re.compile(r'[0-9a-f]{40}')
PATH = re.compile(r"(proofs|statements|reductions)/[A-Za-z0-9_.'-]+\.lean")


def git(repo, *args):
    return subprocess.check_output(['git', '-C', repo, *args], text=True, timeout=8).rstrip('\n')


def checked_request(work, row_file, pr, head, path, mode, lint_file):
    repo = work / 'base'
    row = row_file.read_text(encoding='utf-8').removesuffix('\n')
    fields = row.split('\t')
    if (len(fields) not in (7, 8) or row_file.name != f'{fields[0]}.{fields[2]}'
            or fields[1] != head or '\n' in row or '\r' in row
            or not re.fullmatch(r'[1-9][0-9]{0,8}', pr) or not OID.fullmatch(head)
            or not PATH.fullmatch(path) or mode not in ('new', 'replace')
            or mode == 'replace' and not path.startswith('proofs/')):
        raise ValueError('original review row does not match the checked submission')
    evidence = json.loads((work / 'artifact/verdict.json').read_text(encoding='utf-8'))
    lint = json.loads(lint_file.read_text(encoding='utf-8'))
    if (evidence.get('verdict') != 'accepted' or lint.get('ok') is not True
            or lint.get('file') != path or int((work / 'artifact/pr.txt').read_text()) != int(pr)):
        raise ValueError('acceptance or trusted lint evidence is missing')
    checked_base = (work / 'writer-lint-base').read_text().strip()
    lint_inputs = ('data', 'statements', 'reductions', 'content/proposals')
    if (not OID.fullmatch(checked_base)
            or git(repo, 'diff', '--cached', '--name-only', checked_base, '--', *lint_inputs)
            or git(repo, 'diff', '--name-only', '--', *lint_inputs, f':(exclude,literal){path}')
            or git(repo, 'ls-files', '--others', '--exclude-standard', '--', *lint_inputs,
                   f':(exclude,literal){path}')):
        raise ValueError('the lint inputs differ from the identified base')
    # The exact content lint read must also be the blob addressed by the reviewed head.
    blob = git(repo, 'rev-parse', '--verify', f'{head}:{path}')
    if (not OID.fullmatch(blob) or git(repo, 'cat-file', '-t', blob) != 'blob'
            or git(repo, 'hash-object', '--no-filters', '--', path) != blob):
        raise ValueError('the linted file differs from the head blob')
    # Lint can run from a warm checkout. Record the tools it actually used.
    tools = git(repo, 'rev-parse', '--verify', 'HEAD:tools')
    if git(repo, 'diff', '--name-only', 'HEAD', '--', 'tools') or not OID.fullmatch(tools):
        raise ValueError('the trusted lint tools changed in the review checkout')
    return dict(pr=int(pr), head=head, checked_base=checked_base, policy_tree=tools,
                blob=blob, path=path, mode=mode, queue_row=row)


def database_environment():
    env = dict(os.environ, PGCONNECT_TIMEOUT='3')
    url = env.pop('OMA_WRITER_PG_URL', '')
    ca_file = env.pop('OMA_WRITER_PG_CA_FILE', '')
    if not url:
        return env  # Local isolated test fixture.
    parts = urlsplit(url)
    parameters = parse_qsl(parts.query, strict_parsing=True, keep_blank_values=True)
    options = dict(parameters)
    if (parts.scheme not in ('postgresql', 'postgres') or not parts.hostname or not parts.username
            or not parts.password or not parts.path.startswith('/') or not parts.path[1:]
            or parts.fragment or len(parameters) != len(options) or set(options) - {'sslmode'}
            or options.get('sslmode', 'verify-full') not in ('require', 'verify-full')):
        raise ValueError('invalid dedicated writer database URL')
    # libpq accepts native connection fields through the child's environment.
    # Keep credentials out of argv and require a verified TLS endpoint.
    for key in list(env):
        if key.startswith('PG') and key != 'PGCONNECT_TIMEOUT':
            del env[key]
    database = unquote(parts.path[1:])
    if not re.fullmatch(r'[A-Za-z0-9_.-]+', database):
        raise ValueError('invalid dedicated writer database name')
    if ca_file and (not Path(ca_file).is_absolute() or not Path(ca_file).is_file()):
        raise ValueError('invalid dedicated writer CA file')
    env.update(PGHOST=parts.hostname, PGPORT=str(parts.port or 5432), PGDATABASE=database,
               PGUSER=unquote(parts.username), PGPASSWORD=unquote(parts.password), PGSSLMODE='verify-full',
               PGSSLROOTCERT=ca_file or '/etc/ssl/certs/ca-certificates.crt')
    return env


def store(query):
    result = subprocess.run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1'],
                            input=query + '\n', env=database_environment(),
                            capture_output=True, text=True, timeout=8)
    if result.returncode:
        raise RuntimeError('durable acknowledgement could not be confirmed')
    return result.stdout.strip()


def literal(value):
    # Keep validated text out of SQL syntax and connection details out of logs.
    return f"convert_from(decode('{value.encode('utf-8').hex()}', 'hex'), 'UTF8')"


def offer(request, limit):
    if not 1 <= limit <= 512:
        raise ValueError('invalid pending limit')
    wire = literal(json.dumps(request, separators=(',', ':')))
    status = store('SET synchronous_commit = on;\n'
                   f'SELECT merger_handoff.offer({wire}::jsonb, {limit});')
    if status not in ('acknowledged', 'full', 'conflict', 'merged', 'retry', 'closed'):
        raise RuntimeError('invalid durable acknowledgement')
    return status


def review_state(pr, head, path=None):
    if type(pr) is not int or not 0 < pr < 2**31 or not OID.fullmatch(head):
        raise ValueError('invalid review identity')
    if path is not None and not PATH.fullmatch(path):
        raise ValueError('invalid review path')
    status = store(f'SELECT merger_handoff.review_state({pr}, {literal(head)}, '
                   f'{literal(path) if path is not None else "NULL"});')
    if status not in ('pending', 'merged', 'blocked', 'ordinary'):
        raise RuntimeError('invalid durable review state')
    return status


def saved_requests(source='waiting'):
    if source not in ('waiting', 'replay', 'completed'):
        raise ValueError('unknown durable view')
    output = store(f'SELECT row_to_json(r) FROM merger_handoff.{source}() r;')
    reviews = [json.loads(line) for line in output.splitlines()]
    for row in reviews:
        fields = row['queue_row'].split('\t')
        if (len(fields) not in (7, 8) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', fields[0])
                or type(row['pr']) is not int or not 0 < row['pr'] < 10**9
                or '\n' in row['queue_row'] or '\r' in row['queue_row']
                or not re.fullmatch(r'[1-9][0-9]*', fields[2]) or fields[1] != row['head']
                or not OID.fullmatch(row['head'])
                or (not OID.fullmatch(row['merge']) if source == 'completed' else not PATH.fullmatch(row['path']))):
            raise ValueError('invalid original row in the durable review store')
    return reviews


def waiting():
    return saved_requests()


def write(destination, content):
    with tempfile.NamedTemporaryFile(dir=destination.parent, prefix='.' + destination.name + '.',
                                     mode='w', encoding='utf-8', delete=False) as out:
        out.write(content)
    Path(out.name).replace(destination)


def run_key(row):
    run, _, attempt, *_ = row['queue_row'].split('\t')
    return f'{run}.{attempt}'


def restore_request(root, row):
    key = run_key(row)
    turn = root / 'writer-turns' / key
    original = root / 'review-rows' / key
    if original.exists() and original.read_text() != row['queue_row'] + '\n':
        raise ValueError('durable request and saved queue row disagree')
    if not original.exists():
        write(original, row['queue_row'] + '\n')
    turn.parent.mkdir(exist_ok=True)
    write(turn, f"{row['pr']}\t{row['path']}\n")


def restore_completed(root):
    for row in saved_requests('completed'):
        key = run_key(row)
        exact = root / 'done' / f"pr.{row['pr']}.{row['head']}"
        # Record the decision before retiring recovery inputs. The DB remains
        # the authority if the runner dies before saving its next checkpoint.
        if not exact.exists():
            now = int(time.time())
            with (root / 'writer-decisions.log').open('a') as log:
                log.write(f"{now} {row['pr']} {row['head']} {row['merge']}\n")
            exact.touch()
            with (root / 'verdicts.log').open('a') as log:
                log.write(f"{now} {row['pr']}\n")
        (root / 'done' / key).touch()
        (root / 'review-rows' / key).unlink(missing_ok=True)
        (root / 'writer-turns' / key).unlink(missing_ok=True)


def snapshot(root, restore=False):
    """Publish dispatch hints. A cold start also reconstructs the saved inputs."""
    if restore:
        restore_completed(root)
        for row in saved_requests('replay'):
            key = run_key(row)
            if (row['disposition'] == 'retry' and
                    (root / 'done' / f"pr.{row['pr']}.{row['head']}").exists()):
                (root / 'writer-turns' / key).unlink(missing_ok=True)
                continue
            restore_request(root, row)

    hints = []
    for row in waiting():
        hints.append(f"{row['pr']}.{row['head']}\t{run_key(row)}\n")
    write(root / 'writer-pending.tsv', ''.join(hints))


def verify_teardown(checkpoint):
    """Check a saved merger checkpoint after admission and publication have stopped."""
    ready = store("""
        SELECT (admit_until IS NULL OR admit_until <= statement_timestamp())
            AND merger_handoff.cooled_down()
            AND NOT EXISTS (SELECT FROM merger_handoff.waiting())
            AND NOT EXISTS (SELECT FROM merger_handoff.credit WHERE acknowledged_at IS NULL)
        FROM merger_handoff.publisher WHERE singleton;
    """)
    if ready != 't':
        return 'admission, publication, pending reviews, or credits have not settled'
    done = set((checkpoint / 'done.list').read_text().splitlines())
    queue = set((checkpoint / 'queue.tsv').read_text().splitlines())
    turns = set((checkpoint / 'writer-turns.tsv').read_text().splitlines())
    for row in saved_requests('completed'):
        if f"pr.{row['pr']}.{row['head']}" not in done:
            return f"checkpoint is missing the publication receipt for PR #{row['pr']}"
    for row in saved_requests('replay'):
        if f"pr.{row['pr']}.{row['head']}" in done:
            continue
        key = run_key(row)
        if key in done or row['queue_row'] not in queue or f"{key}\t{row['pr']}\t{row['path']}" not in turns:
            return f"checkpoint is missing the retry or filing-order claim for PR #{row['pr']}"
    return None


def main(args):
    action, *arguments = args
    if action == 'preflight' and not arguments:
        if not os.environ.get('OMA_WRITER_PG_URL') or store('SELECT merger_handoff.cooled_down() IS NOT NULL;') != 't':
            sys.exit('dedicated writer database preflight failed')
        print('Dedicated writer database: verified TLS and migration 028 available')
        return
    if action == 'verify-teardown':
        checkpoint, = arguments
        if issue := verify_teardown(Path(checkpoint)):
            sys.exit(f'Dedicated writer teardown blocked: {issue}')
        print('Dedicated writer teardown checks passed')
        return
    if action == 'state':
        pr, head, *path = arguments
        print(review_state(int(pr), head, *path))
        return
    if action in ('snapshot', 'restore'):
        root, = arguments
        snapshot(Path(root), restore=action == 'restore')
        return
    work, original, pr, head, path, mode, lint, *options = arguments
    request = checked_request(Path(work), Path(original), pr, head, path, mode, Path(lint))
    if action == 'inspect' and not options:
        print(json.dumps(request, separators=(',', ':')))
    elif action == 'offer' and len(options) == 1:
        print(offer(request, int(options[0])))
    else:
        raise ValueError('invalid admission command')


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, AttributeError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        # Database and Git diagnostics can include connection or input details.
        print(f'writer admission deferred ({type(error).__name__})', file=sys.stderr)
        sys.exit(1)
