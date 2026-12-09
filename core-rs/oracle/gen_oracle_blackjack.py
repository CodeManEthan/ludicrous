"""Run the Python Blackjack engine over a fixed grid and dump one JSON row per session.

The Rust port replays every row and must reproduce every field, plus the
CRC-32 and length of the session's whole event log as NDJSON (one
`json.dumps(event.to_dict())` per line), so one row checks every event of
the session byte for byte without storing it.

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
    # Everyday tables. 1 deck at 7 and 12 seats runs the shoe dry mid-round.
    for seats in (2, 3, 5, 7, 12):
        for decks in (1, 2, 6, 8):
            if decks * 52 < (seats + 1) * 4:
                continue
            for k, mix in enumerate(MIXES):
                cases.append((seats, decks, 80, mix, 50_000 + 100 * seats + 10 * decks + k))
    # Seven seats, the size of a real table, over more seeds.
    for seed in range(150):
        cases.append((7, 6, 100, MIXES[seed % len(MIXES)], 7_000 + seed))
    # Wide tables.
    for seats, decks in ((26, 3), (50, 8), (100, 8), (200, 16), (200, 200)):
        for k in (0, 5, 6):
            cases.append((seats, decks, 30, MIXES[k], 90_000 + seats + decks + k))
    # 1,000 seats: the smallest legal shoe (77 decks, every round runs it dry),
    # a mid-size one, and the 1,000-deck maximum.
    for decks in (77, 300, 1000):
        for k in (0, 5, 6):
            cases.append((1000, decks, 25, MIXES[k], 123_000 + decks + k))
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
    reshuffles = 0
    midround = 0
    soft17_stands = 0

    def take(events):
        nonlocal crc, nbytes, nevents, reshuffles, midround
        started = False
        for e in events:
            line = (json.dumps(e.to_dict()) + "\n").encode()
            crc = zlib.crc32(line, crc)
            nbytes += len(line)
            nevents += 1
            if isinstance(e, ev.RoundStarted):
                started = True
            if isinstance(e, ev.ShoeShuffled) and e.round > 0:
                reshuffles += 1
                if started:
                    midround += 1

    game.start()
    take(game.events)
    game.events.clear()
    while not game.is_over:
        round_events = game.play_round()
        take(round_events)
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
        "reshuffles": reshuffles,
        "midround_reshuffles": midround,
        "dealer_soft17_stands": soft17_stands,
        "shoe_left": len(game.shoe),
        "events": nevents,
        "event_bytes": nbytes,
        "event_crc32": crc,
    }


def main():
    cases = grid()
    t0 = time.perf_counter()
    n = 0
    with open(OUT, "w") as fh:
        for rng in ("cpython", "v2"):
            for seats, decks, rounds, mix, seed in cases:
                row = play(seats, decks, rounds, mix, seed, rng)
                fh.write(json.dumps(row, separators=(",", ":")) + "\n")
                n += 1
                if n % 100 == 0:
                    print(f"  {n}/{2 * len(cases)}  ({time.perf_counter() - t0:.1f}s)", flush=True)
    print(f"{n} sessions -> {os.path.relpath(OUT, REPO)} in {time.perf_counter() - t0:.1f}s")


if __name__ == "__main__":
    main()
