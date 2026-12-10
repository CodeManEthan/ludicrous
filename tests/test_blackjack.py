"""Tests for the Blackjack engine and strategies.

Rigged games overwrite the shoe after start(); cards are listed in deal
order (the engine pops from the end, so the helper reverses them). Deal
order each round: one card per seat, dealer upcard, second card per seat,
dealer hole card, then hit/double cards as requested.
"""
import random
import unittest
from collections import Counter

from engine import events as ev
from engine.blackjack import (
    DOUBLE, HIT, SPLIT, STAND, BasicStrategy, BlackjackGame, hand_value,
)
from engine.cards import Card, build_shoe


def C(rank, suit="Spades"):
    return Card(rank, suit)


def rigged(cards_in_deal_order, seats=1, strategies=None, rounds=1):
    game = BlackjackGame(seats, 1, rounds, strategies=strategies or ["basic"], seed=0)
    game.start()
    game.shoe = list(reversed(cards_in_deal_order))
    game._reshuffle_at = 0  # keep the rigged shoe
    return game


def results(game):
    return [e for e in game.events if isinstance(e, ev.HandResult)]


class TestHandValue(unittest.TestCase):
    def test_values(self):
        self.assertEqual(hand_value([C(14)]), (11, True))
        self.assertEqual(hand_value([C(14), C(14, "Hearts")]), (12, True))
        self.assertEqual(hand_value([C(14), C(13)]), (21, True))
        self.assertEqual(hand_value([C(14), C(6)]), (17, True))
        self.assertEqual(hand_value([C(14), C(6), C(10)]), (17, False))
        self.assertEqual(hand_value([C(10), C(9), C(5)]), (24, False))
        self.assertEqual(hand_value([C(14), C(14, "Hearts"), C(9)]), (21, True))


class TestRounds(unittest.TestCase):
    def test_player_blackjack_pays_three_to_two(self):
        game = rigged([C(14), C(9, "Diamonds"), C(13), C(5, "Clubs")])
        game.play_round()
        self.assertEqual(results(game)[0].outcome, "blackjack")
        self.assertEqual(game.seats[1].bankroll, 1.5)
        self.assertEqual(game.seats[1].blackjacks, 1)

    def test_dealer_blackjack_beats_ordinary_hand(self):
        game = rigged([C(10), C(14, "Diamonds"), C(9, "Hearts"), C(13, "Clubs")])
        game.play_round()
        self.assertEqual(results(game)[0].outcome, "lose")
        self.assertEqual(game.seats[1].bankroll, -1.0)
        # dealer peeked: the player never acted
        self.assertEqual([e for e in game.events if isinstance(e, ev.SeatAction)], [])

    def test_both_blackjacks_push(self):
        game = rigged([C(14), C(14, "Diamonds"), C(13), C(12, "Clubs")])
        game.play_round()
        self.assertEqual(results(game)[0].outcome, "push")
        self.assertEqual(game.seats[1].bankroll, 0.0)

    def test_player_busts(self):
        game = rigged(
            [C(10, "Hearts"), C(7, "Diamonds"), C(6, "Hearts"), C(9, "Diamonds"), C(10)],
            strategies=["hit-below-17"],
        )
        game.play_round()
        self.assertEqual(results(game)[0].outcome, "bust")
        self.assertEqual(game.seats[1].bankroll, -1.0)
        self.assertEqual(game.seats[1].busts, 1)

    def test_dealer_busts_player_wins(self):
        game = rigged(
            [C(10, "Hearts"), C(6, "Diamonds"), C(8, "Hearts"), C(10, "Clubs"), C(10, "Diamonds")]
        )
        game.play_round()
        self.assertEqual(results(game)[0].outcome, "win")
        self.assertEqual(results(game)[0].dealer_total, 26)
        self.assertEqual(game.seats[1].bankroll, 1.0)

    def test_equal_totals_push(self):
        game = rigged([C(10, "Hearts"), C(10, "Diamonds"), C(8, "Hearts"), C(8, "Clubs")])
        game.play_round()
        self.assertEqual(results(game)[0].outcome, "push")

    def test_double_down_doubles_the_payout(self):
        # basic strategy: 11 vs dealer 6 -> double; dealer 16 draws to bust
        game = rigged(
            [C(6, "Hearts"), C(6, "Diamonds"), C(5, "Hearts"), C(10, "Clubs"),
             C(13), C(10, "Diamonds")]
        )
        game.play_round()
        actions = [e.action for e in game.events if isinstance(e, ev.SeatAction)]
        self.assertEqual(actions, [DOUBLE])
        self.assertEqual(game.seats[1].bankroll, 2.0)
        # doubled hand took exactly one card
        player_cards = [e for e in game.events
                        if isinstance(e, ev.CardDealt) and e.seat == 1]
        self.assertEqual(len(player_cards), 3)

    def test_session_ends_and_bankroll_is_sum_of_payouts(self):
        game = BlackjackGame(3, 2, num_rounds=50,
                             strategies=["basic", "hit-below-17"], seed=5)
        game.run()
        self.assertTrue(game.is_over)
        self.assertEqual(game.round, 50)
        for seat in game.seats.values():
            payouts = sum(e.payout for e in results(game) if e.seat == seat.id)
            self.assertAlmostEqual(seat.bankroll, payouts)
            self.assertEqual(seat.hands, 50)


class TestSplitting(unittest.TestCase):
    def test_split_eights_then_double(self):
        # 8,8 v 6: split. Hand 0 draws 2 (10 v 6: double, draws 9 = 19);
        # hand 1 draws 10 (18: stand). Dealer 16 draws 10 and busts.
        game = rigged(
            [C(8), C(6, "Diamonds"), C(8, "Hearts"), C(10, "Clubs"),
             C(2), C(9), C(10, "Hearts"), C(10, "Diamonds")]
        )
        game.play_round()
        splits = [e for e in game.events if isinstance(e, ev.HandSplit)]
        self.assertEqual([(s.hand, s.new_hand) for s in splits], [(0, 1)])
        self.assertEqual(game.seats[1].splits, 1)
        res = results(game)
        self.assertEqual([r.hand for r in res], [0, 1])
        self.assertEqual([r.outcome for r in res], ["win", "win"])
        self.assertEqual([r.payout for r in res], [2.0, 1.0])  # hand 0 doubled
        self.assertEqual(game.seats[1].bankroll, 3.0)
        self.assertEqual(game.seats[1].wins, 2)
        self.assertEqual(game.seats[1].hands, 1)  # EV denominator: original hands

    def test_split_aces_get_one_card_and_no_blackjack_bonus(self):
        # A,A v 10: split. Each ace gets exactly one card, no further play:
        # hand 0 lands soft 16 (forced stand), hand 1 lands 21 — worth +1,
        # not the 3:2 blackjack payout. Dealer stands on 18.
        game = rigged(
            [C(14), C(10, "Diamonds"), C(14, "Hearts"), C(8, "Clubs"),
             C(5), C(10, "Hearts")]
        )
        game.play_round()
        self.assertEqual(game.seats[1].splits, 1)
        # both hands auto-played: no hit/stand/double decisions were made
        self.assertEqual([e for e in game.events if isinstance(e, ev.SeatAction)], [])
        res = results(game)
        self.assertEqual([r.outcome for r in res], ["lose", "win"])
        self.assertEqual([r.player_total for r in res], [16, 21])
        self.assertEqual(res[1].payout, 1.0)  # split 21 is not a blackjack
        self.assertEqual(game.seats[1].bankroll, 0.0)
        self.assertEqual(game.seats[1].blackjacks, 0)

    def test_resplit_capped_at_four_hands(self):
        # A stream of 8s: 8,8 v 6 resplits until the 4-hand cap, then each
        # 16 stands. Dealer 16 draws an 8 and busts; all four hands win.
        eights = [C(8, s) for s in
                  ("Hearts", "Clubs", "Diamonds", "Spades", "Hearts", "Clubs", "Diamonds")]
        game = rigged([C(8), C(6, "Diamonds"), C(8, "Hearts"), C(10, "Clubs")] + eights)
        game.play_round()
        self.assertEqual(game.seats[1].splits, 3)
        res = results(game)
        self.assertEqual([r.hand for r in res], [0, 1, 2, 3])
        self.assertEqual([r.outcome for r in res], ["win"] * 4)
        self.assertEqual(game.seats[1].bankroll, 4.0)

    def test_illegal_split_falls_back_to_strategy_line(self):
        # A strategy that answers "split" no matter what must not loop or be
        # forced into hitting: the engine re-asks without the split option
        # and, if it still insists, stands the hand.
        class AlwaysSplit:
            def decide(self, hand, dealer_up, can_double, can_split=False):
                return "split"

        game = rigged([C(10, "Hearts"), C(7, "Diamonds"), C(9, "Clubs"),
                       C(10, "Diamonds")])
        game.seats[1].strategy = AlwaysSplit()
        game.play_round()  # 10,9: no pair, so can_split is never offered
        actions = [e.action for e in game.events if isinstance(e, ev.SeatAction)]
        self.assertEqual(actions, [STAND])
        self.assertEqual(results(game)[0].outcome, "win")  # 19 v dealer 17

    def test_bankroll_still_sums_payouts_with_splits(self):
        game = BlackjackGame(3, 6, num_rounds=300, strategies=["basic"], seed=7)
        game.run()
        total_splits = sum(s.splits for s in game.seats.values())
        self.assertGreater(total_splits, 0)  # seed 7 must actually exercise splits
        for seat in game.seats.values():
            payouts = sum(e.payout for e in results(game) if e.seat == seat.id)
            self.assertAlmostEqual(seat.bankroll, payouts)
            self.assertEqual(seat.hands, 300)


class TestBasicStrategy(unittest.TestCase):
    def test_pair_chart_spot_checks(self):
        s = BasicStrategy()
        pair = lambda r: [C(r, "Hearts"), C(r, "Clubs")]
        self.assertEqual(s.decide(pair(14), 10, True, True), SPLIT)  # A,A always
        self.assertEqual(s.decide(pair(8), 10, True, True), SPLIT)   # 8,8 always
        self.assertEqual(s.decide(pair(8), 10, True, False), HIT)    # no split -> 16 v 10
        self.assertEqual(s.decide(pair(10), 6, True, True), STAND)   # never split 10s
        self.assertEqual(s.decide(pair(9), 6, True, True), SPLIT)    # 9,9 v 6
        self.assertEqual(s.decide(pair(9), 7, True, True), STAND)    # 9,9 v 7: stand 18
        self.assertEqual(s.decide(pair(7), 7, True, True), SPLIT)    # 7,7 v 7
        self.assertEqual(s.decide(pair(7), 8, True, True), HIT)      # 7,7 v 8
        self.assertEqual(s.decide(pair(6), 2, True, True), SPLIT)    # 6,6 v 2 (DAS)
        self.assertEqual(s.decide(pair(6), 7, True, True), HIT)      # 6,6 v 7
        self.assertEqual(s.decide(pair(5), 6, True, True), DOUBLE)   # 5,5 = a 10
        self.assertEqual(s.decide(pair(4), 5, True, True), SPLIT)    # 4,4 v 5 (DAS)
        self.assertEqual(s.decide(pair(4), 2, True, True), HIT)      # 4,4 v 2
        self.assertEqual(s.decide(pair(2), 7, True, True), SPLIT)    # 2,2 v 7 (DAS)
        self.assertEqual(s.decide(pair(2), 8, True, True), HIT)      # 2,2 v 8
    def test_chart_spot_checks(self):
        s = BasicStrategy()
        hard = lambda a, b: [C(a, "Hearts"), C(b, "Clubs")]
        self.assertEqual(s.decide(hard(10, 6), 10, True), HIT)     # 16 v 10
        self.assertEqual(s.decide(hard(10, 6), 6, True), STAND)    # 16 v 6
        self.assertEqual(s.decide(hard(10, 2), 2, True), HIT)      # 12 v 2
        self.assertEqual(s.decide(hard(10, 2), 4, True), STAND)    # 12 v 4
        self.assertEqual(s.decide(hard(6, 5), 6, True), DOUBLE)    # 11 v 6
        self.assertEqual(s.decide(hard(6, 5), 6, False), HIT)      # 11 v 6, no double
        self.assertEqual(s.decide(hard(5, 4), 3, True), DOUBLE)    # 9 v 3
        self.assertEqual(s.decide(hard(5, 5), 10, True), HIT)      # 10 v 10
        soft = lambda b: [C(14, "Hearts"), C(b, "Clubs")]
        self.assertEqual(s.decide(soft(7), 9, True), HIT)          # A7 v 9
        self.assertEqual(s.decide(soft(7), 3, True), DOUBLE)       # A7 v 3
        self.assertEqual(s.decide(soft(7), 2, True), STAND)        # A7 v 2
        self.assertEqual(s.decide(soft(8), 6, True), STAND)        # A8



def no_card_stops(game):
    """Hands (the dealer's included) that stopped because no card was left,
    read from the event log: a stand while the shoe is empty and can't be
    refilled, and a dealer who revealed but finished under 17."""
    stops = []
    left = table = 0
    in_round = refilled = revealed = False
    full = game.num_decks * 52
    for e in game.events:
        if isinstance(e, ev.ShoeShuffled):
            left = e.cards
            refilled = in_round
        elif isinstance(e, ev.RoundStarted):
            in_round, refilled, revealed, table = True, False, False, 0
        elif isinstance(e, ev.CardDealt):
            left -= 1
            table += 1
        elif isinstance(e, ev.SeatAction) and e.action == STAND:
            if left == 0 and (refilled or table >= full):
                stops.append((e.round, e.seat, e.hand))
        elif isinstance(e, ev.DealerRevealed):
            revealed = True
        elif isinstance(e, ev.HandResult) and e.seat == 1 and e.hand == 0:
            if revealed and e.dealer_total < 17:
                stops.append((e.round, 0, 0))
        elif isinstance(e, ev.RoundSettled):
            in_round = False
    return stops


class ShoeAudit:
    """Watches every card a game deals and checks that no round deals a card
    the shoe doesn't hold.

    After every card dealt: for each of the 52 cards, the copies on the table
    plus the copies in the shoe never exceed `decks`. A plain draw moves one
    card from the shoe to the table and changes no card's sum, so the sums are
    recounted whole only when the shoe was replaced (a whole rebuild or a
    refill) and otherwise checked for the card just dealt.

    At each round's end: the shoe, the table and the discards make exactly
    `decks` decks. The audit keeps the discards itself: each round's table
    joins them, and a refill or a whole rebuild empties them.
    """

    def __init__(self, test, game):
        self.test = test
        self.game = game
        self.decks = game.num_decks
        self.table = Counter()
        self.discards = Counter()
        self.shoe = None
        self.expected_len = None
        self.round_draws = 0
        self.rebuilds = []  # rounds whose shoe was rebuilt whole before the deal
        self.refills = []  # rounds whose shoe was refilled mid-round
        original = game._draw

        def draw():
            card = original()
            self._after_draw(card)
            return card

        game._draw = draw

    def _after_draw(self, card):
        game = self.game
        self.round_draws += 1
        self.table[card] += 1
        if len(game.shoe) != self.expected_len - 1:
            # the shoe was replaced before this draw: recount everything
            (self.rebuilds if self.round_draws == 1 else self.refills).append(game.round)
            self.discards = Counter()
            self.shoe = Counter(game.shoe)
            for c in build_shoe(1):
                if self.table[c] + self.shoe[c] > self.decks:
                    self.test.fail(f"round {game.round}: {c} over the shoe")
        else:
            self.shoe[card] -= 1
            if self.shoe[card] < 0 or self.table[card] + self.shoe[card] > self.decks:
                self.test.fail(f"round {game.round}: {card} over the shoe")
        self.expected_len = len(game.shoe)

    def play_round(self):
        self.round_draws = 0
        self.game.play_round()
        total = self.shoe + self.table + self.discards
        self.test.assertEqual(total, Counter({c: self.decks for c in build_shoe(1)}),
                              f"round {self.game.round}: the cards don't make {self.decks} decks")
        self.discards += self.table
        self.table = Counter()

    def run(self):
        self.game.start()
        self.shoe = Counter(self.game.shoe)
        self.expected_len = len(self.game.shoe)
        while not self.game.is_over:
            self.play_round()


class TestShoe(unittest.TestCase):
    """The shoe when it runs dry: refilled once mid-round from the cards not
    on the table, rebuilt whole before the next round, and when even that is
    used up, hands stand on what they hold."""

    def test_no_card_beyond_the_shoe_at_1000_seats(self):
        # 77 decks is the smallest legal shoe for 1,000 seats (4 cards a place)
        game = BlackjackGame(1000, 77, 200, strategies=["basic", "never-bust", "hit-below-17"],
                             seed=5, record_events=False)
        audit = ShoeAudit(self, game)
        audit.run()
        self.assertGreater(len(audit.refills), 40)  # about a third of the rounds refill
        self.assertEqual(len(set(audit.refills)), len(audit.refills))  # once a round at most
        # every round after a refill starts from a whole rebuild
        for r in audit.refills:
            if r < game.num_rounds:
                self.assertIn(r + 1, audit.rebuilds)

    def test_no_card_beyond_the_shoe_when_no_card_is_left(self):
        # found by searching seeds: in round 16 the table takes all 52 cards
        game = BlackjackGame(12, 1, 17, strategies=["basic"], seed=6233)
        audit = ShoeAudit(self, game)
        audit.run()
        self.assertIn(16, audit.refills)
        self.assertIn(17, audit.rebuilds)
        self.assertEqual(self._midround_refills(game), audit.refills)
        self.assertEqual(sorted({r for r, _, _ in no_card_stops(game)}), [16])

    @staticmethod
    def _midround_refills(game):
        out = []
        in_round = False
        for e in game.events:
            if isinstance(e, ev.RoundStarted):
                in_round = True
            elif isinstance(e, ev.RoundSettled):
                in_round = False
            elif isinstance(e, ev.ShoeShuffled) and in_round:
                out.append(e.round)
        return out

    def test_refill_is_build_shoe_less_the_table_then_one_shuffle(self):
        # Two decks, so the table's cards have a second copy left in the shoe.
        # Player 10+6 against a dealer ten hits (basic), and the four-card
        # shoe is empty by then.
        table = [C(10), C(10, "Hearts"), C(6), C(7, "Hearts")]
        game = BlackjackGame(1, 2, 2, strategies=["basic"], seed=3)
        game.start()
        game.shoe = list(reversed(table))
        game._reshuffle_at = 0
        rng = random.Random()
        rng.setstate(game.rng.getstate())
        game.play_round()

        expected = build_shoe(2)
        for card in table:  # the first copy still in the list, in deal order
            expected.remove(card)
        rng.shuffle(expected)
        round1 = [e for e in game.events if e.round == 1]
        shuffled = [i for i, e in enumerate(round1) if isinstance(e, ev.ShoeShuffled)]
        self.assertEqual(len(shuffled), 1)
        self.assertEqual(round1[shuffled[0]].cards, 104 - 4)
        after = [e.card for e in round1[shuffled[0]:] if isinstance(e, ev.CardDealt)]
        self.assertTrue(after)
        self.assertEqual(after, list(reversed(expected))[:len(after)])
        self.assertEqual(game.shoe, expected[:len(expected) - len(after)])

        # The round after a refill starts from a whole new shoe, whatever the
        # threshold says (it is 0 here).
        rng.setstate(game.rng.getstate())
        game.play_round()
        round2 = [e for e in game.events if e.round == 2]
        self.assertIsInstance(round2[0], ev.ShoeShuffled)
        self.assertEqual(round2[0].cards, 104)
        self.assertIsInstance(round2[1], ev.RoundStarted)
        whole = build_shoe(2)
        rng.shuffle(whole)
        dealt = [e.card for e in round2 if isinstance(e, ev.CardDealt)]
        self.assertEqual(dealt, list(reversed(whole))[:len(dealt)])

    def test_refill_takes_the_first_copy_of_each_table_card(self):
        game = BlackjackGame(1, 3, 1, seed=0)
        game._table = [C(5), C(5), C(14, "Hearts")]
        game.rng = random.Random(1)
        game._refill()
        expected = build_shoe(3)
        for card in [C(5), C(5), C(14, "Hearts")]:
            expected.remove(card)
        random.Random(1).shuffle(expected)
        self.assertEqual(game.shoe, expected)
        self.assertTrue(game._refilled)

    def test_a_round_refills_at_most_once(self):
        game = BlackjackGame(12, 1, 300, strategies=["basic", "hit-below-17"], seed=2)
        game.run()
        per_round = Counter(TestShoe._midround_refills(game))
        self.assertTrue(per_round)
        self.assertEqual(max(per_round.values()), 1)

    def test_hand_with_no_card_left_stands_unasked(self):
        game = BlackjackGame(12, 1, 16, strategies=["basic"], seed=6233)
        game.run()
        stops = no_card_stops(game)
        seats = [s for r, s, _ in stops if s != 0]
        self.assertTrue(seats, "a seat's hand should stop for no card")
        self.assertIn((16, 0, 0), stops)  # the dealer stops drawing too
        round16 = [e for e in game.events if e.round == 16]
        self.assertEqual(sum(isinstance(e, ev.CardDealt) for e in round16), 52)
        # settlement is unchanged: bankrolls still sum every payout
        for seat in game.seats.values():
            paid = sum(e.payout for e in game.events
                       if isinstance(e, ev.HandResult) and e.seat == seat.id)
            self.assertAlmostEqual(seat.bankroll, paid)
        self.assertEqual(game.summary(), self._quiet(12, 1, 16, ["basic"], 6233))

    def test_split_hand_with_no_card_left_stands_on_one_card(self):
        # One whole deck, rigged. Seats 1-11 hit below 17 and between them
        # take 42 cards. Seat 12 (basic) splits 8,8 against the dealer's 10
        # and resplits to four hands: hand 0 draws 9 (17), hand 1 draws 9
        # (17), hand 2 draws 2 then 7 (17), and that 7 is the deck's last
        # card. Hand 3 is owed its second card, there is none, and it
        # stands on its one 8. The dealer's 20 needs no card.
        T = "ten"
        seats = [
            [T, 6, T], [T, 6, T], [T, 6, T],          # 16, then 26
            [T, 2, 4, T], [T, 2, 4, T],               # 12, 16, then 26
            [T, 3, 3, T], [T, 3, 3, T],               # 13, 16, then 26
            [9, 7, 14],                               # 16, then 17
            [9, 5, 14, 14, 7],                        # 14, 15, 16, then 23
            [5, 6, 7],                                # 11, then 18
            [2, 4, 4, 5, 14, 5],                      # 6, 10, 15, 16, then 21
            [8, 8, 8, 8, 9, 9, 2, 7],                 # seat 12, in deal order
        ]
        dealer = [10, 13]
        deck = build_shoe(1)
        tens = iter([10, 10, 10, 11, 11, 11, 11, 12, 12, 12, 12, 13, 13, 13])

        def take(rank):
            rank = next(tens) if rank == T else rank
            card = next(c for c in deck if c.rank == rank)
            deck.remove(card)
            return card

        dealer_cards = [take(r) for r in dealer]
        hands = [[take(r) for r in ranks] for ranks in seats]
        self.assertEqual(deck, [])  # the rigged shoe is exactly one deck
        order = ([h[0] for h in hands] + dealer_cards[:1] + [h[1] for h in hands]
                 + dealer_cards[1:] + [c for h in hands for c in h[2:]])

        game = rigged(order, seats=12, strategies=["hit-below-17"] * 11 + ["basic"])
        game.play_round()
        events = game.events
        self.assertFalse([e for e in events if isinstance(e, ev.ShoeShuffled) and e.round == 1])
        self.assertEqual(sum(isinstance(e, ev.CardDealt) for e in events), 52)
        self.assertEqual(game.shoe, [])

        splits = [(e.hand, e.new_hand) for e in events
                  if isinstance(e, ev.HandSplit) and e.seat == 12]
        self.assertEqual(splits, [(0, 1), (0, 2), (0, 3)])
        dealt = Counter(e.hand for e in events if isinstance(e, ev.CardDealt) and e.seat == 12)
        self.assertEqual(dealt, {0: 5, 1: 1, 2: 2})  # hand 3 was dealt nothing
        acts = [(e.hand, e.action, e.total) for e in events
                if isinstance(e, ev.SeatAction) and e.seat == 12]
        self.assertEqual(acts, [(0, STAND, 17), (1, STAND, 17), (2, HIT, 17),
                                (2, STAND, 17), (3, STAND, 8)])
        self.assertIn((1, 12, 3), no_card_stops(game))

        revealed = [e for e in events if isinstance(e, ev.DealerRevealed)]
        self.assertEqual([e.total for e in revealed], [20])
        res = [(r.hand, r.outcome, r.payout, r.player_total, r.dealer_total)
               for r in results(game) if r.seat == 12]
        self.assertEqual(res, [(0, "lose", -1.0, 17, 20), (1, "lose", -1.0, 17, 20),
                               (2, "lose", -1.0, 17, 20), (3, "lose", -1.0, 8, 20)])
        self.assertEqual(game.seats[12].bankroll, -4.0)
        self.assertEqual(game.seats[12].splits, 3)

    @staticmethod
    def _quiet(*args):
        seats, decks, rounds, strategies, seed = args
        game = BlackjackGame(seats, decks, rounds, strategies=strategies, seed=seed,
                             record_events=False)
        game.run()
        return game.summary()


class TestWinner(unittest.TestCase):
    """One seat with the highest bankroll wins; two or more sharing it tie,
    and a tie names no winner."""

    def game_over(self, game):
        return [e for e in game.events if isinstance(e, ev.GameOver)]

    def test_seats_sharing_the_top_bankroll_tie(self):
        # both seats stand on 20 against the dealer's 19: both +1
        game = rigged([C(10), C(10, "Hearts"), C(10, "Clubs"),
                       C(13), C(13, "Hearts"), C(9, "Diamonds")], seats=2)
        game.play_round()
        self.assertTrue(game.is_over)
        self.assertEqual(game.seats[1].bankroll, game.seats[2].bankroll)
        self.assertIsNone(game.winner)
        summary = game.summary()
        self.assertTrue(summary["completed"])
        self.assertIsNone(summary["winner"])
        self.assertIsNone(summary["winner_name"])
        self.assertEqual(summary["standings"], [1, 2])
        [over] = self.game_over(game)
        self.assertIsNone(over.winner)
        self.assertIsNone(over.to_dict()["winner"])

    def test_one_top_seat_wins(self):
        # seat 2 stands on 20, seat 1 on 18, dealer 19: seat 2 alone on top
        game = rigged([C(10), C(10, "Hearts"), C(10, "Clubs"),
                       C(8), C(13, "Hearts"), C(9, "Diamonds")], seats=2)
        game.play_round()
        self.assertEqual(game.winner, 2)
        self.assertEqual(game.summary()["winner_name"], game.seats[2].name)
        self.assertEqual(self.game_over(game)[0].winner, 2)

    def test_one_seat_game_always_has_a_winner(self):
        for seed in range(30):
            game = BlackjackGame(1, 1, 3, seed=seed)
            game.run()
            self.assertEqual(game.winner, 1, seed)

    def test_seeded_games_tie_exactly_when_the_top_is_shared(self):
        ties = 0
        for seed in range(60):
            game = BlackjackGame(3, 1, 5, seed=seed, record_events=False)
            summary = game.run()
            top = max(s["bankroll"] for s in summary["seats"].values())
            leaders = [sid for sid, s in summary["seats"].items() if s["bankroll"] == top]
            if len(leaders) > 1:
                ties += 1
                self.assertIsNone(summary["winner"], seed)
            else:
                self.assertEqual(summary["winner"], leaders[0], seed)
        self.assertGreater(ties, 0)

    def test_command_line_names_a_tie(self):
        from simulate import blackjack_winner_line
        tie = BlackjackGame(4, 2, 20, strategies=["basic", "hit-below-17"], seed=34).run()
        self.assertEqual(blackjack_winner_line(tie), "Winner: tie (Seat 2, Seat 3, Seat 4)")
        win = BlackjackGame(4, 2, 20, strategies=["basic", "hit-below-17"], seed=1).run()
        self.assertEqual(blackjack_winner_line(win), f"Winner: {win['winner_name']}")
        self.assertIsNotNone(win["winner"])


class TestSessions(unittest.TestCase):
    def test_determinism(self):
        a = BlackjackGame(4, 6, 200, strategies=["basic", "hit-below-16"], seed=42)
        b = BlackjackGame(4, 6, 200, strategies=["basic", "hit-below-16"], seed=42)
        a.run()
        b.run()
        self.assertEqual(a.summary(), b.summary())
        self.assertEqual([e.to_dict() for e in a.events], [e.to_dict() for e in b.events])

    def test_record_events_off_same_game(self):
        a = BlackjackGame(3, 6, 100, seed=9)
        b = BlackjackGame(3, 6, 100, seed=9, record_events=False)
        a.run()
        b.run()
        self.assertEqual(b.events, [])
        self.assertEqual(a.summary(), b.summary())

    def test_round_robin_strategy_assignment(self):
        game = BlackjackGame(4, 6, 10, strategies=["basic", "hit-below-17"], seed=1)
        game.run()
        per = game.per_strategy()
        self.assertEqual(game.seats[1].strategy_name, "basic")
        self.assertEqual(game.seats[2].strategy_name, "hit-below-17")
        self.assertEqual(game.seats[3].strategy_name, "basic")
        self.assertEqual(per["basic"]["hands"], 20)
        self.assertEqual(per["hit-below-17"]["hands"], 20)

    def test_house_edge_sanity(self):
        # 5,000 basic-strategy hands: EV should be small and negative-ish,
        # never wildly positive or a double-digit loss.
        game = BlackjackGame(10, 6, 500, strategies=["basic"], seed=1)
        game.run()
        ev_per_hand = game.per_strategy()["basic"]["ev"]
        self.assertGreater(ev_per_hand, -0.08)
        self.assertLess(ev_per_hand, 0.04)

    def test_validation(self):
        with self.assertRaises(ValueError):
            BlackjackGame(0, 6, 10)
        with self.assertRaises(ValueError):
            BlackjackGame(2, 6, 10, strategies=["card-counting"])
        with self.assertRaises(ValueError):
            BlackjackGame(30, 1, 10)  # not enough shoe


if __name__ == "__main__":
    unittest.main()
