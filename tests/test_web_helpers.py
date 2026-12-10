"""Pure helpers in web/app.js, run under node (tests/web_helpers_harness.mjs).

- A run's URL reproduces the run: runQuery and configFromQuery round-trip
  every kind of run (War and Blackjack, single and batch, with and without a
  round cap). A link with neither `game` nor `mode`, the shape every link had
  before, keeps its old defaults (the server engine, the 1M cap); no other
  link gets them. A War game run on the server writes no `game` and no
  `engine`, so its link replays on the server. A Blackjack single link
  without `engine` plays on the server; one with engine=v2 plays only in the
  browser, and is never sent to the server, not even when the browser
  engine can't run.
- The round banner counts a crowd of eliminations instead of naming each.
- A short game's speed labels say how long it really plays.
- The rounds estimate is built from measured cells only, and every players
  row is defined at every deck count.
- A Blackjack game's end names its one top seat, or, when seats share the
  highest bankroll, calls it a tie and names every tied seat, from a server
  (Python) summary and a browser (wasm) summary alike.
"""
import json
import math
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from engine.blackjack import BlackjackGame

HARNESS = Path(__file__).with_name("web_helpers_harness.mjs")
PINS = (Path(__file__).resolve().parent.parent / "core-rs" / "crates" / "ludicrous-wasm"
        / "tests" / "data" / "blackjack_v2_pins.txt")


def python_summary(seats, decks, rounds, strategies, seed):
    game = BlackjackGame(seats, decks, rounds, strategies=strategies, seed=seed,
                         record_events=False)
    return json.loads(json.dumps(game.run()))


def pinned_summary(seed):
    """A pinned v2 game's summary, as the wasm engine writes it."""
    for line in PINS.read_text().splitlines():
        if line.startswith("summary {") and f'"seed": {seed},' in line:
            return json.loads(line[len("summary "):])
    raise LookupError(seed)


def synthetic(bankrolls, winner=None, completed=True):
    seats = {str(i): {"name": f"Seat {i}", "bankroll": b}
             for i, b in enumerate(bankrolls, start=1)}
    return {"completed": completed, "winner": winner, "rounds": 10, "seats": seats}


def signed(units):
    """The page's signed units: one decimal at most, none when whole."""
    return f"{units:+,.1f}".removesuffix(".0")


def blackjack_ends():
    """name -> {summary, net}: the games whose end the page words."""
    ends = {
        # The server's Python engine: seats 2, 3 and 4 tie at +1.5.
        "v1Tie": python_summary(4, 2, 20, ["basic", "hit-below-17"], 34),
        "v1Winner": python_summary(4, 2, 20, ["basic", "hit-below-17"], 1),
        # The browser's engine: the pinned v2 game where seats 2, 3 and 4 tie at +3.0.
        "v2Tie": pinned_summary(92),
        "twoTie": synthetic([4.0, -1.0, 2.5, -3.0, 4.0]),
        "fourTie": synthetic([2.0, 2.0, 2.0, 2.0, -1.0]),
        "sevenTie": synthetic([-0.5] * 7 + [-2.0]),
        "unfinished": synthetic([1.0, 1.0], completed=False),
    }
    return {name: {"summary": summary,
                   "net": sum(seat["bankroll"] for seat in summary["seats"].values())}
            for name, summary in ends.items()}


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class WebHelpersTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ends = blackjack_ends()
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "ends.json")
            with open(path, "w") as fh:
                json.dump(cls.ends, fh)
            proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True,
                                  check=True, timeout=60,
                                  env={**os.environ, "LUDICROUS_BJ_SUMMARIES": path})
        cls.out = json.loads(proc.stdout)

    # ------------------------------------------------------------ run URLs

    def test_every_run_round_trips_through_its_url(self):
        for name, case in self.out["roundTrips"].items():
            with self.subTest(run=name, query=case["query"]):
                back = dict(case["back"])
                self.assertIs(back.pop("run"), True)
                self.assertEqual(back, case["config"])

    def test_war_runs_always_write_the_cap(self):
        for name, case in self.out["roundTrips"].items():
            if case["config"]["game"] == "war":
                with self.subTest(run=name):
                    self.assertIn("max_rounds=", case["query"])

    def test_war_on_the_server_writes_no_game_and_no_engine(self):
        query = self.out["serverWar"]
        self.assertNotIn("game=", query)
        self.assertNotIn("engine=", query)
        self.assertIn("seed=777", query)
        self.assertEqual(self.out["serverWarBack"]["engine"], "v1")
        self.assertEqual(self.out["serverWarBack"]["maxRounds"], 0)

    def test_blackjack_and_batch_runs_write_their_seed_and_kind(self):
        self.assertTrue(self.out["serverBlackjack"].startswith("game=blackjack&"))
        self.assertIn("seed=778", self.out["serverBlackjack"])
        self.assertIn("mode=batch&engine=v2&", self.out["batchNative"])
        self.assertIn("seed=4242", self.out["batchNative"])
        self.assertNotIn("engine=", self.out["batchPython"])
        self.assertIn("seed=4243", self.out["batchPython"])
        self.assertTrue(self.out["batchBlackjack"].startswith("game=blackjack&mode=batch&"))
        self.assertIn("seed=4244", self.out["batchBlackjack"])
        self.assertNotIn("engine=", self.out["batchBlackjack"])

    def test_blackjack_batch_links_name_the_engine_that_ran_them(self):
        self.assertTrue(self.out["batchBlackjackNative"].startswith(
            "game=blackjack&mode=batch&engine=v2&"))
        self.assertIn("seed=4245", self.out["batchBlackjackNative"])
        # The Python fallback's batch says so, unlike War's.
        self.assertTrue(self.out["batchBlackjackPython"].startswith(
            "game=blackjack&mode=batch&engine=v1&"))
        self.assertIn("seed=4246", self.out["batchBlackjackPython"])
        # Read back as written, though a batch never sends its engine; an old
        # batch link names none and gets none.
        links = self.out["blackjackBatchLinks"]
        self.assertNotIn("engine", links["old"])
        self.assertEqual(links["v1"]["engine"], "v1")

    def test_legacy_war_link_keeps_its_old_defaults(self):
        legacy = self.out["legacy"]
        self.assertEqual(legacy["noEngineNoCap"]["engine"], "v1")
        self.assertEqual(legacy["noEngineNoCap"]["maxRounds"], 1_000_000)
        self.assertEqual(legacy["deepLink"]["round"], 42)
        # engine=v2 links were always written with their cap; none is invented.
        self.assertEqual(legacy["v2NoCap"]["engine"], "v2")
        self.assertNotIn("maxRounds", legacy["v2NoCap"])
        self.assertEqual(legacy["withCap"]["maxRounds"], 0)
        # Without run=1 a link only fills the form.
        self.assertNotIn("engine", legacy["prefillOnly"])
        self.assertNotIn("maxRounds", legacy["prefillOnly"])

    def test_blackjack_and_batch_links_never_get_the_legacy_defaults(self):
        for name, config in self.out["modern"].items():
            with self.subTest(link=name):
                self.assertNotIn("maxRounds", config)
        self.assertNotIn("engine", self.out["modern"]["warBatch"])

    def test_blackjack_single_links_name_their_engine(self):
        links = self.out["blackjackLinks"]
        # Written before Blackjack ran in the browser: the server's engine.
        self.assertEqual(links["old"]["engine"], "v1")
        self.assertEqual(links["v2"]["engine"], "v2")
        self.assertEqual(links["v2"]["players"], 1000)
        # Without run=1 a link only fills the form; Simulate picks the engine.
        self.assertNotIn("engine", links["prefill"])
        self.assertIn("engine=v2&", self.out["roundTrips"]["blackjackSingleV2"]["query"])
        self.assertNotIn("engine=", self.out["roundTrips"]["blackjackSingleServer"]["query"])
        self.assertNotIn("engine=", self.out["serverBlackjack"])

    def test_engine_choice_for_a_simulate(self):
        pick = self.out["pick"]
        free = {"engine": "v2", "linked": False}
        server = {"engine": "v1", "linked": False}
        # A fresh Simulate prefers the browser engine and may fall back.
        self.assertEqual(pick["blackjack:null:true"], free)
        self.assertEqual(pick["blackjack:null:false"], server)
        self.assertEqual(pick["war:null:true"], free)
        # A link without engine=v2 plays on the server.
        self.assertEqual(pick["blackjack:v1:true"], server)
        self.assertEqual(pick["war:v1:true"], server)
        # A Blackjack v2 link (or a v2 row's Replay) is pinned to the browser
        # engine, with or without WebAssembly: the page refuses rather than
        # fall back.
        for wasm in ("true", "false"):
            self.assertEqual(pick[f"blackjack:v2:{wasm}"], {"engine": "v2", "linked": True})
        # War's v2 links fall back as they always have.
        self.assertEqual(pick["war:v2:true"], free)
        self.assertEqual(pick["war:v2:false"], server)
        # A batch runs where the server runs it.
        self.assertEqual(pick["blackjackBatch"], server)

    # ------------------------------------------------- seats, decks, shoe

    def test_seat_and_deck_limits_follow_where_the_game_runs(self):
        limits = self.out["limits"]
        for kind in ("single", "batch"):
            for wasm in ("true", "false"):
                with self.subTest(game="war", kind=kind, wasm=wasm):
                    war = limits[f"war:{kind}:{wasm}"]
                    self.assertEqual((war["seatsMin"], war["seatsMax"], war["decksMax"]), (2, 1000, 1000))
        # The browser engine takes 1,000 seats and decks; so does a batch,
        # which runs on the server whatever the browser can do.
        for key in ("blackjack:single:true", "blackjack:batch:true", "blackjack:batch:false"):
            with self.subTest(key=key):
                bj = limits[key]
                self.assertEqual((bj["seatsMin"], bj["seatsMax"], bj["decksMax"]), (1, 1000, 1000))
                self.assertEqual(bj["seatsTitle"], "1–1000")
        # Without WebAssembly a single game runs on the server's Python
        # engine: 200 of each, and the inputs say why.
        py = limits["blackjack:single:false"]
        self.assertEqual((py["seatsMin"], py["seatsMax"], py["decksMax"]), (1, 200, 200))
        self.assertIn("server", py["seatsTitle"])
        self.assertIn("server", py["decksTitle"])

    def test_blackjack_shoe_rule(self):
        self.assertEqual(self.out["minDecks"],
                         {"1": 1, "12": 1, "13": 2, "25": 2, "26": 3, "200": 16, "1000": 77})
        shoe = self.out["shoe"]
        self.assertIsNone(shoe["1000:77"])
        self.assertEqual(shoe["1000:76"], "1,000 seats need at least 77 decks")
        self.assertIsNone(shoe["12:1"])
        self.assertEqual(shoe["13:1"], "13 seats need at least 2 decks")
        self.assertIsNone(shoe["200:16"])
        self.assertEqual(shoe["200:15"], "200 seats need at least 16 decks")

    def test_blackjack_hint_beside_seats_and_decks(self):
        hints = self.out["bjHints"]
        quiet = {"text": "", "warn": False}
        # A table one deck seats needs no hint.
        self.assertEqual(hints["4:6:single:true"], quiet)
        self.assertEqual(hints["12:1:single:true"], quiet)
        self.assertEqual(hints["13:2:single:true"], {"text": "13 seats need at least 2 decks", "warn": False})
        self.assertEqual(hints["1000:77:single:true"],
                         {"text": "1,000 seats need at least 77 decks", "warn": False})
        # Short of the rule it warns, in the words the run is refused with.
        for key in ("1000:76:single:true", "1000:76:batch:true"):
            self.assertEqual(hints[key], {"text": "1,000 seats need at least 77 decks", "warn": True})
        # Without WebAssembly, a single game past the server's limits says why.
        for key in ("1000:77:single:false", "200:201:single:false"):
            self.assertEqual(hints[key], {"text": self.out["serverLimitText"], "warn": True})
        self.assertEqual(hints["200:16:single:false"],
                         {"text": "200 seats need at least 16 decks", "warn": False})
        # A batch runs on the server's native core: the browser doesn't matter.
        self.assertEqual(hints["1000:77:batch:false"],
                         {"text": "1,000 seats need at least 77 decks", "warn": False})
        self.assertEqual(self.out["linkRefusal"],
                         "This link's game runs in the browser engine, which this browser can't run")

    # ------------------------------------------------------------- banner

    def test_banner_summarizes_more_than_three_eliminations(self):
        n = self.out["narration"]
        self.assertEqual(n["one"], "Ada eliminated (#7)")
        self.assertEqual(n["three"], "Ada eliminated (#5) · Bo eliminated (#6) · Cy eliminated (#4)")
        self.assertEqual(n["fourContiguous"], "4 players eliminated (#9–#12)")
        self.assertEqual(n["big"], "210 players eliminated (#791–#1000)")
        self.assertEqual(n["gapped"], "5 players eliminated (#2, #4, #9 and 2 more)")

    # ------------------------------------------------------- speed labels

    def test_short_game_speed_labels_say_the_real_time(self):
        labels = self.out["speedLabels"]
        self.assertEqual(labels["d60"], "game in ~33 s · 3 rnd/s")
        self.assertEqual(labels["d240"], labels["d60"])
        self.assertEqual(labels["d30"], "game in ~30 s · 3 rnd/s")
        self.assertEqual(labels["1"], "1 rnd/s · game in ~2 min")
        self.assertEqual(labels["10"], "10 rnd/s · game in ~10 s")

    # ---------------------------------------------------- rounds estimate

    def test_every_lattice_cell_estimate_is_the_measured_cell(self):
        cells = self.out["grid"]["cells"]
        for key, est in self.out["latticeEstimates"].items():
            median, p10, p90, _rps = cells[key]
            with self.subTest(cell=key):
                self.assertAlmostEqual(est["median"] / median, 1, places=9)
                self.assertAlmostEqual(est["p10"] / p10, 1, places=9)
                self.assertAlmostEqual(est["p90"] / p90, 1, places=9)

    def test_edges_are_where_rows_first_deal_everyone(self):
        grid = self.out["grid"]
        for p in grid["players"]:
            edge = math.ceil(p / 52)
            with self.subTest(players=p):
                if edge in grid["decks"]:
                    self.assertIn(f"{p}:{edge}", grid["cells"])
                    self.assertNotIn(str(p), grid["edges"])
                else:
                    self.assertEqual(grid["edges"][str(p)][0], edge)

    def test_1000_players_on_20_decks(self):
        est = self.out["queries"]["1000:20"]["estimate"]
        # A measured 200-game run: median 1,334, p10 101, p90 75,389.
        self.assertGreaterEqual(est["median"], 1000)
        self.assertLess(est["median"], 5000)
        self.assertLessEqual(est["p10"], 200)
        self.assertGreaterEqual(est["p90"], 75_000)

    def test_queries_whose_upper_row_cannot_be_dealt(self):
        for key in ("700:14", "200:4", "100:2", "300:6"):
            q = self.out["queries"][key]
            with self.subTest(query=key):
                est = q["estimate"]
                for i, field in enumerate(("median", "p10", "p90")):
                    value = est[field]
                    self.assertTrue(math.isfinite(value))
                    lo, hi = sorted((q["rows"]["lo"][i], q["rows"]["hi"][i]))
                    self.assertGreaterEqual(value, lo * (1 - 1e-9))
                    self.assertLessEqual(value, hi * (1 + 1e-9))

    def test_too_few_cards_has_no_estimate(self):
        self.assertIsNone(self.out["queries"]["1000:19"]["estimate"])

    # ------------------------------------------------- the end of Blackjack

    def end(self, name):
        return self.out["blackjackEnds"][name]

    def test_one_top_seat_is_named_the_winner(self):
        summary = self.ends["v1Winner"]["summary"]
        self.assertIsNotNone(summary["winner"])
        name = summary["winner_name"]
        bankroll = summary["seats"][str(summary["winner"])]["bankroll"]
        end = self.end("v1Winner")
        self.assertTrue(end["finale"].startswith(
            f'🏆 <span class="win-name">{name}</span> finishes {signed(bankroll)}u — table '),
            end["finale"])
        self.assertEqual(end["tile"], f"{name} · {signed(bankroll)}u")

    def test_a_tie_from_either_engine_names_every_tied_seat(self):
        for name, bankroll in (("v1Tie", "+1.5"), ("v2Tie", "+3")):
            with self.subTest(engine=name):
                summary = self.ends[name]["summary"]
                self.assertTrue(summary["completed"])
                self.assertIsNone(summary["winner"])
                end = self.end(name)
                seats = ('<span class="win-name">Seat 2</span>, '
                         '<span class="win-name">Seat 3</span> and '
                         '<span class="win-name">Seat 4</span>')
                self.assertTrue(end["finale"].startswith(
                    f"Tie: {seats} finish {bankroll}u — table "), end["finale"])
                self.assertTrue(end["finale"].endswith(" over 20 rounds."), end["finale"])
                self.assertEqual(end["tile"], f"Tie · {bankroll}u")
                self.assertEqual(end["tip"], "Tied: Seat 2, Seat 3 and Seat 4")

    def test_tie_wording_by_how_many_seats_tie(self):
        self.assertEqual(
            self.end("twoTie")["finale"],
            'Tie: <span class="win-name">Seat 1</span> and <span class="win-name">Seat 5</span> '
            "finish +4u — table +6.5u over 10 rounds.")
        self.assertEqual(self.end("twoTie")["tip"], "Tied: Seat 1 and Seat 5")
        self.assertIn("Tie: " + ", ".join(f'<span class="win-name">Seat {i}</span>'
                                           for i in (1, 2, 3)) +
                      ' and <span class="win-name">Seat 4</span> finish +2u',
                      self.end("fourTie")["finale"])
        # Past four tied seats the finale counts them; the tooltip still names each.
        self.assertEqual(self.end("sevenTie")["finale"],
                         "Tie: 7 seats finish -0.5u — table -5.5u over 10 rounds.")
        self.assertEqual(self.end("sevenTie")["tile"], "Tie · -0.5u")
        self.assertEqual(self.end("sevenTie")["tip"],
                         "Tied: Seat 1, Seat 2, Seat 3, Seat 4, Seat 5, Seat 6 and Seat 7")

    def test_an_unfinished_game_names_no_one(self):
        end = self.end("unfinished")
        self.assertEqual(end["finale"], "Table finishes +2u over 10 rounds.")
        self.assertEqual(end["tile"], "—")


if __name__ == "__main__":
    unittest.main()
