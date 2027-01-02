"""The compose recipe's one image is built here and is on no registry: no service may try to pull it."""

import re
import unittest
from pathlib import Path

COMPOSE = Path(__file__).resolve().parents[1] / "compose" / "compose.yaml"


def services(text: str) -> dict:
    """Each service's own lines, by name (standard library only: no YAML parser)."""
    block = re.search(r"^services:\n(.*?)(?=^\S|\Z)", text, re.M | re.S).group(1)
    parts = re.split(r"^  (\w[\w-]*):\n", block, flags=re.M)
    return dict(zip(parts[1::2], parts[2::2]))


class Compose(unittest.TestCase):
    def test_a_service_that_uses_the_image_without_building_it_never_pulls(self):
        found = services(COMPOSE.read_text())
        self.assertEqual(set(found), {"net", "app", "connect"})
        for name, body in found.items():
            if not re.search(r"^    build:", body, re.M):
                self.assertRegex(body, r"(?m)^    pull_policy: never\b", name)


if __name__ == "__main__":
    unittest.main()
