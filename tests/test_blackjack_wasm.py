"""Blackjack on the committed WebAssembly build, under node
(tests/blackjack_wasm_harness.mjs).

The browser plays Blackjack on the Rust core without an event log: the
worker keeps checkpoints and rebuilds each round on demand. These tests hold
that path to the Python engine. For sessions from 1 to 1,000 seats, the
Python engine is run on the v2 random source (the independent Python
xoshiro256** in core-rs/oracle, swapped in for random.Random), and its event
log is indexed with the page's own reader (buildIndexBlackjack). Every round
the worker returns, the chart, the names, the strategies and the summary must
equal what the page would have built from that log.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from engine.blackjack import BlackjackGame

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "core-rs" / "oracle"))
from v2_rng_reference import Xoshiro256ss  # noqa: E402

HARNESS = Path(__file__).with_name("blackjack_wasm_harness.mjs")
ALL = ["basic", "never-bust", "hit-below-15", "hit-below-16", "hit-below-17"]
CASES = [
    (1, 1, 300, ["basic"], 1),
    (3, 1, 30, ALL, 4),
    (7, 6, 250, ALL, 7),
    (12, 1, 40, ["basic", "hit-below-17"], 10),
    (50, 8, 60, ["never-bust", "basic"], 3),
    (200, 16, 25, ALL, 2),
    (1000, 77, 6, ["hit-below-17", "basic", "basic"], 5),
    (1000, 1000, 4, ALL, 6),
]


def python_v2_session(seats, decks, rounds, strategies, seed):
    game = BlackjackGame(seats, decks, rounds, strategies=strategies, seed=seed)
    game.rng = Xoshiro256ss(seed)
    game.run()
    # JSON round trip: integer keys become strings, as they do on the wire.
    return {
        "seats": seats, "decks": decks, "rounds": rounds, "strategies": strategies,
        "seed": seed,
        "events": json.loads(json.dumps([e.to_dict() for e in game.events])),
        "summary": json.loads(json.dumps(game.summary())),
    }


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class BlackjackWasmTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "cases.json")
            with open(path, "w") as fh:
                json.dump({"cases": [python_v2_session(*c) for c in CASES]}, fh)
            proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True,
                                  check=True, timeout=300,
                                  env={**os.environ, "LUDICROUS_BJ_CASES": path})
        cls.out = json.loads(proc.stdout)

    def test_every_round_matches_the_python_session(self):
        sizes = set()
        for case in self.out["cases"]:
            label = f"{case['seats']} seats / {case['decks']} decks / seed {case['seed']}"
            with self.subTest(label):
                self.assertEqual(case["mismatches"], [])
                self.assertGreaterEqual(case["roundsChecked"], case["rounds"])
                self.assertTrue(case["nullAtZero"])
                sizes.add(case["seats"])
        self.assertTrue({1, 7, 200, 1000} <= sizes)

    def test_chart_summary_names_and_strategies_agree(self):
        for case in self.out["cases"]:
            with self.subTest(seats=case["seats"], seed=case["seed"]):
                self.assertTrue(case["summaryMatchesPython"], case.get("summaryDiff"))
                for key in ("chartMatchesV1", "namesMatch", "strategiesMatch"):
                    self.assertTrue(case[key], key)

    def test_limits_match_the_engine(self):
        self.assertIsNone(self.out["shoeProblem"]["fits"])
        self.assertEqual(self.out["shoeProblem"]["short"],
                         "76 deck(s) is not enough shoe for 1000 seats")
        self.assertEqual(self.out["engineShortShoe"], self.out["shoeProblem"]["short"])
        self.assertEqual(self.out["engineTooManySeats"], "seats must be between 1 and 1000")


if __name__ == "__main__":
    unittest.main()
