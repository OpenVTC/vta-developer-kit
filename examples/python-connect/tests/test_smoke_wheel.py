"""The wheel's smoke test, run against the built service; and that it fails for a binary that is not one."""

import contextlib
import io
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import smoke_wheel  # noqa: E402
from rig import bin_dir  # noqa: E402


class SmokeWheel(unittest.TestCase):
    def test_passes_on_the_built_service(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(smoke_wheel.main([str(bin_dir() / "vta-kit-connect")]), 0)

    def test_fails_when_the_service_does_not_start(self):
        with tempfile.TemporaryDirectory() as d:
            broken = Path(d) / "vta-kit-connect"
            broken.write_text("#!/bin/sh\nexit 3\n")
            os.chmod(broken, 0o755)
            with self.assertRaisesRegex(SystemExit, "did not start"):
                smoke_wheel.smoke(str(broken))


if __name__ == "__main__":
    unittest.main()
