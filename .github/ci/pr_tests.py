"""Select Deno test files from the checked-out PR merge result. Run from repo root."""
import argparse
import json
import os
from functools import cache
from pathlib import Path
import subprocess
import sys
from urllib.parse import unquote, urlsplit

SCRIPT_EXTENSIONS = {'.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'}

# Inputs loaded by a child process or read as data, rather than imported.
RUNTIME_INPUTS = {
    'compiled_binary': ['main.ts'],
    'docker_persist': ['main.ts', 'scripts/compile.ts', 'README.md', 'Dockerfile', '.dockerignore'],
    'e2e': ['main.ts'],
    'manager': ['main.ts'],
    'shared_persist_dir': ['main.ts'],
    'short_write': ['main.ts'],
    'rate_limiter': ['tests/fixtures/rate_limiter_retention.ts'],
    'readme_quick_start': ['README.md'],
    'mutation_full_gate': ['mutation/selector.ts'],
    'mutation_selector': ['mutation/selector.ts'],
    'mutation_skip': ['mutation/mutasaurus_ci.ts', 'mutation/stryker_ci.ts'],
}


def git_paths(*args):
    raw = subprocess.check_output(['git', *args, '-z'])
    return [os.fsdecode(p) for p in raw.split(b'\0') if p]


@cache
def dependencies(root):
    if Path(root).suffix.lower() not in SCRIPT_EXTENSIONS:
        return {root}
    graph = json.loads(subprocess.check_output([
        'deno', 'info', '--frozen', '--json', '--node-modules-dir=none', './' + root,
    ]))
    paths = set()
    for module in graph['modules']:
        if 'error' in module:
            raise ValueError(module['error'])
        url = urlsplit(module['specifier'])
        if url.scheme == 'file':
            paths.add(str(Path(unquote(url.path)).relative_to(Path.cwd())))
    if root not in paths:
        raise ValueError(f'missing graph root: {root}')
    return paths


def select(changed):
    """None means native full-suite discovery; an empty list means no tests."""
    if any(not Path(p).is_file() or p.startswith('.github/') or p in {
        'package.json', 'package-lock.json', 'deno.lock', 'deno.json', 'deno.jsonc',
    } for p in changed):
        return None
    selected = []
    known = set()
    tracked = sorted(git_paths('ls-files'))
    # A Deno configuration can override the default test discovery patterns.
    if any(Path(p).name in {'deno.json', 'deno.jsonc'} for p in tracked):
        return None
    for test in tracked:
        path = Path(test)
        if path.suffix.lower() not in SCRIPT_EXTENSIONS or not (
            path.stem.endswith(('_test', '.test')) or path.stem == 'test' or '__tests__' in path.parts
        ):
            continue
        roots = RUNTIME_INPUTS.get(test.removeprefix('tests/').removesuffix('_test.ts'), [])
        inputs = set().union(*(dependencies(root) for root in [test, *roots]))
        if changed & inputs:
            selected.append(test)
        known.update(inputs)
    if any(not (p.startswith('docs/') or p.endswith('.md')) for p in changed - known):
        return None
    return selected


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', help='base SHA of the tested PR merge commit')
    parser.add_argument('--list', action='store_true', help='print the plan without executing it')
    args = parser.parse_args()
    tests = None
    if args.base:
        try:
            tests = select(set(git_paths('diff', '--no-renames', '--name-only', args.base, 'HEAD')))
        except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as exc:
            print(f'Cannot resolve test impact, running all tests: {exc}', file=sys.stderr)
    print('Test plan:', 'full suite' if tests is None else json.dumps(tests), flush=True)
    if args.list or tests == []:
        return
    if tests is None:
        subprocess.run([sys.executable, '-B', '-m', 'unittest', 'discover', '-s', '.github/ci'], check=True)
    if tests is None or 'tests/mutation_skip_test.ts' in tests:
        subprocess.run(['npm', 'install', '--no-save', '--no-package-lock', '@stryker-mutator/core@10.1.1'], check=True)
    subprocess.run(['deno', 'test', '--frozen', '--no-check', '--allow-read', '--allow-write',
                    '--allow-net', '--allow-env', '--allow-run', *('./' + p for p in tests or [])], check=True)


if __name__ == '__main__':
    main()
