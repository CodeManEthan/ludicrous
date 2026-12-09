"""Run the Python Blackjack engine over a fixed grid and dump one JSON row per session.

The Rust port replays every row and must reproduce every field, plus the
CRC-32 and length of the session's whole event log as NDJSON (one
`json.dumps(event.to_dict())` per line), so one row checks every event of
the session byte for byte without storing it.

Besides the seats' tallies, each row counts the shuffles apart (the opening
one; whole rebuilds between rounds because the shoe fell below the
threshold; whole rebuilds between rounds because the round before refilled;
mid-round refills), the hands that stopped because no card was left (the
dealer's included), the cards left in the shoe, and a CRC-32 of every
round's bankrolls. The grid must hold a refill, a rebuild after a refill and
a hand stopped for no card; the generator fails if it doesn't.

Each configuration runs twice, once per random source:

* "cpython": `random.Random(seed)`, the Python engine as it ships. The Rust
  side plays it with its test-only MT19937 port (`cpython-rng` feature).
* "v2": the same Python engine with its RNG swapped for
  `v2_rng_reference.Xoshiro256ss`, the independent Python implementation
  of the v2 seed namespace. The Rust side plays it with the xoshiro256**
  source that ships in the browser and the batch runner, so these rows
  prove a v2 seed is the same session in both languages.

    python3 core-rs/oracle/gen_oracle_blackjack.py

Writes core-rs/crates/ludicrous-core/tests/data/oracle_blackjack.jsonl.
"""
import json
import os
import sys
import time
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, REPO)
sys.path.insert(0, HERE)

from engine import events as ev  # noqa: E402
from engine.blackjack import BlackjackGame, hand_value  # noqa: E402
from v2_rng_reference import Xoshiro256ss  # noqa: E402

DATA = os.path.join(HERE, "..", "crates", "ludicrous-core", "tests", "data")
OUT = os.path.join(DATA, "oracle_blackjack.jsonl")

ALL = ["basic", "never-bust", "hit-below-15", "hit-below-16", "hit-below-17"]
# Strategy lists, assigned round-robin. Every strategy alone, every one
# mixed with the others, repeats, and an order that isn't the registry's.
MIXES = [
    ["basic"],
    ["never-bust"],
    ["hit-below-15"],
    ["hit-below-16"],
    ["hit-below-17"],
    ALL,
    ["hit-below-17", "basic", "basic"],
    ["never-bust", "hit-below-15", "basic", "hit-below-16"],
]


def grid():
    """(seats, decks, rounds, strategies, seed) tuples."""
    cases = []
    # One seat: the smallest table, every strategy, long sessions.
    for i, mix in enumerate(MIXES):
        for decks in (1, 2, 6):
            for seed in range(5):
                cases.append((1, decks, 300, mix, 1000 * i + 10 * decks + seed))
    # One deck at every table size it takes (1 to 12 seats: 12 is the most,
    # and the shoe runs dry mid-round often there), and everyday tables of 1
    # to 10 seats on 2, 6 and 8 decks.
    for seats in range(1, 13):
        for decks in (1, 2, 6, 8):
            if decks > 1 and seats > 10:
                continue
            for k, mix in enumerate(MIXES):
                cases.append((seats, decks, 80, mix, 50_000 + 100 * seats + 10 * decks + k))
    # Seven seats, the size of a real table, over more seeds.
    for seed in range(40):
        cases.append((7, 6, 100, MIXES[seed % len(MIXES)], 7_000 + seed))
    # Wide tables, where the refill is common near the fewest decks.
    for seats, decks in ((26, 3), (50, 8), (100, 8), (200, 16), (200, 200), (500, 40)):
        for k in (0, 5, 6):
            cases.append((seats, decks, 30, MIXES[k], 90_000 + seats + decks + k))
    # 1,000 seats: the smallest legal shoe (77 decks), 100 decks, and the
    # 1,000-deck maximum.
    for decks in (77, 100, 1000):
        for k in (0, 5, 6):
            cases.append((1000, decks, 20, MIXES[k], 123_000 + decks + k))
    # Round counts: 1, 7 and 1,000 (100 is the seven-seat block above).
    cases.append((4, 6, 1, ALL, 0))
    cases.append((12, 1, 1, ["basic"], 1))
    cases.append((5, 2, 7, ALL, 7))
    cases.append((12, 1, 7, MIXES[6], 8))
    cases.append((2, 1, 1000, ALL, 0))
    cases.append((6, 1, 1000, ["basic"], 2))
    # Found by searching seeds at 12 seats on one deck with basic strategy:
    # a round takes every card, so hands (seat and dealer) stop for no card
    # in round 16 of seed 6233, and the dealer alone in round 7 of seed 3821.
    cases.append((12, 1, 20, ["basic"], 6233))
    cases.append((12, 1, 10, ["basic"], 3821))
    # The smallest legal shoe at a small table, and seeds that take MT19937's
    # two-word seeding path.
    cases.append((12, 1, 200, ALL, 3))
    cases.append((3, 1, 200, ["basic"], 2**32 + 7))
    cases.append((4, 6, 150, ALL, 2**63 + 11))
    # The sessions behind the Python golden recordings in tests/golden/.
    for seed in (0, 1):
        cases.append((4, 6, 50, ["basic"], seed))
        cases.append((5, 6, 100, ["basic", "never-bust", "hit-below-16"], seed))
    return cases


def play(seats, decks, rounds, strategies, seed, rng):
    game = BlackjackGame(seats, decks, rounds, strategies=strategies, seed=seed)
    if rng == "v2":
        game.rng = Xoshiro256ss(seed)
    crc = 0
    nbytes = 0
    nevents = 0
    soft17_stands = 0
    bankroll_crc = 0
    full = decks * 52
    # shuffles counted apart, and the shoe followed card by card from the
    # events, so a stand while no card is left can be told from a choice
    shuffles = {"start": 0, "threshold": 0, "after_refill": 0, "refills": 0}
    no_card_stops = 0
    track = {"left": 0, "refilled": False, "refilled_before": False}

    def take(events):
        nonlocal crc, nbytes, nevents, no_card_stops
        in_round = False
        table = 0
        revealed = False
        for e in events:
            line = (json.dumps(e.to_dict()) + "\n").encode()
            crc = zlib.crc32(line, crc)
            nbytes += len(line)
            nevents += 1
            if isinstance(e, ev.ShoeShuffled):
                track["left"] = e.cards
                if e.round == 0:
                    shuffles["start"] += 1
                elif in_round:
                    shuffles["refills"] += 1
                    track["refilled"] = True
                elif track["refilled_before"]:
                    shuffles["after_refill"] += 1
                else:
                    shuffles["threshold"] += 1
            elif isinstance(e, ev.RoundStarted):
                in_round = True
                track["refilled"] = False
            elif isinstance(e, ev.CardDealt):
                track["left"] -= 1
                table += 1
            elif isinstance(e, ev.SeatAction) and e.action == "stand":
                if track["left"] == 0 and (track["refilled"] or table >= full):
                    no_card_stops += 1
            elif isinstance(e, ev.DealerRevealed):
                revealed = True
            elif isinstance(e, ev.HandResult) and e.seat == 1 and e.hand == 0:
                # the dealer draws to 17 unless no card is left
                if revealed and e.dealer_total < 17:
                    no_card_stops += 1
            elif isinstance(e, ev.RoundSettled):
                track["refilled_before"] = track["refilled"]

    game.start()
    take(game.events)
    game.events.clear()
    while not game.is_over:
        round_events = game.play_round()
        take(round_events)
        halves = ",".join(str(int(game.seats[i].bankroll * 2)) for i in range(1, seats + 1))
        bankroll_crc = zlib.crc32((halves + "\n").encode(), bankroll_crc)
        # The dealer standing on a soft 17 (S17) is the rule a hit-soft-17
        # variant would change; count it so the fixture proves it happens.
        dealer = [e.card for e in round_events if isinstance(e, ev.CardDealt) and e.seat == 0]
        if any(isinstance(e, ev.DealerRevealed) for e in round_events):
            if hand_value(dealer) == (17, True):
                soft17_stands += 1
        game.events.clear()

    s = game.summary()
    seat_ids = range(1, seats + 1)
    return {
        "rng": rng,
        "num_seats": seats,
        "num_decks": decks,
        "num_rounds": rounds,
        "strategies": strategies,
        "seed": seed,
        "rounds": s["rounds"],
        "completed": s["completed"],
        "winner": s["winner"],
        "standings": s["standings"],
        "bankroll_half": [int(game.seats[i].bankroll * 2) for i in seat_ids],
        "hands": [game.seats[i].hands for i in seat_ids],
        "wins": [game.seats[i].wins for i in seat_ids],
        "losses": [game.seats[i].losses for i in seat_ids],
        "pushes": [game.seats[i].pushes for i in seat_ids],
        "blackjacks": [game.seats[i].blackjacks for i in seat_ids],
        "busts": [game.seats[i].busts for i in seat_ids],
        "splits": [game.seats[i].splits for i in seat_ids],
        "per_strategy": [
            [name, entry["hands"], int(entry["net"] * 2), entry["seats"], entry["ev"]]
            for name, entry in s["per_strategy"].items()
        ],
        "shuffles_start": shuffles["start"],
        "shuffles_threshold": shuffles["threshold"],
        "shuffles_after_refill": shuffles["after_refill"],
        "refills": shuffles["refills"],
        "no_card_stops": no_card_stops,
        "dealer_soft17_stands": soft17_stands,
        "shoe_left": len(game.shoe),
        "bankrolls_crc32": bankroll_crc,
        "events": nevents,
        "event_bytes": nbytes,
        "event_crc32": crc,
    }


def main():
    cases = grid()
    t0 = time.perf_counter()
    n = 0
    seen = {"refills": 0, "shuffles_after_refill": 0, "no_card_stops": 0}
    with open(OUT, "w") as fh:
        for rng in ("cpython", "v2"):
            for seats, decks, rounds, mix, seed in cases:
                row = play(seats, decks, rounds, mix, seed, rng)
                fh.write(json.dumps(row, separators=(",", ":")) + "\n")
                if rng == "cpython":
                    for key in seen:
                        seen[key] += row[key] > 0
                n += 1
                if n % 100 == 0:
                    print(f"  {n}/{2 * len(cases)}  ({time.perf_counter() - t0:.1f}s)", flush=True)
    print(f"{n} sessions -> {os.path.relpath(OUT, REPO)} in {time.perf_counter() - t0:.1f}s")
    print(f"cpython sessions with refills, rebuilds after a refill, no-card stops: {seen}")
    missing = [key for key, count in seen.items() if not count]
    if missing:
        raise SystemExit(f"the grid has no session with {missing}")


if __name__ == "__main__":
    main()
