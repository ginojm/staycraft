#!/usr/bin/env python3
"""Preserve a dedicated verification policy across releases; never send money.

Standard library only. Secrets in the main .env are preserved verbatim and never
printed. Installation defaults to disabled; a missing persistent policy fails closed.
"""
import argparse
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from uuid import UUID, uuid4

DEFAULTS = {
    'ENABLE_PAYOUTS': 'false',
    'ENABLE_PAYOUT_TEST': 'false',
    'PAYOUT_TEST_OWN_FUNDS_APPROVED': 'false',
    'PAYOUT_TEST_BUDGET_CENTS': '0',
    'PAYOUT_TEST_MAX_FEE_CENTS': '0',
    'PAYOUT_TEST_APPROVER_IDS': '',
    'PAYOUT_TEST_FUNDING_ACCOUNT': '',
    'PAYOUT_TEST_ACCOUNTING_POLICY_REFERENCE': '',
}
ASSIGNMENT = re.compile(r'^\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=(.*)$')
MARKER = '# STAYCRAFT PAYOUT VERIFICATION POLICY HOOK'


def scalar(raw):
    value = raw.strip()
    if value.startswith(('"', "'")):
        quote = value[0]
        end = value.find(quote, 1)
        if end < 0 or value[end + 1:].strip() and not value[end + 1:].strip().startswith('#'):
            raise ValueError('Quoted policy value is invalid')
        return value[1:end]
    return re.split(r'\s+#', value, maxsplit=1)[0].strip()


def assignments(text, whitelist=None):
    result = {}
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        match = ASSIGNMENT.match(line)
        if not match:
            if whitelist is not None:
                raise ValueError('Invalid policy line')
            continue
        key = match.group(1)
        if whitelist is not None and key not in whitelist:
            raise ValueError('Unexpected variable in dedicated policy')
        if key in result:
            raise ValueError('Duplicate configuration variable: ' + key)
        # Do not parse unrelated secrets or multiline values from the main env.
        if whitelist is not None or key in ('APP_ENV', 'STRIPE_MODE', 'ENABLE_STRIPE_PAYMENTS'):
            result[key] = scalar(match.group(2))
        else:
            result[key] = match.group(2)
    return result


def read_policy(path):
    policy = {**DEFAULTS, **assignments(Path(path).read_text(encoding='utf-8'), DEFAULTS)}
    if policy['ENABLE_PAYOUTS'] != 'false':
        raise ValueError('Ordinary payouts must remain disabled')
    for key in ('ENABLE_PAYOUT_TEST', 'PAYOUT_TEST_OWN_FUNDS_APPROVED'):
        if policy[key] not in ('true', 'false'):
            raise ValueError('Invalid boolean policy: ' + key)
    for key in ('PAYOUT_TEST_BUDGET_CENTS', 'PAYOUT_TEST_MAX_FEE_CENTS'):
        if not re.fullmatch(r'0|[1-9][0-9]*', policy[key]) or int(policy[key]) > 9007199254740991:
            raise ValueError('Invalid integer policy: ' + key)
    ids = [part.strip() for part in policy['PAYOUT_TEST_APPROVER_IDS'].split(',') if part.strip()]
    try:
        ids = [str(UUID(value)) for value in ids]
    except ValueError:
        raise ValueError('Approvers must be persisted user UUIDs') from None
    policy['PAYOUT_TEST_APPROVER_IDS'] = ','.join(dict.fromkeys(ids))
    for key in ('PAYOUT_TEST_FUNDING_ACCOUNT', 'PAYOUT_TEST_ACCOUNTING_POLICY_REFERENCE'):
        if policy[key] and not re.fullmatch(r'[A-Za-z0-9._:/-]{1,160}', policy[key]):
            raise ValueError('Finance references must be approved identifiers, not shell expressions or secrets')
    if policy['ENABLE_PAYOUT_TEST'] == 'true':
        if policy['PAYOUT_TEST_OWN_FUNDS_APPROVED'] != 'true' or not ids or int(policy['PAYOUT_TEST_BUDGET_CENTS']) < 100 + int(policy['PAYOUT_TEST_MAX_FEE_CENTS']):
            raise ValueError('Dedicated verification approval, budget and approvers are incomplete')
    return policy


def validate_environment(policy, current):
    if policy['ENABLE_PAYOUT_TEST'] == 'true' and (current.get('APP_ENV') != 'production' or current.get('STRIPE_MODE') != 'live' or current.get('ENABLE_STRIPE_PAYMENTS') != 'true'):
        raise ValueError('Enabled production verification requires production/live and enabled Stripe payments')


def atomic_write(path, content, mode=0o600):
    path = Path(path)
    if path.is_symlink():
        raise ValueError('Refusing to overwrite a symbolic link')
    descriptor, temporary = tempfile.mkstemp(prefix='.' + path.name + '.', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8', newline='') as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def overlay_text():
    lines = ['# Managed verification override. No financial operation.', 'services:', '  app:', '    environment:', '      ENABLE_PAYOUTS: "false"']
    lines += ['      ' + key + ': ${' + key + ':-' + default + '}' for key, default in DEFAULTS.items() if key != 'ENABLE_PAYOUTS']
    return '\n'.join(lines) + '\n'


def apply_policy(directory, policy_path):
    directory = Path(directory).resolve(strict=True)
    env_path = directory / '.env'
    compose_path = directory / 'compose.yml'
    if not compose_path.is_file() or not env_path.is_file():
        raise ValueError('Expected existing compose.yml and .env in production directory')
    if env_path.is_symlink() or compose_path.is_symlink():
        raise ValueError('Production configuration symlinks require manual review')
    policy = read_policy(policy_path)
    original = env_path.read_text(encoding='utf-8')
    current = assignments(original)
    validate_environment(policy, current)
    kept = [line for line in original.splitlines(keepends=True) if not (ASSIGNMENT.match(line) and ASSIGNMENT.match(line).group(1) in DEFAULTS)]
    merged = ''.join(kept)
    if merged and not merged.endswith('\n'):
        merged += '\n'
    merged += '\n'.join(key + '=' + value for key, value in policy.items()) + '\n'
    override = directory / 'compose.payout-verification.yml'
    # Validate everything before changing either file; repeat-safe after interruption.
    if override.is_symlink():
        raise ValueError('Refusing override symlink')
    if merged != original:
        atomic_write(env_path, merged)
    content = overlay_text()
    if not override.exists() or override.read_text(encoding='utf-8') != content:
        atomic_write(override, content)
    return policy, override


def compose_arguments(directory, override, arguments):
    if not arguments:
        raise ValueError('Compose command required')
    valued = {'-f', '--file', '--env-file', '--project-directory', '-p', '--project-name', '--profile', '--parallel', '--progress', '--ansi'}
    flags = {'--dry-run', '--all-resources', '--compatibility'}
    index = 0
    has_file = False
    while index < len(arguments) and arguments[index].startswith('-'):
        option = arguments[index]
        name = option.split('=', 1)[0]
        if name in valued:
            has_file = has_file or name in ('-f', '--file')
            if '=' not in option:
                if index + 1 >= len(arguments):
                    raise ValueError('Missing Compose option value')
                index += 1
        elif name not in flags:
            raise ValueError('Unknown Compose global option; review the release wrapper')
        index += 1
    commands = {'config', 'pull', 'up', 'down', 'ps', 'logs', 'exec', 'run', 'build', 'rm', 'stop', 'start', 'restart', 'wait', 'version', 'images', 'ls', 'create', 'port', 'top', 'events', 'kill', 'pause', 'unpause', 'cp'}
    if index >= len(arguments) or arguments[index] not in commands:
        raise ValueError('Unknown Compose command; review the release wrapper')
    prefix = list(arguments[:index])
    if not has_file:
        prefix += ['-f', str(Path(directory) / 'compose.yml')]
    # Last override wins even when the original release supplied an older compose.
    prefix += ['--project-directory', str(directory), '--env-file', str(Path(directory) / '.env'), '-f', str(override)]
    return ['docker', 'compose', *prefix, *arguments[index:]]


def install_hook(release, directory, policy, helper, apply=False):
    release = Path(release)
    text = release.read_text(encoding='utf-8')
    if MARKER in text or 'staycraft_payout_compose' in text:
        raise ValueError('Hook already installed; inspect rather than duplicating it')
    if not re.match(r'^#![^\n]*(?:bash|/sh)(?:\s|$)', text):
        raise ValueError('Only an existing sh/bash release script can be patched')
    pattern = re.compile(r'(?m)^([ \t]*)(?:/usr/bin/)?docker[ \t]+compose(?=[ \t\\\r\n]|$)')
    rewritten, count = pattern.subn(lambda match: match.group(1) + 'staycraft_payout_compose', text)
    if not count:
        raise ValueError('No literal docker compose command found; manual integration required')
    for line in rewritten.splitlines():
        if not line.lstrip().startswith('#') and re.search(r'\bdocker\s+compose\b', line):
            raise ValueError('Unrecognized inline Compose invocation; manual integration required')
    newline = rewritten.find('\n') + 1
    if not newline:
        raise ValueError('Release script has no body')
    invocation = ' '.join(shlex.quote(str(item)) for item in ['/usr/bin/python3', Path(helper).resolve(), 'compose', '--directory', Path(directory).resolve(), '--policy', Path(policy).resolve(), '--'])
    hook = MARKER + '\nstaycraft_payout_compose() {\n  ' + invocation + ' "$@"\n}\n# END STAYCRAFT PAYOUT VERIFICATION POLICY HOOK\n'
    updated = rewritten[:newline] + hook + rewritten[newline:]
    if apply:
        backup = release.with_name(release.name + '.backup-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + uuid4().hex[:8])
        shutil.copy2(release, backup)
        atomic_write(release, updated, release.stat().st_mode & 0o777)
    return count


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    for command in ('apply', 'check', 'compose'):
        item = sub.add_parser(command)
        item.add_argument('--directory', required=True)
        item.add_argument('--policy', required=True)
        if command == 'compose':
            item.add_argument('arguments', nargs=argparse.REMAINDER)
    init = sub.add_parser('init')
    init.add_argument('--policy', required=True)
    hook = sub.add_parser('install-hook')
    hook.add_argument('--release-script', required=True)
    hook.add_argument('--directory', required=True)
    hook.add_argument('--policy', required=True)
    hook.add_argument('--apply', action='store_true')
    args = parser.parse_args(argv)
    if args.command == 'init':
        descriptor = os.open(args.policy, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
            stream.write('\n'.join(key + '=' + value for key, value in DEFAULTS.items()) + '\n')
        print('Disabled policy initialized; no existing policy overwritten.')
    elif args.command == 'install-hook':
        count = install_hook(args.release_script, args.directory, args.policy, __file__, args.apply)
        print('Release Compose invocations checked:', count, '(applied with backup)' if args.apply else '(dry run only)')
    elif args.command == 'check':
        policy = read_policy(args.policy)
        current = assignments((Path(args.directory) / '.env').read_text(encoding='utf-8'))
        validate_environment(policy, current)
        if any(scalar(current.get(key, '')) != value for key, value in policy.items()):
            raise ValueError('Main env differs from persistent verification policy')
        override = Path(args.directory) / 'compose.payout-verification.yml'
        if not override.is_file() or override.read_text(encoding='utf-8') != overlay_text():
            raise ValueError('Verification Compose override is missing or changed')
        print('Verification policy preserved; ordinary payouts disabled.')
    else:
        arguments = getattr(args, 'arguments', [])
        if arguments[:1] == ['--']:
            arguments = arguments[1:]
        # Invalid commands must not change .env or invoke Docker.
        command = compose_arguments(Path(args.directory).resolve(), Path(args.directory).resolve() / 'compose.payout-verification.yml', arguments) if args.command == 'compose' else None
        policy, _ = apply_policy(args.directory, args.policy)
        if command:
            env = dict(os.environ, **policy)
            return subprocess.run(command, env=env, check=False).returncode
        print('Verification policy applied; no Docker or financial operation executed.')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except ValueError as error:
        # These validation messages contain no configuration values or secrets.
        print('Policy operation refused: ' + str(error), file=sys.stderr)
        sys.exit(1)
    except OSError:
        print('Policy operation refused: check paths and file permissions.', file=sys.stderr)
        sys.exit(1)
