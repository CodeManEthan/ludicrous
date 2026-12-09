"""First-visit rules in web/app.js, run under node (tests/first_visit_harness.mjs).

- "Simulate a game" in the welcome popup (and the Ludicrous War preset) plays
  a 1,000-player showcase game whose deck count is the most decks (among the
  rounds grid's deck counts) estimated to simulate in under 2 s. On the
  committed grid that is 256. A regrid or a new wasm speed factor that moves
  the pick fails here, so the choice is made on purpose.
- A War game never starts with a player holding no cards: the page refuses it
  before sending anything to an engine.
- A Blackjack batch over the native runner's hand budget is refused before it
  is sent, with the server's own message, and the Blackjack preset fits the
  budget. A Blackjack batch sends, for a typed seed, the integer the browser
  engine plays for it.
- The "Large batch" note shows from a fifth of the running engine's budget and
  names it: native when the batch is sent, Python once the stream says the
  Python engine took it. Old batch links run as fresh batches, sending no
  engine. A batch row's Replay plays on the engine its batch ran on.
- A Blackjack link that plays only in the browser engine, opened in a browser
  without WebAssembly, is refused before anything is sent, and its seed leaves
  the seed box, so the next plain Simulate plays a new seed.
"""
import json
import shutil
import subprocess
import unittest
from pathlib import Path

import server

HARNESS = Path(__file__).with_name("first_visit_harness.mjs")


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class FirstVisitTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True,
                              check=True, timeout=60)
        cls.out = json.loads(proc.stdout)

    def test_showcase_picks_256_decks_on_the_committed_grid(self):
        self.assertEqual(self.out["showcasePlayers"], 1000)
        self.assertEqual(self.out["showcaseDecks"], 256)
        # The rule, spelled out: 256 is under 2 s and the next deck count is not.
        est = self.out["estimates"]
        self.assertLess(est["256"]["seconds"], 2)
        self.assertGreaterEqual(est["512"]["seconds"], 2)

    def test_showcase_falls_back_to_256_without_the_grid(self):
        self.assertEqual(self.out["showcaseNoGrid"], 256)

    def test_deck_counts_that_cannot_deal_everyone_are_skipped(self):
        for decks in ("1", "2", "4", "8", "16"):
            with self.subTest(decks=decks):
                self.assertIsNone(self.out["estimates"][decks])

    def test_showcase_seed_is_fixed(self):
        self.assertIsInstance(self.out["showcaseSeed"], int)

    def test_cards_per_player_hint(self):
        hints = self.out["hints"]
        self.assertEqual(hints["6:3"], "26 cards each")
        self.assertEqual(hints["4:1"], "13 cards each")
        self.assertEqual(hints["52:1"], "1 card each")
        self.assertEqual(hints["1000:20"], "≈ 1 card each")
        self.assertEqual(hints["1000:256"], "≈ 13 cards each")
        self.assertEqual(hints["1000:19"], self.out["notEnough"])
        self.assertEqual(hints["53:1"], self.out["notEnough"])

    def test_seat_bias_caption(self):
        captions = self.out["captions"]
        self.assertEqual(captions["1000:20"],
                         "Seats 1–40 get one more card than the rest (1,040 cards, 1,000 players).")
        self.assertEqual(captions["51:1"],
                         "Seat 1 gets one more card than the rest (52 cards, 51 players).")
        self.assertIsNone(captions["4:1"])
        self.assertIsNone(captions["6:3"])

    def test_war_run_with_fewer_cards_than_players_is_refused_before_sending(self):
        runs = self.out["runs"]
        for name in ("warSingleShort", "warBatchShort"):
            with self.subTest(run=name):
                self.assertEqual(runs[name]["error"], self.out["notEnough"])
                self.assertEqual(runs[name]["sent"], [])
                self.assertEqual(runs[name]["workers"], 0)
        # One card each is a legal game, and it does reach the engine.
        self.assertEqual(runs["warSingleExact"]["error"], "")
        self.assertEqual(runs["warSingleExact"]["workers"], 1)

    def test_budget_matches_the_server(self):
        self.assertEqual(self.out["budget"], server.BJ_NATIVE_HAND_BUDGET)
        self.assertEqual(self.out["pyBudget"], server.BJ_HAND_BUDGET)
        refused = 0
        for case in self.out["budgetMessages"]:
            with self.subTest(**{k: case[k] for k in ("seats", "rounds", "games")}):
                try:
                    server.check_blackjack_budget(case["seats"], case["rounds"], case["games"],
                                                  server.BJ_NATIVE_HAND_BUDGET)
                    expected = None
                except ValueError as error:
                    expected = str(error)
                    refused += 1
                self.assertEqual(case["msg"], expected)
        self.assertGreaterEqual(refused, 6)

    def test_budget_message_counts_billions_in_billions(self):
        msgs = {(c["seats"], c["rounds"], c["games"]): c["msg"] for c in self.out["budgetMessages"]}
        self.assertIn("about 100.0 billion hands", msgs[1000, 10000, 10000])
        self.assertIn("about 999.9 million hands", msgs[1000, 9999, 100])
        self.assertIn("about 1.0 billion hands", msgs[5, 10000, 19999])
        self.assertIn("about 1.2 billion hands", msgs[1000, 1250, 1000])
        self.assertNotIn("million hands", msgs[1000, 1000, 1000])

    def test_blackjack_batch_sends_the_seed_the_browser_engine_plays(self):
        # The core takes parseSeed's number the way Rust's `as u64` does:
        # negative and NaN are 0, 2^64 and up is 2^64 - 1. Past 2^53 the
        # exact integer goes as a string. War's batch sends what it parsed,
        # in JSON's shortest decimal, which past 2^53 can name another
        # integer (12345678901234567891 parses to ...168 and is sent as
        # ...000).
        top = str(2**64 - 1)
        want = {
            "-5": (0, -5),
            "18446744073709551616": (top, 18446744073709552000),
            "18446744073709551615": (top, 18446744073709552000),
            "12345678901234567891": ("12345678901234567168", 12345678901234567000),
            "9007199254740993": ("9007199254740992", 9007199254740992),
            "42": (42, 42),
            "-0x10": (0, None),
            "0x10": (16, 16),
            "9" * 400: (top, None),
            "": ("", ""),
        }
        sent = self.out["seedsSent"]
        self.assertEqual(set(sent), set(want) | {"lucky"})
        for text, (blackjack, war) in want.items():
            with self.subTest(seed=text[:24]):
                self.assertEqual(sent[text], {"blackjack": blackjack, "war": war})
        # A text seed is a 32-bit hash, sent as is by both.
        self.assertEqual(sent["lucky"]["blackjack"], sent["lucky"]["war"])
        self.assertLess(sent["lucky"]["blackjack"], 2**32)

    def test_over_budget_blackjack_batch_is_refused_before_sending(self):
        runs = self.out["runs"]
        over = runs["bjBatchOver"]
        self.assertEqual(over["sent"], [])
        with self.assertRaises(ValueError) as caught:
            server.check_blackjack_budget(1000, 10000, 51, server.BJ_NATIVE_HAND_BUDGET)
        self.assertEqual(over["error"], str(caught.exception))
        self.assertEqual(runs["bjBatchFits"]["error"], "")
        self.assertEqual(len(runs["bjBatchFits"]["sent"]), 1)

    def test_blackjack_run_with_a_short_shoe_is_refused_before_sending(self):
        runs = self.out["runs"]
        for name, words in (("bjSingleShort", "1,000 seats need at least 77 decks"),
                            ("bjSingleShortSmall", "13 seats need at least 2 decks"),
                            ("bjBatchShort", "1,000 seats need at least 77 decks"),
                            # The shoe is named before the budget.
                            ("bjBatchShortOverBudget", "1,000 seats need at least 77 decks")):
            with self.subTest(run=name):
                self.assertEqual(runs[name]["error"], words)
                self.assertEqual(runs[name]["sent"], [])
                self.assertEqual(runs[name]["workers"], 0)
                self.assertEqual(runs[name]["posts"], [])
        # Four cards per place exactly is a legal table, and the browser
        # engine is asked to play it.
        self.assertEqual(runs["bjSingleExact"]["error"], "")
        self.assertEqual(runs["bjSingleExact"]["posts"], ["prepare:blackjack"])
        self.assertEqual(runs["bjSingleExact"]["sent"], [])

    def test_v2_link_without_webassembly_is_refused_and_empties_the_seed_box(self):
        case = self.out["v2LinkNoWasm"]
        for via in ("viaSubmitRun", "viaSimulate"):
            run = case[via]
            with self.subTest(via=via):
                self.assertEqual(run["error"], case["refusal"])
                self.assertEqual(run["sent"], [])
                self.assertEqual(run["workers"], 0)
                self.assertEqual(run["posts"], [])
                self.assertEqual(run["seedBox"], "")
                # The next Simulate goes to the server with no seed, so the
                # server draws a new one rather than replaying the link's.
                self.assertEqual(run["nextSent"], ["/api/simulate"])
                self.assertEqual(run["nextSeed"], [""])

    def test_blackjack_preset_fits_the_budget(self):
        preset = self.out["showdown"]
        self.assertIsNone(preset["msg"])
        self.assertEqual(len(preset["strategies"]), 5)
        # Inside the Python fallback's budget too.
        server.check_blackjack_budget(preset["players"], preset["rounds"], preset["games"])

    NATIVE_NOTE = "Large batch — the server's native engine deals every hand, so this can take a while."
    PYTHON_NOTE = "Large batch — the server's Python engine deals every hand, so this can take a while."
    WAR_NOTE = "Large batch — the server simulates every game, so this can take minutes."

    def test_large_batch_note_from_a_fifth_of_each_budget(self):
        self.assertEqual(server.BJ_NATIVE_HAND_BUDGET // 5, 100_000_000)
        self.assertEqual(server.BJ_HAND_BUDGET // 5, 2_000_000)
        self.assertEqual(self.out["notes"], {
            "bjNativeUnder": "", "bjNativeAt": self.NATIVE_NOTE,
            "bjPythonUnder": "", "bjPythonAt": self.PYTHON_NOTE,
            "warUnder": "", "warAt": self.WAR_NOTE,
        })

    def test_large_batch_note_follows_the_stream_engine_line(self):
        notes = self.out["batchNotes"]
        # Shown when sent, as for the native runner; each list is the note
        # when sent, then after each line of the stream.
        n, p = self.NATIVE_NOTE, self.PYTHON_NOTE
        self.assertEqual(notes["bigNative"]["notes"], [n, n, n, n])
        self.assertEqual(notes["bigPython"]["notes"], [n, p, p, p])
        self.assertEqual(notes["midNative"]["notes"], ["", "", "", ""])
        self.assertEqual(notes["midPython"]["notes"], ["", p, p, p])
        self.assertEqual(notes["smallPython"]["notes"], ["", "", "", ""])
        # The buffered route gets no engine line: the note stays native.
        self.assertEqual(notes["bigBuffered"]["sent"], ["/api/batch"])
        self.assertEqual(notes["bigBuffered"]["notes"], [n])
        self.assertEqual(notes["war"]["notes"], [self.WAR_NOTE] * 3)
        for name in ("bigNative", "bigPython", "midPython", "midNative", "smallPython"):
            with self.subTest(run=name):
                self.assertEqual(notes[name]["sent"], ["/api/batch/stream"])
                self.assertNotIn("engine", notes[name]["bodies"][0])

    def test_batch_link_names_the_engine_that_ran_it(self):
        notes = self.out["batchNotes"]
        self.assertIn("&mode=batch&engine=v2&", notes["bigNative"]["urls"][-1])
        self.assertIn("&mode=batch&engine=v1&", notes["bigPython"]["urls"][-1])
        self.assertIn("&mode=batch&engine=v1&", notes["bigBuffered"]["urls"][-1])

    def test_old_batch_links_run_as_fresh_batches(self):
        links = self.out["batchLinks"]
        # 20 million hands: over the Python budget, inside the native one.
        for name in ("old", "python", "native"):
            with self.subTest(link=name):
                run = links[name]
                self.assertEqual(run["error"], "")
                self.assertEqual(run["sent"], ["/api/batch"])
                body = run["bodies"][0]
                self.assertNotIn("engine", body)
                self.assertEqual((body["game"], body["players"], body["decks"], body["rounds"],
                                  body["games"], body["seed"]),
                                 ("blackjack", 200, 16, 100, 1000, 42))
        with self.assertRaises(ValueError) as caught:
            server.check_blackjack_budget(1000, 10000, 51, server.BJ_NATIVE_HAND_BUDGET)
        self.assertEqual(links["overNative"]["error"], str(caught.exception))
        self.assertEqual(links["overNative"]["sent"], [])

    def test_row_replay_plays_on_the_batch_engine(self):
        replays = self.out["replays"]
        self.assertEqual(replays["v2"]["posts"], ["prepare:blackjack"])
        self.assertEqual(replays["v2"]["sent"], [])
        self.assertEqual(replays["v1"]["posts"], [])
        self.assertEqual(replays["v1"]["sent"], ["/api/simulate"])
        self.assertEqual(replays["v1"]["bodies"][0]["seed"], 9)
        # A v2 row's game, without WebAssembly: refused, not played on the
        # server under the same seed.
        no_wasm = replays["v2NoWasm"]
        self.assertEqual(no_wasm["error"], self.out["v2LinkNoWasm"]["refusal"])
        self.assertEqual((no_wasm["sent"], no_wasm["posts"]), ([], []))

    def test_row_replay_plays_the_batch_table_not_the_form(self):
        # The form was changed to 12 seats, 2 decks, 10,000 rounds and basic
        # after a 120 x 30 x 50 batch of never-bust and hit-below-16.
        cases = self.out["replaysAfterChange"]
        strategies = ["never-bust", "hit-below-16"]
        self.assertEqual(cases["v2"]["prepare"], [{
            "game": "blackjack", "seats": 120, "decks": 30, "rounds": 50,
            "strategies": strategies, "seed": 9}])
        self.assertEqual(cases["v2"]["sent"], [])
        self.assertEqual(cases["v1"]["prepare"], [])
        self.assertEqual(cases["v1"]["sent"], ["/api/simulate"])
        body = cases["v1"]["bodies"][0]
        self.assertEqual(
            {k: body[k] for k in ("game", "players", "decks", "rounds", "strategies", "seed")},
            {"game": "blackjack", "players": 120, "decks": 30, "rounds": 50,
             "strategies": strategies, "seed": 9})
        # The form shows the table that was replayed.
        for engine in ("v2", "v1"):
            self.assertEqual(cases[engine]["form"], {
                "players": "120", "decks": "30", "rounds": "50", "strategies": strategies})
            self.assertEqual(cases[engine]["error"], "")


if __name__ == "__main__":
    unittest.main()
