//! Blackjack parity with `engine/blackjack.py`.
//!
//! Fixtures come from `oracle/gen_oracle_blackjack.py`: one row per session
//! over a grid of seats (1 to 1,000), decks, rounds, strategy lists and
//! seeds, each played twice by the Python engine:
//!
//! * `rng: "cpython"` with `random.Random(seed)`, replayed here with the
//!   test-only MT19937 port;
//! * `rng: "v2"` with the Python engine's RNG swapped for the independent
//!   Python xoshiro256** reference, replayed here with the shipping
//!   `Xoshiro256ss` -- the same seed, the same session, in both languages.
//!
//! Every row is compared field for field (bankrolls, every tally, standings,
//! winner, per-strategy totals, the shuffles counted apart, the hands that
//! stopped for no card, cards left in the shoe, a CRC-32 of every round's
//! bankrolls) and on the CRC-32, length and count of its whole NDJSON event
//! log, so every event of every session is checked byte for byte. The suite
//! fails unless the fixture holds a mid-round refill, a whole rebuild after
//! a refill, and a hand stopped for no card.
//!
//! Regenerate the fixture if the Python rules ever change:
//!
//! ```text
//! python3 core-rs/oracle/gen_oracle_blackjack.py
//! ```

#![cfg(feature = "cpython-rng")]

use std::collections::BTreeMap;

use ludicrous_core::blackjack::{card_value, hand_value, BlackjackGame, Config, Strategy};
use ludicrous_core::events::{Event, EventSink, JsonSink};
use ludicrous_core::mt19937::CPythonRng;
use ludicrous_core::rng::GameRng;
use ludicrous_core::Xoshiro256ss;

// ------------------------------------------------------------- tiny json

#[derive(Debug, Clone)]
enum J {
    Null,
    Bool(bool),
    Num(String),
    Str(String),
    Arr(Vec<J>),
    Obj(Vec<(String, J)>),
}

impl J {
    fn get(&self, k: &str) -> &J {
        match self {
            J::Obj(kv) => {
                &kv.iter()
                    .find(|(key, _)| key == k)
                    .unwrap_or_else(|| panic!("missing key {}", k))
                    .1
            }
            _ => panic!("not an object"),
        }
    }
    fn i(&self) -> i64 {
        match self {
            J::Num(s) => s.parse().unwrap(),
            other => panic!("not an int: {:?}", other),
        }
    }
    fn u(&self) -> u64 {
        match self {
            J::Num(s) => s.parse().unwrap(),
            other => panic!("not an int: {:?}", other),
        }
    }
    fn f(&self) -> f64 {
        match self {
            J::Num(s) => s.parse().unwrap(),
            other => panic!("not a number: {:?}", other),
        }
    }
    fn s(&self) -> &str {
        match self {
            J::Str(s) => s,
            other => panic!("not a string: {:?}", other),
        }
    }
    fn b(&self) -> bool {
        match self {
            J::Bool(b) => *b,
            other => panic!("not a bool: {:?}", other),
        }
    }
    fn arr(&self) -> &[J] {
        match self {
            J::Arr(a) => a,
            other => panic!("not an array: {:?}", other),
        }
    }
    /// An int, or None for null.
    fn opt_i(&self) -> Option<i64> {
        match self {
            J::Null => None,
            other => Some(other.i()),
        }
    }
    fn ints(&self) -> Vec<i64> {
        self.arr().iter().map(|x| x.i()).collect()
    }
}

struct P<'a> {
    b: &'a [u8],
    at: usize,
}

impl<'a> P<'a> {
    fn ws(&mut self) {
        while self.at < self.b.len() && (self.b[self.at] as char).is_whitespace() {
            self.at += 1;
        }
    }
    fn value(&mut self) -> J {
        self.ws();
        match self.b[self.at] {
            b'{' => {
                self.at += 1;
                let mut kv = Vec::new();
                loop {
                    self.ws();
                    if self.b[self.at] == b'}' {
                        self.at += 1;
                        return J::Obj(kv);
                    }
                    let k = match self.value() {
                        J::Str(s) => s,
                        _ => panic!("key"),
                    };
                    self.ws();
                    assert_eq!(self.b[self.at], b':');
                    self.at += 1;
                    let v = self.value();
                    kv.push((k, v));
                    self.ws();
                    if self.b[self.at] == b',' {
                        self.at += 1;
                    }
                }
            }
            b'[' => {
                self.at += 1;
                let mut xs = Vec::new();
                loop {
                    self.ws();
                    if self.b[self.at] == b']' {
                        self.at += 1;
                        return J::Arr(xs);
                    }
                    xs.push(self.value());
                    self.ws();
                    if self.b[self.at] == b',' {
                        self.at += 1;
                    }
                }
            }
            b'"' => {
                self.at += 1;
                let s = self.at;
                while self.b[self.at] != b'"' {
                    self.at += 1;
                }
                let out = String::from_utf8(self.b[s..self.at].to_vec()).unwrap();
                self.at += 1;
                J::Str(out)
            }
            b't' => {
                self.at += 4;
                J::Bool(true)
            }
            b'f' => {
                self.at += 5;
                J::Bool(false)
            }
            b'n' => {
                self.at += 4;
                J::Null
            }
            _ => {
                let s = self.at;
                while self.at < self.b.len() && b"-+.eE0123456789".contains(&self.b[self.at]) {
                    self.at += 1;
                }
                J::Num(String::from_utf8(self.b[s..self.at].to_vec()).unwrap())
            }
        }
    }
}

fn parse(line: &str) -> J {
    P {
        b: line.as_bytes(),
        at: 0,
    }
    .value()
}

// ------------------------------------------------------------------ crc32

/// CRC-32 (IEEE), the checksum `zlib.crc32` computes.
struct Crc32 {
    table: [u32; 256],
    crc: u32,
}

impl Crc32 {
    fn new() -> Self {
        let mut table = [0u32; 256];
        for (i, t) in table.iter_mut().enumerate() {
            let mut c = i as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 {
                    0xEDB8_8320 ^ (c >> 1)
                } else {
                    c >> 1
                };
            }
            *t = c;
        }
        Crc32 { table, crc: 0 }
    }
    fn update(&mut self, bytes: &[u8]) {
        let mut c = !self.crc;
        for &b in bytes {
            c = self.table[((c ^ b as u32) & 0xff) as usize] ^ (c >> 8);
        }
        self.crc = !c;
    }
}

// ----------------------------------------------------------------- census

/// What the sessions actually exercised. The suite asserts each edge case
/// came up at least once rather than assuming the grid reaches it.
#[derive(Default, Debug)]
struct Census {
    sessions: u64,
    hands: u64,
    splits: u64,
    split_aces: u64,
    four_hand_seats: u64,
    doubles: u64,
    doubles_after_split: u64,
    hits: u64,
    stands: u64,
    naturals: u64,
    natural_pushes: u64,
    dealer_blackjacks: u64,
    dealer_busts: u64,
    dealer_soft17_stands: u64,
    no_reveal_rounds: u64,
    player_busts: u64,
    pushes: u64,
    start_shuffles: u64,
    threshold_shuffles: u64,
    rebuilds_after_refill: u64,
    refills: u64,
    no_card_stops: u64,
}

/// JSON writer + CRC + census in one sink.
struct CheckSink {
    json: JsonSink,
    crc: Crc32,
    bytes: u64,
    events: u64,
    census: Census,
    // per-round tracking
    in_round: bool,
    dealer: Vec<u8>,
    revealed: bool,
    seat_hands: BTreeMap<u32, u32>,
    split_hands: BTreeMap<(u32, u32), bool>,
    /// Last card dealt to each (seat, hand) this round.
    last_card: BTreeMap<(u32, u32), u8>,
}

impl CheckSink {
    fn new(seats: u32) -> Self {
        CheckSink {
            json: JsonSink::for_blackjack(seats),
            crc: Crc32::new(),
            bytes: 0,
            events: 0,
            census: Census::default(),
            in_round: false,
            dealer: Vec::new(),
            revealed: false,
            seat_hands: BTreeMap::new(),
            split_hands: BTreeMap::new(),
            last_card: BTreeMap::new(),
        }
    }
}

impl EventSink for CheckSink {
    const ENABLED: bool = true;
    fn emit(&mut self, e: Event<'_>) {
        let c = &mut self.census;
        match &e {
            Event::RoundStarted { .. } => {
                self.in_round = true;
                self.dealer.clear();
                self.revealed = false;
                self.seat_hands.clear();
                self.split_hands.clear();
                self.last_card.clear();
            }
            Event::ShoeShuffled { round, .. } if *round == 0 => {
                c.start_shuffles += 1;
            }
            Event::CardDealt {
                seat, card, hand, ..
            } => {
                if *seat == 0 {
                    self.dealer.push(*card);
                } else {
                    self.last_card.insert((*seat, *hand), *card);
                }
            }
            Event::HandSplit {
                seat,
                hand,
                new_hand,
                ..
            } => {
                c.splits += 1;
                // The pair's second card moves to the new hand.
                let moved = self.last_card[&(*seat, *hand)];
                if card_value(moved) == 11 {
                    c.split_aces += 1;
                }
                self.last_card.insert((*seat, *new_hand), moved);
                self.split_hands.insert((*seat, *hand), true);
                self.split_hands.insert((*seat, *new_hand), true);
                let n = self.seat_hands.entry(*seat).or_insert(1);
                *n += 1;
                if *n == 4 {
                    c.four_hand_seats += 1;
                }
            }
            Event::SeatAction {
                seat, action, hand, ..
            } => match *action {
                "double" => {
                    c.doubles += 1;
                    if self.split_hands.contains_key(&(*seat, *hand)) {
                        c.doubles_after_split += 1;
                    }
                }
                "hit" => c.hits += 1,
                _ => c.stands += 1,
            },
            Event::DealerRevealed { .. } => {
                self.revealed = true;
                if self.dealer.len() == 2 && hand_value(&self.dealer).0 == 21 {
                    c.dealer_blackjacks += 1;
                }
            }
            Event::HandResult {
                outcome,
                player_total,
                dealer_total,
                seat,
                hand,
                ..
            } => {
                c.hands += 1;
                match *outcome {
                    "blackjack" => c.naturals += 1,
                    "bust" => c.player_busts += 1,
                    "push" => {
                        c.pushes += 1;
                        if *player_total == 21
                            && *dealer_total == 21
                            && !self.split_hands.contains_key(&(*seat, *hand))
                            && self.dealer.len() == 2
                        {
                            c.natural_pushes += 1;
                        }
                    }
                    _ => {}
                }
            }
            Event::RoundSettled { .. } => {
                self.in_round = false;
                if !self.revealed {
                    c.no_reveal_rounds += 1;
                } else {
                    let (t, soft) = hand_value(&self.dealer);
                    if t > 21 {
                        c.dealer_busts += 1;
                    }
                    if t == 17 && soft {
                        c.dealer_soft17_stands += 1;
                    }
                }
            }
            _ => {}
        }
        self.json.emit(e);
        let out = &self.json.out;
        self.crc.update(out.as_bytes());
        self.bytes += out.len() as u64;
        self.events += 1;
        self.json.out.clear();
    }
}

fn strategies(row: &J) -> Vec<Strategy> {
    row.get("strategies")
        .arr()
        .iter()
        .map(|s| Strategy::from_name(s.s()).unwrap())
        .collect()
}

fn check_row<R: GameRng>(row: &J, rng: R, census: &mut Census) {
    let seats = row.get("num_seats").u() as u32;
    let decks = row.get("num_decks").u() as u32;
    let rounds = row.get("num_rounds").u() as u32;
    let seed = row.get("seed").u();
    let cfg = Config::new(seats, decks, rounds, strategies(row));
    let mut g = BlackjackGame::with_sink(cfg, rng, seed, CheckSink::new(seats));
    let mut bankrolls = Crc32::new();
    while !g.is_over() {
        g.advance(1);
        let halves: Vec<String> = g
            .seat_stats()
            .iter()
            .map(|x| x.bankroll_half.to_string())
            .collect();
        bankrolls.update(format!("{}\n", halves.join(",")).as_bytes());
    }
    let s = g.summary();
    let at = format!(
        "[{}] {} seats / {} decks / {} rounds / {:?} / seed {}",
        row.get("rng").s(),
        seats,
        decks,
        rounds,
        row.get("strategies")
            .arr()
            .iter()
            .map(|x| x.s())
            .collect::<Vec<_>>(),
        seed
    );

    assert_eq!(s.rounds as i64, row.get("rounds").i(), "rounds {}", at);
    assert_eq!(s.completed, row.get("completed").b(), "completed {}", at);
    assert_eq!(
        s.winner.map(|w| w as i64),
        row.get("winner").opt_i(),
        "winner {}",
        at
    );
    let standings: Vec<i64> = s.standings.iter().map(|&x| x as i64).collect();
    assert_eq!(standings, row.get("standings").ints(), "standings {}", at);
    let col = |f: &dyn Fn(&ludicrous_core::blackjack::SeatStats) -> i64| -> Vec<i64> {
        s.seats.iter().map(f).collect()
    };
    assert_eq!(
        col(&|x| x.bankroll_half),
        row.get("bankroll_half").ints(),
        "bankrolls {}",
        at
    );
    assert_eq!(
        col(&|x| x.hands as i64),
        row.get("hands").ints(),
        "hands {}",
        at
    );
    assert_eq!(
        col(&|x| x.wins as i64),
        row.get("wins").ints(),
        "wins {}",
        at
    );
    assert_eq!(
        col(&|x| x.losses as i64),
        row.get("losses").ints(),
        "losses {}",
        at
    );
    assert_eq!(
        col(&|x| x.pushes as i64),
        row.get("pushes").ints(),
        "pushes {}",
        at
    );
    assert_eq!(
        col(&|x| x.blackjacks as i64),
        row.get("blackjacks").ints(),
        "blackjacks {}",
        at
    );
    assert_eq!(
        col(&|x| x.busts as i64),
        row.get("busts").ints(),
        "busts {}",
        at
    );
    assert_eq!(
        col(&|x| x.splits as i64),
        row.get("splits").ints(),
        "splits {}",
        at
    );

    let want = row.get("per_strategy").arr();
    assert_eq!(s.per_strategy.len(), want.len(), "per_strategy {}", at);
    for (got, w) in s.per_strategy.iter().zip(want) {
        let w = w.arr();
        assert_eq!(got.name, w[0].s(), "per_strategy order {}", at);
        assert_eq!(got.hands as i64, w[1].i(), "per_strategy hands {}", at);
        assert_eq!(got.net_half, w[2].i(), "per_strategy net {}", at);
        assert_eq!(got.seats as i64, w[3].i(), "per_strategy seats {}", at);
        assert_eq!(
            got.ev().to_bits(),
            w[4].f().to_bits(),
            "per_strategy ev {}",
            at
        );
    }

    assert_eq!(
        g.sink.census.start_shuffles as i64,
        row.get("shuffles_start").i(),
        "opening shuffles {}",
        at
    );
    assert_eq!(
        s.shuffles.threshold as i64,
        row.get("shuffles_threshold").i(),
        "threshold shuffles {}",
        at
    );
    assert_eq!(
        s.shuffles.after_refill as i64,
        row.get("shuffles_after_refill").i(),
        "rebuilds after a refill {}",
        at
    );
    assert_eq!(
        s.shuffles.refills as i64,
        row.get("refills").i(),
        "mid-round refills {}",
        at
    );
    assert_eq!(
        s.no_card_stops as i64,
        row.get("no_card_stops").i(),
        "hands stopped for no card {}",
        at
    );
    assert_eq!(
        bankrolls.crc as i64,
        row.get("bankrolls_crc32").i(),
        "per-round bankrolls {}",
        at
    );
    assert_eq!(
        g.shoe_len() as i64,
        row.get("shoe_left").i(),
        "shoe left {}",
        at
    );

    let sink = &g.sink;
    assert_eq!(
        sink.events as i64,
        row.get("events").i(),
        "event count {}",
        at
    );
    assert_eq!(
        sink.bytes as i64,
        row.get("event_bytes").i(),
        "event bytes {}",
        at
    );
    assert_eq!(
        sink.crc.crc as i64,
        row.get("event_crc32").i(),
        "event crc32 {}",
        at
    );
    assert_eq!(
        sink.census.dealer_soft17_stands as i64,
        row.get("dealer_soft17_stands").i(),
        "dealer soft-17 stands {}",
        at
    );

    let c = &sink.census;
    census.sessions += 1;
    census.hands += c.hands;
    census.splits += c.splits;
    census.four_hand_seats += c.four_hand_seats;
    census.doubles += c.doubles;
    census.doubles_after_split += c.doubles_after_split;
    census.hits += c.hits;
    census.stands += c.stands;
    census.naturals += c.naturals;
    census.natural_pushes += c.natural_pushes;
    census.dealer_blackjacks += c.dealer_blackjacks;
    census.dealer_busts += c.dealer_busts;
    census.dealer_soft17_stands += c.dealer_soft17_stands;
    census.no_reveal_rounds += c.no_reveal_rounds;
    census.player_busts += c.player_busts;
    census.pushes += c.pushes;
    census.start_shuffles += c.start_shuffles;
    census.threshold_shuffles += s.shuffles.threshold as u64;
    census.rebuilds_after_refill += s.shuffles.after_refill as u64;
    census.refills += s.shuffles.refills as u64;
    census.no_card_stops += s.no_card_stops as u64;
    census.split_aces += c.split_aces;
}

#[test]
fn blackjack_matches_the_python_engine_session_for_session() {
    let data = include_str!("data/oracle_blackjack.jsonl");
    let mut census = Census::default();
    let mut by_rng: BTreeMap<String, u64> = BTreeMap::new();
    let mut seat_sizes: BTreeMap<u64, u64> = BTreeMap::new();
    let mut mixes: BTreeMap<String, u64> = BTreeMap::new();
    let mut tied: BTreeMap<String, u64> = BTreeMap::new();
    for line in data.lines().filter(|l| !l.trim().is_empty()) {
        let row = parse(line);
        let seed = row.get("seed").u();
        match row.get("rng").s() {
            "cpython" => check_row(&row, CPythonRng::seeded(seed), &mut census),
            "v2" => check_row(&row, Xoshiro256ss::from_seed(seed), &mut census),
            other => panic!("unknown rng {}", other),
        }
        *by_rng.entry(row.get("rng").s().to_string()).or_insert(0) += 1;
        *seat_sizes.entry(row.get("num_seats").u()).or_insert(0) += 1;
        let mix: Vec<&str> = row.get("strategies").arr().iter().map(|x| x.s()).collect();
        *mixes.entry(mix.join(",")).or_insert(0) += 1;
        if row.get("winner").opt_i().is_none() {
            *tied.entry(row.get("rng").s().to_string()).or_insert(0) += 1;
        }
    }
    println!("sessions per rng: {:?}", by_rng);
    println!("sessions per table size: {:?}", seat_sizes);
    println!("strategy lists: {:?}", mixes);
    println!("tied sessions per rng: {:?}", tied);
    println!("{:#?}", census);

    for rng in ["cpython", "v2"] {
        assert!(
            by_rng.get(rng).copied().unwrap_or(0) >= 400,
            "too few {} sessions",
            rng
        );
        // A session where seats share the top bankroll names no winner.
        assert!(tied.contains_key(rng), "no tied {} session", rng);
    }
    for seats in [1u64, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 100, 200, 500, 1000] {
        assert!(
            seat_sizes.contains_key(&seats),
            "no {}-seat sessions",
            seats
        );
    }
    for name in [
        "basic",
        "never-bust",
        "hit-below-15",
        "hit-below-16",
        "hit-below-17",
    ] {
        assert!(mixes.contains_key(name), "{} never played alone", name);
    }
    let checks: [(&str, u64); 18] = [
        ("splits", census.splits),
        ("split aces", census.split_aces),
        ("seats split to the 4-hand cap", census.four_hand_seats),
        ("doubles", census.doubles),
        ("doubles after a split", census.doubles_after_split),
        ("hits", census.hits),
        ("stands", census.stands),
        ("player blackjacks", census.naturals),
        ("blackjack-vs-blackjack pushes", census.natural_pushes),
        ("dealer blackjacks", census.dealer_blackjacks),
        ("dealer busts", census.dealer_busts),
        ("dealer standing on soft 17", census.dealer_soft17_stands),
        ("rounds with no dealer reveal", census.no_reveal_rounds),
        ("player busts", census.player_busts),
        ("rebuilds by the threshold", census.threshold_shuffles),
        ("mid-round refills", census.refills),
        ("whole rebuilds after a refill", census.rebuilds_after_refill),
        ("hands stopped for no card", census.no_card_stops),
    ];
    for (what, n) in checks {
        assert!(n > 0, "no {} in the fixture -- coverage gap", what);
    }
}
