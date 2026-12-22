"""The kit's language-neutral cases over the Python client's transport: every contract case that maps through the
connect service, and the service's own cases."""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from engine import Engine  # noqa: E402
from rig import ROOT, Rig  # noqa: E402

SPEC = ROOT / "spec"


def load(rel):
    return json.loads((SPEC / rel).read_text())


def swap_vta(case, vta):
    return json.loads(json.dumps(case).replace("did:web:vta.example.com", vta))


class Cases(unittest.TestCase):
    def run_cases(self, cases, presets, expect_at_least, unwrap=False):
        failures = []
        for case in cases:
            rig = Rig()
            try:
                presets_here = swap_vta(presets, rig.vta_did)
                Engine(rig, presets_here, unwrap).run(swap_vta(case, rig.vta_did))
                logs = rig.logs()
                for t in rig.tokens():
                    if t in logs:
                        failures.append(f"{case['id']}: a log holds a token")
            except AssertionError as e:
                failures.append(str(e))
            finally:
                rig.close()
        self.assertGreaterEqual(len(cases), expect_at_least)
        self.assertEqual(failures, [], f"{len(failures)} failed")

    def test_the_contract_cases_that_map_pass_over_the_local_api(self):
        contract = load("contract/cases.json")
        skip = {s["id"] for s in load("connect-service/contract-map.json")["skipped"]}
        cases = [c for c in contract["cases"] if c["id"] not in skip]
        self.run_cases(cases, contract["presets"], 40, unwrap=True)

    def test_the_connect_service_cases_pass(self):
        self.run_cases(load("connect-service/cases.json")["cases"], {}, 18)


if __name__ == "__main__":
    unittest.main()
