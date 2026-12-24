"""A skipped group or an early process exit must not make a release green."""
from pathlib import Path
import subprocess
import tempfile
import unittest


class Runner(unittest.TestCase):
    def test_requires_real_tests_from_every_file(self):
        run = Path(__file__).with_name("run.sh").resolve()
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root) / "sandbox/test"
            folder.mkdir(parents=True)
            node = "import { test, describe } from 'node:test';\n"
            ok = "test('ok', () => {});\n"
            case = "import unittest, os\nclass Case(unittest.TestCase):\n"
            (folder / "test_ok.py").write_text(case + " def test_ok(self): pass\n")
            (folder / "ok.test.mjs").write_text(node + ok)

            def check(expected):
                result = subprocess.run(["bash", run], cwd=root, capture_output=True, timeout=15)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)

            check(0)
            for name, examples in (
                ("extra.test.mjs", ["", node + ok + "describe.skip('suite', () => {" + ok + "});",
                                    node + "test('exit', () => process.exit(0));" + ok,
                                    node + ok + "test.todo('later');"]),
                ("test_extra.py", ["", case + " @unittest.expectedFailure\n def test_no(self): self.fail()",
                                   case + " def test_stop(self): os._exit(0)",
                                   case + " def test_skip(self): self.skipTest('later')"]),
            ):
                for source in examples:
                    with self.subTest(name=name, source=source):
                        (folder / name).write_text(source)
                        check(1)
                (folder / name).unlink()
