"""Blackjack on the committed WebAssembly build, under node
(tests/blackjack_wasm_harness.mjs).

The browser plays Blackjack on the Rust core without an event log: the
worker keeps checkpoints and rebuilds each round on demand. These tests hold
that path to the page's own v1 reader: for sessions from 1 to 1,000 seats,
every round the worker returns must equal what buildIndexBlackjack in
web/app.js builds from the same session's v1-shaped event log, and the
chart, names, strategies and final bankrolls must agree too. Whether those
sessions are the Python engine's sessions is the Rust parity suite's job
(core-rs/crates/ludicrous-core/tests/blackjack_parity.rs).
"""
import json
import shutil
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).with_name("blackjack_wasm_harness.mjs")


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class BlackjackWasmTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True,
                              check=True, timeout=300)
        cls.out = json.loads(proc.stdout)

    def test_every_round_matches_the_v1_reader(self):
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
                for key in ("summaryMatchesSimulate", "chartRoundsMatch", "chartSeriesMatch",
                            "finalBankrollsMatch", "namesMatch", "strategiesMatch"):
                    self.assertTrue(case[key], key)

    def test_limits_match_the_engine(self):
        self.assertIsNone(self.out["shoeProblem"]["fits"])
        self.assertEqual(self.out["shoeProblem"]["short"],
                         "76 deck(s) is not enough shoe for 1000 seats")
        self.assertEqual(self.out["engineShortShoe"], self.out["shoeProblem"]["short"])
        self.assertEqual(self.out["engineTooManySeats"], "seats must be between 1 and 1000")


if __name__ == "__main__":
    unittest.main()
