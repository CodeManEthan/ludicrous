"""Dump a Python event recording as NDJSON, for the Rust JSON sink to match.

One line per event, exactly `json.dumps(event.to_dict())`. The Rust writer
is hand-rolled, so this is the only thing standing between it and a subtle
key-order or spacing drift that would break every replay client.

    python3 core-rs/oracle/gen_event_fixture.py
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, REPO)

from engine import events as ev  # noqa: E402
from engine.blackjack import BlackjackGame, hand_value  # noqa: E402
from engine.war import WarGame  # noqa: E402

OUT_DIR = os.path.join(HERE, "..", "crates", "ludicrous-core", "tests", "data")

# Small games, chosen because they hit wars, forfeits and a draw between
# them -- a 6-player game would produce a megabyte of high-card rounds and
# prove less.
CASES = [(4, 1, 3), (2, 1, 0), (5, 1, 11)]

# Blackjack (seats, decks, rounds, strategies, seed), picked by searching
# seeds so that between them they hold every edge in BJ_EDGES (checked
# below). The first is one deck at three seats with every strategy; the
# second runs a one-deck shoe dry mid-round three times; the third is the
# session where round 16 takes all 52 cards, so two seats' hands and the
# dealer stop for no card; the fourth has a round where every hand busts and
# the dealer never reveals, and a dealer standing on a soft 17.
BJ_CASES = [
    (3, 1, 30, ["basic", "never-bust", "hit-below-15", "hit-below-16", "hit-below-17"], 1),
    (12, 1, 6, ["basic", "hit-below-17"], 10),
    (12, 1, 16, ["basic"], 6233),
    (2, 1, 10, ["hit-below-17", "basic"], 22),
]

BJ_EDGES = (
    "dealer blackjack with a natural pushing",
    "a split to 4 hands",
    "split aces",
    "a double after a split",
    "a mid-round refill",
    "a whole rebuild after a refill",
    "a hand stopped for no card",
    "every hand busts and the dealer never reveals",
    "the dealer stands on a soft 17",
)


def bj_edges(game):
    """The BJ_EDGES one session's events hold."""
    found = set()
    full = game.num_decks * 52
    left = 0
    refilled_before = False
    rounds = {}
    for e in game.events:
        rounds.setdefault(e.round, []).append(e)
    for r in sorted(rounds):
        events = rounds[r]
        in_round = refilled = revealed = False
        table = 0
        dealer, last, split, dealt = [], {}, set(), {}
        for e in events:
            if isinstance(e, ev.ShoeShuffled):
                left = e.cards
                if in_round:
                    refilled = True
                    found.add("a mid-round refill")
                elif r > 0 and refilled_before:
                    found.add("a whole rebuild after a refill")
            elif isinstance(e, ev.RoundStarted):
                in_round = True
            elif isinstance(e, ev.CardDealt):
                left -= 1
                table += 1
                if e.seat == 0:
                    dealer.append(e.card)
                else:
                    last[(e.seat, e.hand)] = e.card
                    dealt[e.seat] = dealt.get(e.seat, 0) + 1
            elif isinstance(e, ev.HandSplit):
                if last[(e.seat, e.hand)].rank == 14:
                    found.add("split aces")
                last[(e.seat, e.new_hand)] = last[(e.seat, e.hand)]
                split.update({(e.seat, e.hand), (e.seat, e.new_hand)})
                if e.new_hand == 3:
                    found.add("a split to 4 hands")
            elif isinstance(e, ev.SeatAction):
                if e.action == "double" and (e.seat, e.hand) in split:
                    found.add("a double after a split")
                if e.action == "stand" and left == 0 and (refilled or table >= full):
                    found.add("a hand stopped for no card")
            elif isinstance(e, ev.DealerRevealed):
                revealed = True
        results = [e for e in events if isinstance(e, ev.HandResult)]
        if results:
            dealer_total = results[0].dealer_total
            if revealed and dealer_total < 17:
                found.add("a hand stopped for no card")
            if len(dealer) == 2 and dealer_total == 21 and any(
                    h.outcome == "push" and h.player_total == 21 and dealt.get(h.seat) == 2
                    and (h.seat, h.hand) not in split for h in results):
                found.add("dealer blackjack with a natural pushing")
            if not revealed and all(h.outcome == "bust" for h in results):
                found.add("every hand busts and the dealer never reveals")
            if revealed and hand_value(dealer) == (17, True):
                found.add("the dealer stands on a soft 17")
            refilled_before = refilled
    return found


def main():
    for players, decks, seed in CASES:
        g = WarGame(num_players=players, num_decks=decks, seed=seed)
        g.run(max_rounds=2_000_000)
        name = f"events_{players}p{decks}d_seed{seed}.ndjson"
        path = os.path.join(OUT_DIR, name)
        with open(path, "w") as fh:
            for e in g.events:
                fh.write(json.dumps(e.to_dict()) + "\n")
        print(f"{name}: {len(g.events)} events, {g.round} rounds")
    found = set()
    for seats, decks, rounds, strategies, seed in BJ_CASES:
        g = BlackjackGame(seats, decks, rounds, strategies=strategies, seed=seed)
        g.run()
        edges = bj_edges(g)
        found |= edges
        print(f"  seats {seats} decks {decks} seed {seed}: {sorted(edges)}")
        name = f"events_bj_{seats}s{decks}d{rounds}r_seed{seed}.ndjson"
        path = os.path.join(OUT_DIR, name)
        with open(path, "w") as fh:
            for e in g.events:
                fh.write(json.dumps(e.to_dict()) + "\n")
        print(f"{name}: {len(g.events)} events, {g.round} rounds")
    missing = [edge for edge in BJ_EDGES if edge not in found]
    if missing:
        raise SystemExit(f"no Blackjack fixture holds: {missing}")


if __name__ == "__main__":
    main()
