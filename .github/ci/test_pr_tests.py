import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('pr_tests.py').resolve()


class PullRequestTests(unittest.TestCase):
    def test_merge_diff_runs_only_reachable_tests(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def run(*args):
                return subprocess.check_output(args, cwd=root, text=True)

            def commit():
                run('git', 'add', '.')
                run('git', '-c', 'user.name=CI', '-c', 'user.email=ci@example.org',
                    'commit', '-qm', 'fixture')
                return run('git', 'rev-parse', 'HEAD').strip()

            run('git', 'init', '-q')
            (root / 'lib.ts').write_text('export const n = 1;')
            (root / 'main.ts').write_text('export { n } from "./lib.ts";')
            (root / 'tests').mkdir()
            (root / 'tests/short_write_test.ts').write_text(
                'Deno.test("child process", async () => {\n'
                '  const result = await new Deno.Command(Deno.execPath(), '
                '{args: ["run", "main.ts"]}).output();\n'
                '  if (!result.success) throw Error("child failed");\n});')
            (root / 'direct.test.mts').write_text(
                'import { n } from "./main.ts"; Deno.test("import chain", () => { '
                'if (n !== 2) throw Error("wrong value"); });')
            (root / '__tests__').mkdir()
            (root / '__tests__/consumer.mts').write_text(
                'import { n } from "../lib.ts"; Deno.test("directory convention", () => { '
                'if (n !== 2) throw Error("wrong value"); });')
            (root / 'unrelated_test.ts').write_text('Deno.test("must not run", () => { throw Error(); });')
            base = commit()
            (root / 'lib.ts').write_text('export const n = 2;')
            commit()
            result = run(sys.executable, str(SCRIPT), '--base', base)
            self.assertIn('3 passed', result)
            self.assertNotIn('must not run', result)

            base = run('git', 'rev-parse', 'HEAD').strip()
            (root / 'notes.md').touch()
            commit()
            self.assertIn('Test plan: []', run(sys.executable, str(SCRIPT), '--base', base))
            os.rename(root / 'lib.ts', root / 'renamed.ts')
            commit()
            self.assertIn('full suite', run(sys.executable, str(SCRIPT), '--list', '--base', base))
            self.assertIn('full suite', run(sys.executable, str(SCRIPT), '--list'))
            self.assertIn('full suite', run(sys.executable, str(SCRIPT), '--list', '--base', 'missing-ref'))
