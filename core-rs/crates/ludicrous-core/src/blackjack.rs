//! Blackjack, ported rule-for-rule from `engine/blackjack.py`.
//!
//! The Python engine is the reference. Every rule, every strategy line and
//! every random draw here follows it in the same order, so with the
//! test-only CPython RNG plugged in the two engines play the same session
//! card for card and write the same event JSON byte for byte (see
//! `tests/blackjack_parity.rs`). With the shipping xoshiro256** source the
//! seed namespace is v2, like War's.
//!
//! The rules, as Python has them:
//!
//! * Dealer stands on all 17s, blackjack pays 3:2, the dealer peeks when
//!   showing an ace or a ten-value card. No insurance, no surrender.
//! * Double on any first two cards, including after a split.
//! * Pairs of equal-value cards split up to 4 hands per seat, each with a
//!   fresh 1-unit bet. Split aces get exactly one card each and can't be
//!   resplit; a split 21 is not a blackjack.
//! * Flat 1-unit bet per seat per round. Bankrolls are unlimited: a seat
//!   can go as far below zero as the session takes it.
//! * The shoe reshuffles between rounds once it drops below a threshold,
//!   and mid-round (a fresh full shoe) in the rare case it runs dry.
//!
//! The only random draws are `shuffle(shoe)` on each reshuffle, including
//! the opening one in `start()`.
//!
//! Money is kept in half units (`i64`), so 3:2 stays an integer; Python's
//! floats are exact multiples of 0.5 at every size a session reaches, so
//! the two agree exactly.

use crate::cards::{build_shoe, rank};
use crate::events::{Event, EventSink, NullSink};
use crate::rng::{shuffle_slice, GameRng, Xoshiro256ss};

/// Seat id of the dealer in `CardDealt` events.
pub const DEALER: u32 = 0;
/// A seat may split to at most this many hands.
pub const MAX_SPLIT_HANDS: usize = 4;

/// Blackjack value of a card; aces count 11 here (softened in `hand_value`).
#[inline(always)]
pub fn card_value(card: u8) -> u32 {
    let r = rank(card) as u32;
    if (11..=13).contains(&r) {
        10
    } else if r == 14 {
        11
    } else {
        r
    }
}

/// `(best total, is_soft)`. Soft means an ace is currently counted as 11.
#[inline]
pub fn hand_value(cards: &[u8]) -> (u32, bool) {
    let mut total = 0u32;
    let mut aces = 0u32;
    for &c in cards {
        let v = card_value(c);
        if v == 11 {
            aces += 1;
        }
        total += v;
    }
    while total > 21 && aces > 0 {
        total -= 10;
        aces -= 1;
    }
    (total, aces > 0)
}

#[inline]
pub fn is_blackjack(cards: &[u8]) -> bool {
    cards.len() == 2 && hand_value(cards).0 == 21
}

// ------------------------------------------------------------ strategies

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Hit,
    Stand,
    Double,
    Split,
}

impl Action {
    pub fn name(self) -> &'static str {
        match self {
            Action::Hit => "hit",
            Action::Stand => "stand",
            Action::Double => "double",
            Action::Split => "split",
        }
    }
}

/// The strategies Python registers in `STRATEGIES`, in the same order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Strategy {
    /// `BasicStrategy`: S17 basic strategy with the DAS pair chart.
    Basic,
    /// `NeverBust`: hit hard 11 or less and soft 17 or less.
    NeverBust,
    /// `HitBelow(n)`: hit until the total reaches n. Ignores the dealer.
    HitBelow(u32),
}

/// `(name, display label)`, in `STRATEGIES` order.
pub const STRATEGY_NAMES: [(&str, &str); 5] = [
    ("basic", "Basic strategy"),
    ("never-bust", "Never bust"),
    ("hit-below-15", "Hit below 15"),
    ("hit-below-16", "Hit below 16"),
    ("hit-below-17", "Hit below 17"),
];

impl Strategy {
    pub fn from_name(name: &str) -> Option<Strategy> {
        match name {
            "basic" => Some(Strategy::Basic),
            "never-bust" => Some(Strategy::NeverBust),
            "hit-below-15" => Some(Strategy::HitBelow(15)),
            "hit-below-16" => Some(Strategy::HitBelow(16)),
            "hit-below-17" => Some(Strategy::HitBelow(17)),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Strategy::Basic => "basic",
            Strategy::NeverBust => "never-bust",
            Strategy::HitBelow(15) => "hit-below-15",
            Strategy::HitBelow(16) => "hit-below-16",
            Strategy::HitBelow(17) => "hit-below-17",
            // Only the three registered thresholds can be built from a name.
            Strategy::HitBelow(_) => "hit-below",
        }
    }

    /// `decide(hand, dealer_up_value, can_double, can_split)`.
    #[inline]
    pub fn decide(self, hand: &[u8], dealer_up: u32, can_double: bool, can_split: bool) -> Action {
        match self {
            Strategy::HitBelow(threshold) => {
                if hand_value(hand).0 < threshold {
                    Action::Hit
                } else {
                    Action::Stand
                }
            }
            Strategy::NeverBust => {
                let (total, soft) = hand_value(hand);
                if total <= 11 || (soft && total <= 17) {
                    Action::Hit
                } else {
                    Action::Stand
                }
            }
            Strategy::Basic => basic(hand, dealer_up, can_double, can_split),
        }
    }
}

/// S17 DAS pair chart, keyed by the value of one card of the pair.
fn split_pair(pair_value: u32, dealer_up: u32) -> bool {
    match pair_value {
        11 => true,
        9 => matches!(dealer_up, 2 | 3 | 4 | 5 | 6 | 8 | 9),
        8 => true,
        7 => dealer_up <= 7,
        6 => dealer_up <= 6,
        4 => matches!(dealer_up, 5 | 6),
        2 | 3 => dealer_up <= 7,
        _ => false, // 10s (keep the 20) and 5s (play as a 10)
    }
}

fn basic(hand: &[u8], dealer_up: u32, can_double: bool, can_split: bool) -> Action {
    use Action::*;
    if can_split && split_pair(card_value(hand[0]), dealer_up) {
        return Split;
    }
    let (total, soft) = hand_value(hand);
    if soft {
        if total >= 19 {
            return Stand;
        }
        if total == 18 {
            if (3..=6).contains(&dealer_up) {
                return if can_double { Double } else { Stand };
            }
            return if matches!(dealer_up, 2 | 7 | 8) {
                Stand
            } else {
                Hit
            };
        }
        if can_double {
            if (total == 13 || total == 14) && (dealer_up == 5 || dealer_up == 6) {
                return Double;
            }
            if (total == 15 || total == 16) && (4..=6).contains(&dealer_up) {
                return Double;
            }
            if total == 17 && (3..=6).contains(&dealer_up) {
                return Double;
            }
        }
        return Hit;
    }
    if total >= 17 {
        return Stand;
    }
    if total >= 13 {
        return if dealer_up <= 6 { Stand } else { Hit };
    }
    if total == 12 {
        return if (4..=6).contains(&dealer_up) {
            Stand
        } else {
            Hit
        };
    }
    if can_double {
        if total == 11 && dealer_up <= 10 {
            return Double;
        }
        if total == 10 && dealer_up <= 9 {
            return Double;
        }
        if total == 9 && (3..=6).contains(&dealer_up) {
            return Double;
        }
    }
    Hit
}

// ---------------------------------------------------------------- config

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub num_seats: u32,
    pub num_decks: u32,
    pub num_rounds: u32,
    /// Assigned to seats round-robin. Empty means `["basic"]`, as in Python.
    pub strategies: Vec<Strategy>,
}

impl Config {
    pub fn new(num_seats: u32, num_decks: u32, num_rounds: u32, strategies: Vec<Strategy>) -> Self {
        Config {
            num_seats,
            num_decks,
            num_rounds,
            strategies,
        }
    }

    /// Parse a comma-free list of registered names (`"basic"`, ...).
    pub fn strategies_from_names<'a, I: IntoIterator<Item = &'a str>>(
        names: I,
    ) -> Result<Vec<Strategy>, String> {
        let mut out = Vec::new();
        for n in names {
            match Strategy::from_name(n) {
                Some(s) => out.push(s),
                None => {
                    let avail: Vec<&str> = STRATEGY_NAMES.iter().map(|(n, _)| *n).collect();
                    return Err(format!(
                        "unknown strategy '{}' (available: {})",
                        n,
                        avail.join(", ")
                    ));
                }
            }
        }
        Ok(out)
    }

    /// The same checks, in the same order, as `BlackjackGame.__init__`.
    /// The product caps (seats, decks, rounds) live with the callers.
    pub fn validate(&self) -> Result<(), String> {
        if self.num_seats < 1 {
            return Err("Blackjack needs at least 1 seat".into());
        }
        if self.num_decks < 1 {
            return Err("Blackjack needs at least 1 deck".into());
        }
        if self.num_rounds < 1 {
            return Err("Blackjack needs at least 1 round".into());
        }
        if (self.num_decks as u64) * 52 < (self.num_seats as u64 + 1) * 4 {
            return Err(format!(
                "{} deck(s) is not enough shoe for {} seats",
                self.num_decks, self.num_seats
            ));
        }
        // randbelow in the CPython oracle and the u16 card counts elsewhere
        // both want the shoe to stay well inside 32 bits.
        if self.num_decks > 65535 {
            return Err("at most 65535 decks".into());
        }
        Ok(())
    }

    /// Python's `max(12, min(15 * (num_seats + 1), num_decks * 52 // 3))`.
    pub fn reshuffle_at(&self) -> usize {
        let a = 15 * (self.num_seats as usize + 1);
        let b = self.num_decks as usize * 52 / 3;
        12.max(a.min(b))
    }
}

// ----------------------------------------------------------------- state

/// Per-seat tallies, the fields of Python's `SeatState`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SeatStats {
    /// Cumulative units won or lost, in half units.
    pub bankroll_half: i64,
    /// Original hands: one per round. The EV denominator.
    pub hands: u32,
    /// Win/loss/push/bust count every resolved hand, splits included.
    pub wins: u32,
    pub losses: u32,
    pub pushes: u32,
    pub blackjacks: u32,
    pub busts: u32,
    pub splits: u32,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Hand {
    pub(crate) cards: Vec<u8>,
    /// 1 or 2 (doubled).
    pub(crate) bet: i64,
    pub(crate) from_split_aces: bool,
}

/// Per-strategy totals, Python's `per_strategy()`.
#[derive(Clone, Debug, PartialEq)]
pub struct StrategyTotals {
    pub name: &'static str,
    pub hands: u64,
    pub net_half: i64,
    pub seats: u32,
}

impl StrategyTotals {
    /// `net / hands`, the same float division Python does.
    pub fn ev(&self) -> f64 {
        if self.hands == 0 {
            0.0
        } else {
            (self.net_half as f64 / 2.0) / self.hands as f64
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Summary {
    pub num_seats: u32,
    pub num_decks: u32,
    pub num_rounds: u32,
    pub seed: u64,
    pub completed: bool,
    pub rounds: u32,
    pub winner: Option<u32>,
    pub standings: Vec<u32>,
    /// Seat i + 1's strategy name.
    pub strategies: Vec<&'static str>,
    pub seats: Vec<SeatStats>,
    /// In order of first appearance at the table, like Python's dict.
    pub per_strategy: Vec<StrategyTotals>,
    /// Reshuffles after the opening one, the mid-round ones included.
    pub reshuffles: u32,
    /// Of those, how many happened mid-round because the shoe ran dry.
    pub midround_reshuffles: u32,
}

pub struct BlackjackGame<R: GameRng = Xoshiro256ss, S: EventSink = NullSink> {
    pub(crate) cfg: Config,
    pub(crate) seed: u64,
    pub(crate) rng: R,
    pub sink: S,

    /// Seat i + 1's strategy.
    pub(crate) seat_strategy: Vec<Strategy>,
    pub(crate) seat_names: Vec<&'static str>,
    pub(crate) stats: Vec<SeatStats>,
    /// Drawn from the end, like Python's `list.pop()`.
    pub(crate) shoe: Vec<u8>,
    pub(crate) reshuffle_at: usize,

    pub(crate) round: u32,
    pub(crate) is_over: bool,
    pub(crate) started: bool,
    pub(crate) winner: Option<u32>,
    pub(crate) reshuffles: u32,
    pub(crate) midround_reshuffles: u32,
    in_round: bool,

    // Scratch, reused every round so the hot loop doesn't allocate.
    hands: Vec<Vec<Hand>>,
    dealer: Vec<u8>,
    naturals: Vec<bool>,
    ev_ids: Vec<u32>,
    ev_bankrolls: Vec<i64>,
}

impl<R: GameRng, S: EventSink + Clone> Clone for BlackjackGame<R, S> {
    /// Between rounds only: scratch carries nothing from one round to the
    /// next, so a clone starts with empty scratch.
    fn clone(&self) -> Self {
        self.clone_with_sink(self.sink.clone())
    }
}

impl<R: GameRng> BlackjackGame<R, NullSink> {
    pub fn new(cfg: Config, rng: R, seed: u64) -> Self {
        Self::with_sink(cfg, rng, seed, NullSink)
    }
}

impl<R: GameRng, S: EventSink> BlackjackGame<R, S> {
    pub fn with_sink(mut cfg: Config, rng: R, seed: u64, sink: S) -> Self {
        if cfg.strategies.is_empty() {
            cfg.strategies.push(Strategy::Basic);
        }
        cfg.validate().expect("invalid Blackjack config");
        let n = cfg.num_seats as usize;
        let seat_strategy: Vec<Strategy> = (0..n)
            .map(|i| cfg.strategies[i % cfg.strategies.len()])
            .collect();
        let seat_names = seat_strategy.iter().map(|s| s.name()).collect();
        let reshuffle_at = cfg.reshuffle_at();
        BlackjackGame {
            seed,
            rng,
            sink,
            seat_strategy,
            seat_names,
            stats: vec![SeatStats::default(); n],
            shoe: Vec::with_capacity(cfg.num_decks as usize * 52),
            reshuffle_at,
            round: 0,
            is_over: false,
            started: false,
            winner: None,
            reshuffles: 0,
            midround_reshuffles: 0,
            in_round: false,
            hands: Vec::new(),
            dealer: Vec::with_capacity(12),
            naturals: vec![false; n],
            ev_ids: Vec::new(),
            ev_bankrolls: Vec::new(),
            cfg,
        }
    }

    pub fn round(&self) -> u32 {
        self.round
    }
    pub fn is_over(&self) -> bool {
        self.is_over
    }
    pub fn config(&self) -> &Config {
        &self.cfg
    }
    pub fn seed(&self) -> u64 {
        self.seed
    }
    /// Seat i + 1's tallies.
    pub fn seat_stats(&self) -> &[SeatStats] {
        &self.stats
    }
    /// Seat i + 1's strategy name.
    pub fn seat_strategies(&self) -> &[&'static str] {
        &self.seat_names
    }
    /// Cards left in the shoe.
    pub fn shoe_len(&self) -> usize {
        self.shoe.len()
    }

    // ------------------------------------------------------------ helpers

    fn reshuffle(&mut self) {
        self.shoe.clear();
        self.shoe.extend_from_slice(&build_shoe(self.cfg.num_decks));
        shuffle_slice(&mut self.rng, &mut self.shoe);
        if self.started && self.round > 0 {
            self.reshuffles += 1;
            if self.in_round {
                self.midround_reshuffles += 1;
            }
        }
        if S::ENABLED {
            self.sink.emit(Event::ShoeShuffled {
                round: self.round,
                cards: self.shoe.len() as u32,
            });
        }
    }

    #[inline]
    fn draw(&mut self) -> u8 {
        if self.shoe.is_empty() {
            // Rare mid-round exhaustion: rebuild a fresh shoe.
            self.reshuffle();
        }
        self.shoe.pop().expect("a fresh shoe is never empty")
    }

    /// Deal one card to seat `seat` (0 = dealer), hand `hand`.
    #[inline]
    fn deal(&mut self, seat: u32, hand: usize, face_up: bool) -> u8 {
        let card = self.draw();
        if seat == DEALER {
            self.dealer.push(card);
        } else {
            self.hands[seat as usize - 1][hand].cards.push(card);
        }
        if S::ENABLED {
            self.sink.emit(Event::CardDealt {
                round: self.round,
                seat,
                card,
                face_up,
                hand: hand as u32,
            });
        }
        card
    }

    // --------------------------------------------------------------- play

    pub fn start(&mut self) {
        assert!(!self.started, "game already started");
        self.started = true;
        if S::ENABLED {
            self.sink.emit(Event::GameStarted {
                round: 0,
                num_players: self.cfg.num_seats,
                num_decks: self.cfg.num_decks,
                seed: self.seed,
            });
            let names = core::mem::take(&mut self.seat_names);
            self.sink.emit(Event::StrategiesAssigned {
                round: 0,
                strategies: &names,
            });
            self.seat_names = names;
        }
        self.reshuffle();
    }

    pub fn play_round(&mut self) {
        if !self.started {
            self.start();
        }
        assert!(!self.is_over, "game is already over");
        self.round += 1;
        let rnd = self.round;
        if self.shoe.len() < self.reshuffle_at {
            self.reshuffle();
        }
        self.in_round = true;
        let n = self.cfg.num_seats as usize;

        if S::ENABLED {
            if self.ev_ids.len() != n {
                self.ev_ids = (1..=n as u32).collect();
            }
            let ids = core::mem::take(&mut self.ev_ids);
            self.sink.emit(Event::RoundStarted {
                round: rnd,
                players: &ids,
            });
            self.ev_ids = ids;
        }

        // Fresh hands: one empty hand per seat, scratch reused.
        if self.hands.len() != n {
            self.hands = (0..n)
                .map(|_| Vec::with_capacity(MAX_SPLIT_HANDS))
                .collect();
        }
        for seat_hands in self.hands.iter_mut() {
            seat_hands.truncate(1);
            if seat_hands.is_empty() {
                seat_hands.push(Hand::default());
            }
            let h = &mut seat_hands[0];
            h.cards.clear();
            h.bet = 1;
            h.from_split_aces = false;
        }
        self.dealer.clear();
        if self.naturals.len() != n {
            self.naturals = vec![false; n];
        }

        // Initial deal: one card around, dealer up, second card around, hole.
        for sid in 1..=n as u32 {
            self.deal(sid, 0, true);
        }
        self.deal(DEALER, 0, true);
        for sid in 1..=n as u32 {
            self.deal(sid, 0, true);
        }
        self.deal(DEALER, 0, false);

        let dealer_up = card_value(self.dealer[0]);
        let dealer_bj = (dealer_up == 10 || dealer_up == 11) && is_blackjack(&self.dealer);

        for i in 0..n {
            self.naturals[i] = is_blackjack(&self.hands[i][0].cards);
        }

        // Player turns, skipped entirely if the dealer has blackjack.
        if !dealer_bj {
            for si in 0..n {
                if self.naturals[si] {
                    continue;
                }
                self.play_seat(si, dealer_up);
            }
        }

        // The dealer plays only if some non-natural hand is still standing.
        let mut live = false;
        'outer: for si in 0..n {
            if self.naturals[si] {
                continue;
            }
            for h in &self.hands[si] {
                if hand_value(&h.cards).0 <= 21 {
                    live = true;
                    break 'outer;
                }
            }
        }
        if S::ENABLED && (dealer_bj || live) {
            self.sink.emit(Event::DealerRevealed {
                round: rnd,
                card: self.dealer[1],
                total: hand_value(&self.dealer).0,
            });
        }
        if live && !dealer_bj {
            while hand_value(&self.dealer).0 < 17 {
                self.deal(DEALER, 0, true);
            }
        }
        let dealer_total = hand_value(&self.dealer).0;

        // Settle every hand at every seat.
        for si in 0..n {
            let natural = self.naturals[si];
            let st = &mut self.stats[si];
            st.hands += 1;
            for (hi, hand) in self.hands[si].iter().enumerate() {
                let player_total = hand_value(&hand.cards).0;
                let bet2 = hand.bet * 2;
                let (outcome, payout_half): (&'static str, i64) = if dealer_bj {
                    if natural {
                        ("push", 0)
                    } else {
                        ("lose", -bet2)
                    }
                } else if natural {
                    ("blackjack", 3)
                } else if player_total > 21 {
                    ("bust", -bet2)
                } else if dealer_total > 21 || player_total > dealer_total {
                    ("win", bet2)
                } else if player_total < dealer_total {
                    ("lose", -bet2)
                } else {
                    ("push", 0)
                };
                st.bankroll_half += payout_half;
                match outcome {
                    "win" => st.wins += 1,
                    "lose" => st.losses += 1,
                    "bust" => {
                        st.losses += 1;
                        st.busts += 1;
                    }
                    "push" => st.pushes += 1,
                    _ => {
                        st.wins += 1;
                        st.blackjacks += 1;
                    }
                }
                if S::ENABLED {
                    self.sink.emit(Event::HandResult {
                        round: rnd,
                        seat: si as u32 + 1,
                        outcome,
                        payout_half,
                        player_total,
                        dealer_total,
                        hand: hi as u32,
                    });
                }
            }
        }
        self.in_round = false;

        if S::ENABLED {
            self.ev_bankrolls.clear();
            self.ev_bankrolls
                .extend(self.stats.iter().map(|s| s.bankroll_half));
            let b = core::mem::take(&mut self.ev_bankrolls);
            self.sink.emit(Event::RoundSettled {
                round: rnd,
                bankrolls_half: &b,
            });
            self.ev_bankrolls = b;
        }

        if self.round >= self.cfg.num_rounds {
            self.is_over = true;
            // max by (bankroll, -id): the highest bankroll, ties to the lower id.
            let mut best = 0usize;
            for i in 1..n {
                if self.stats[i].bankroll_half > self.stats[best].bankroll_half {
                    best = i;
                }
            }
            self.winner = Some(best as u32 + 1);
            if S::ENABLED {
                self.sink.emit(Event::GameOver {
                    round: rnd,
                    winner: self.winner,
                    total_rounds: rnd,
                });
            }
        }
    }

    /// One seat's turn: every hand in index order, including hands its own
    /// splits append while it plays.
    fn play_seat(&mut self, si: usize, dealer_up: u32) {
        let sid = si as u32 + 1;
        let strategy = self.seat_strategy[si];
        let rnd = self.round;
        let mut i = 0usize;
        while i < self.hands[si].len() {
            if self.hands[si][i].cards.len() == 1 {
                // A split hand is owed its second card.
                self.deal(sid, i, true);
            }
            loop {
                let (total, _) = hand_value(&self.hands[si][i].cards);
                if total >= 21 {
                    break;
                }
                let hand = &self.hands[si][i];
                if hand.from_split_aces && hand.cards.len() == 2 {
                    break; // split aces receive exactly one card
                }
                let two = hand.cards.len() == 2;
                let can_split = two
                    && self.hands[si].len() < MAX_SPLIT_HANDS
                    && !hand.from_split_aces
                    && card_value(hand.cards[0]) == card_value(hand.cards[1]);
                let mut action = strategy.decide(&hand.cards, dealer_up, two, can_split);
                if action == Action::Split && !can_split {
                    // A strategy that ignored can_split: re-ask without the
                    // option, and stand if it insists.
                    action = strategy.decide(&hand.cards, dealer_up, two, false);
                    if action == Action::Split {
                        action = Action::Stand;
                    }
                }
                if action == Action::Double && !two {
                    action = Action::Hit; // illegal double downgraded
                }
                match action {
                    Action::Split => {
                        let moved = self.hands[si][i].cards.pop().unwrap();
                        let aces = card_value(moved) == 11;
                        self.hands[si][i].from_split_aces = aces;
                        let seat_hands = &mut self.hands[si];
                        let mut nh = Hand::default();
                        nh.cards.push(moved);
                        nh.bet = 1;
                        nh.from_split_aces = aces;
                        seat_hands.push(nh);
                        let new_hand = seat_hands.len() as u32 - 1;
                        self.stats[si].splits += 1;
                        if S::ENABLED {
                            self.sink.emit(Event::HandSplit {
                                round: rnd,
                                seat: sid,
                                hand: i as u32,
                                new_hand,
                            });
                        }
                        self.deal(sid, i, true);
                        continue; // keep playing this hand with its new card
                    }
                    Action::Hit => {
                        self.deal(sid, i, true);
                        if S::ENABLED {
                            let total = hand_value(&self.hands[si][i].cards).0;
                            self.sink.emit(Event::SeatAction {
                                round: rnd,
                                seat: sid,
                                action: "hit",
                                total,
                                hand: i as u32,
                            });
                        }
                    }
                    Action::Double => {
                        self.hands[si][i].bet *= 2;
                        self.deal(sid, i, true);
                        if S::ENABLED {
                            let total = hand_value(&self.hands[si][i].cards).0;
                            self.sink.emit(Event::SeatAction {
                                round: rnd,
                                seat: sid,
                                action: "double",
                                total,
                                hand: i as u32,
                            });
                        }
                        break;
                    }
                    Action::Stand => {
                        if S::ENABLED {
                            self.sink.emit(Event::SeatAction {
                                round: rnd,
                                seat: sid,
                                action: "stand",
                                total,
                                hand: i as u32,
                            });
                        }
                        break;
                    }
                }
            }
            i += 1;
        }
    }

    /// Play the rest of the session. Returns the rounds played here.
    pub fn run(&mut self) -> u32 {
        if !self.started {
            self.start();
        }
        let before = self.round;
        while !self.is_over {
            self.play_round();
        }
        self.round - before
    }

    /// Play at most `k` more rounds. Returns how many were played.
    pub fn advance(&mut self, k: u32) -> u32 {
        if !self.started {
            self.start();
        }
        let before = self.round;
        while !self.is_over && self.round - before < k {
            self.play_round();
        }
        self.round - before
    }

    /// The same game between rounds, reporting to a different sink. This is
    /// the browser's checkpoint: the quiet game is cloned as it runs, and a
    /// round is rendered by cloning it onto a sink that captures one round.
    pub fn clone_with_sink<S2: EventSink>(&self, sink: S2) -> BlackjackGame<R, S2> {
        debug_assert!(!self.in_round);
        BlackjackGame {
            cfg: self.cfg.clone(),
            seed: self.seed,
            rng: self.rng.clone(),
            sink,
            seat_strategy: self.seat_strategy.clone(),
            seat_names: self.seat_names.clone(),
            stats: self.stats.clone(),
            shoe: self.shoe.clone(),
            reshuffle_at: self.reshuffle_at,
            round: self.round,
            is_over: self.is_over,
            started: self.started,
            winner: self.winner,
            reshuffles: self.reshuffles,
            midround_reshuffles: self.midround_reshuffles,
            in_round: false,
            hands: Vec::new(),
            dealer: Vec::new(),
            naturals: Vec::new(),
            ev_ids: Vec::new(),
            ev_bankrolls: Vec::new(),
        }
    }

    /// Bytes a `clone_with_sink` copy holds, roughly: the shoe and the seats.
    pub fn snapshot_bytes(&self) -> usize {
        self.shoe.capacity()
            + self.stats.len() * core::mem::size_of::<SeatStats>()
            + self.seat_strategy.len() * (core::mem::size_of::<Strategy>() + 16)
            + 256
    }

    // ---------------------------------------------------------- inspection

    /// Seat ids by bankroll, highest first, ties to the lower id.
    pub fn standings(&self) -> Vec<u32> {
        let mut ids: Vec<usize> = (0..self.stats.len()).collect();
        ids.sort_by(|&a, &b| {
            self.stats[b]
                .bankroll_half
                .cmp(&self.stats[a].bankroll_half)
                .then(a.cmp(&b))
        });
        ids.into_iter().map(|i| i as u32 + 1).collect()
    }

    /// Python's `per_strategy()`: one entry per strategy name, in the order
    /// the names first appear at the table.
    pub fn per_strategy(&self) -> Vec<StrategyTotals> {
        let mut out: Vec<StrategyTotals> = Vec::new();
        for (i, st) in self.stats.iter().enumerate() {
            let name = self.seat_names[i];
            let entry = match out.iter_mut().position(|e| e.name == name) {
                Some(k) => &mut out[k],
                None => {
                    out.push(StrategyTotals {
                        name,
                        hands: 0,
                        net_half: 0,
                        seats: 0,
                    });
                    out.last_mut().unwrap()
                }
            };
            entry.hands += st.hands as u64;
            entry.net_half += st.bankroll_half;
            entry.seats += 1;
        }
        out
    }

    pub fn summary(&self) -> Summary {
        Summary {
            num_seats: self.cfg.num_seats,
            num_decks: self.cfg.num_decks,
            num_rounds: self.cfg.num_rounds,
            seed: self.seed,
            completed: self.is_over,
            rounds: self.round,
            winner: self.winner,
            standings: self.standings(),
            strategies: self.seat_names.clone(),
            seats: self.stats.clone(),
            per_strategy: self.per_strategy(),
            reshuffles: self.reshuffles,
            midround_reshuffles: self.midround_reshuffles,
        }
    }
}

/// One-shot: play a whole session with the v2 RNG and no events.
pub fn simulate(cfg: Config, seed: u64) -> Summary {
    let mut g = BlackjackGame::new(cfg, Xoshiro256ss::from_seed(seed), seed);
    g.run();
    g.summary()
}
