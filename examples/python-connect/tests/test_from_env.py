"""Where the client takes its secret from. No service needed."""

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from vta_connect import ConnectClient  # noqa: E402

URL = "http://127.0.0.1:7878"


class FromEnv(unittest.TestCase):
    def secret_with(self, env):
        with mock.patch.dict(os.environ, {"VTA_CONNECT_URL": URL, **env}, clear=True):
            return ConnectClient.from_env()._secret

    def test_reads_the_file_the_service_reads_trimmed(self):
        with tempfile.NamedTemporaryFile("w") as f:
            f.write("s" * 32 + "\n")
            f.flush()
            self.assertEqual(self.secret_with({"VTA_CONNECT_SECRET_FILE": f.name}), "s" * 32)

    def test_the_variable_wins_over_the_file(self):
        self.assertEqual(self.secret_with({"VTA_CONNECT_SECRET": "v", "VTA_CONNECT_SECRET_FILE": "/nonexistent"}), "v")

    def test_neither_is_an_error(self):
        with self.assertRaises(KeyError):
            self.secret_with({})


if __name__ == "__main__":
    unittest.main()
