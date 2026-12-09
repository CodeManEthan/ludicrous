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

The v2 games pinned in core-rs/crates/ludicrous-wasm/tests/data are among
the sessions: their pinned summaries and round views must be what this build
prints, and so what the Python engine plays.

A batch row and a single game are the same game: for each session, the
native batch runner's row for that seed and table is what the browser's
summary of the session says. That holds for every seed the page takes,
negative or past 2^64 too: a batch starts on the game the browser plays for
the typed seed, and a row's Replay plays its row.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import server
from engine.blackjack import BlackjackGame

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "core-rs" / "oracle"))
from v2_rng_reference import Xoshiro256ss  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
HARNESS = Path(__file__).with_name("blackjack_wasm_harness.mjs")
PINS = ROOT / "core-rs" / "crates" / "ludicrous-wasm" / "tests" / "data" / "blackjack_v2_pins.txt"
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


def fnv1a64(text):
    h = 0xcbf29ce484222325
    for b in text.encode():
        h = ((h ^ b) * 0x100000001b3) & 0xFFFFFFFFFFFFFFFF
    return h


def read_pins():
    """{(seats, decks, rounds, strategies, seed): {"summary": text, rounds: text}}
    from the pin file; a text is JSON, or "fnv1a64:<hex> bytes:<n>"."""
    games, game = {}, None
    for line in PINS.read_text().splitlines():
        if not line or line.startswith("#"):
            continue
        kind, rest = line.split(" ", 1)
        if kind == "game":
            seats, decks, rounds, strategies, seed = rest.split(" ")
            game = games.setdefault(
                (int(seats), int(decks), int(rounds), tuple(strategies.split(",")), int(seed)),
                {})
        elif kind == "summary":
            game["summary"] = rest
        else:
            r, text = rest.split(" ", 1)
            game[int(r)] = text
    return games


def matches_pin(pin, text):
    if pin.startswith("fnv1a64:"):
        return pin == f"fnv1a64:{fnv1a64(text):016x} bytes:{len(text.encode())}"
    return pin == text


PINNED = read_pins()
# Every pinned game is played here too (one of them is also in CASES).
CASES += [(s, d, r, list(st), seed) for (s, d, r, st, seed) in PINNED
          if (s, d, r, list(st), seed) not in CASES]


def python_v2_session(seats, decks, rounds, strategies, seed):
    game = BlackjackGame(seats, decks, rounds, strategies=strategies, seed=seed)
    game.rng = Xoshiro256ss(seed)
    game.run()
    pins = PINNED.get((seats, decks, rounds, tuple(strategies), seed))
    # JSON round trip: integer keys become strings, as they do on the wire.
    return {
        "seats": seats, "decks": decks, "rounds": rounds, "strategies": strategies,
        "seed": seed,
        "events": json.loads(json.dumps([e.to_dict() for e in game.events])),
        "summary": json.loads(json.dumps(game.summary())),
        "pinRounds": sorted(r for r in pins if r != "summary") if pins else None,
    }


def run_harness(payload):
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "cases.json")
        with open(path, "w") as fh:
            json.dump(payload, fh)
        proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True,
                              check=True, timeout=300,
                              env={**os.environ, "LUDICROUS_BJ_CASES": path})
    return json.loads(proc.stdout)


def row_from_summary(summary, seed):
    """The batch row for a session, from the summary the browser shows."""
    banks = [seat["bankroll"] for seat in summary["seats"].values()]
    return {
        "seed": seed,
        "net": round(sum(banks), 1),
        "per_strategy": {
            name: {"hands": entry["hands"], "net": entry["net"], "wins": 0}
            for name, entry in summary["per_strategy"].items()
        },
        "best_seat": max(banks),
        "worst_seat": min(banks),
    }


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class BlackjackWasmTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sessions = [python_v2_session(*c) for c in CASES]
        cls.out = run_harness({"cases": sessions})
        # The harness reports the cases in the order it was given them.
        cls.python = [c["summary"] for c in sessions]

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
        for case, want in zip(self.out["cases"], self.python, strict=True):
            with self.subTest(seats=case["seats"], seed=case["seed"]):
                # The page's summary, ev added after parsing, is Python's.
                self.assertEqual(case["summary"], want)
                self.assertEqual(case["standings"], want["standings"])
                for key in ("chartMatchesV1", "namesMatch", "strategiesMatch"):
                    self.assertTrue(case[key], key)

    def test_pinned_games_are_what_python_plays(self):
        pinned = [(c, p) for c, p in zip(self.out["cases"], self.python) if c.get("pins")]
        self.assertEqual(len(pinned), len(PINNED))
        for case, python in pinned:
            key = (case["seats"], case["decks"], case["rounds"], tuple(case["strategies"]),
                   case["seed"])
            pins = PINNED[key]
            python = json.loads(json.dumps(python))
            with self.subTest(game=key):
                text = case["pins"]["summary"]
                self.assertTrue(matches_pin(pins["summary"], text), "summary")
                # The engine's summary text is Python's json.dumps of its
                # summary, less per-strategy ev.
                for entry in python["per_strategy"].values():
                    del entry["ev"]
                self.assertEqual(text, json.dumps(python))
                for r, got in case["pins"]["rounds"].items():
                    self.assertTrue(matches_pin(pins[int(r)], got["view"]), f"round {r}")
                    view = json.loads(got["view"])
                    self.assertEqual(view.pop("round"), int(r))
                    self.assertEqual(view, got["want"], f"round {r}")

    @unittest.skipUnless(server.native_available(), "bin/lud-batch is not built")
    def test_batch_rows_are_the_browser_games(self):
        sizes = set()
        for case in self.out["cases"]:
            summary = case["summary"]
            with self.subTest(seats=case["seats"], seed=case["seed"]):
                result = server.run_batch_api({
                    "game": "blackjack", "players": case["seats"], "decks": case["decks"],
                    "rounds": case["rounds"], "games": 1, "strategies": case["strategies"],
                    "seed": case["seed"]})
                self.assertEqual(result["engine"], "v2")
                self.assertEqual(result["games"], [row_from_summary(summary, case["seed"])])
                sizes.add(case["seats"])
        self.assertTrue({1, 12, 200, 1000} <= sizes)

    @unittest.skipUnless(server.native_available(), "bin/lud-batch is not built")
    def test_a_typed_seed_is_the_same_game_in_a_batch_and_its_rows_replay(self):
        # Seeds the page takes but the core's u64 doesn't hold as typed:
        # negative, NaN (signed hex), 2^64 and past, and past 2^53. The
        # batch's first session is the game the browser plays for the typed
        # seed, and each row's Replay plays that row's game.
        table = {"seats": 5, "decks": 2, "rounds": 30, "strategies": ["basic", "hit-below-17"]}
        texts = ["-5", "-0x10", "18446744073709551616", "18446744073709551615", "9" * 400,
                 "12345678901234567891", "77"]
        typed = run_harness({"cases": [], "typed": [{**table, "text": t} for t in texts]})["typed"]
        replays = []
        for text, entry in zip(texts, typed, strict=True):
            with self.subTest(seed=text[:24]):
                # The request body is JSON, as the page sends it.
                body = json.loads(json.dumps({
                    "game": "blackjack", "players": table["seats"], "decks": table["decks"],
                    "rounds": table["rounds"], "games": 3, "strategies": table["strategies"],
                    "seed": entry["sent"]}))
                result = server.run_batch_api(body)
                self.assertEqual(result["engine"], "v2")
                summary = json.loads(entry["summary"])
                first = result["games"][0]
                self.assertEqual(first, row_from_summary(summary, first["seed"]))
                # The page reads a row's seed as a JSON number, exact below
                # 2^53; 2^64 - 1 reads as 2^64, which plays 2^64 - 1. The
                # first row's seed is the number the browser played.
                replays += [(text, row) for i, row in enumerate(result["games"])
                            if i == 0 or row["seed"] < 2**53 or row["seed"] == 2**64 - 1]
        replayed = run_harness({"cases": [], "typed": [
            {**table, "json": json.dumps(row["seed"])} for _, row in replays]})["typed"]
        self.assertEqual(len(replayed), 19)
        for (text, row), entry in zip(replays, replayed, strict=True):
            with self.subTest(seed=text[:24], row=row["seed"]):
                self.assertEqual(row, row_from_summary(json.loads(entry["summary"]), row["seed"]))

    def test_limits_match_the_engine(self):
        self.assertIsNone(self.out["shoeProblem"]["fits"])
        self.assertEqual(self.out["shoeProblem"]["short"], "1,000 seats need at least 77 decks")
        self.assertEqual(self.out["engineShortShoe"],
                         "76 deck(s) is not enough shoe for 1000 seats")
        with self.assertRaisesRegex(ValueError,
                                    r"^76 deck\(s\) is not enough shoe for 1000 seats$"):
            BlackjackGame(1000, 76, 5)
        BlackjackGame(1000, 77, 5)
        self.assertEqual(self.out["engineTooManySeats"], "seats must be between 1 and 1000")


if __name__ == "__main__":
    unittest.main()
