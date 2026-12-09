//! Blackjack in the browser: the same shape as War's playback API.
//!
//! A session is `(config, seed)`. `BlackjackPrepareJob` plays it once, in
//! steps a worker can interleave with progress messages and a cancel, and
//! keeps three things:
//!
//! * every seat's bankroll at the chart sample rounds the page asks for
//!   (the page passes `chartSampleRounds(rounds)`, so the chart has exactly
//!   the points a server-played session would);
//! * checkpoints: clones of the quiet game every `interval` rounds, sized so
//!   the set stays inside `CK_BYTE_BUDGET`;
//! * the summary.
//!
//! `BlackjackPrepared::roundView(R)` then puts a quiet cursor on round
//! `R - 1` (from the nearest checkpoint, or by stepping forward when it is
//! already close), clones it onto a sink that captures one round, plays
//! round R and returns that round as the JSON `buildIndexBlackjack` in
//! `web/app.js` would have built from the v1 event log. No event log crosses
//! into JavaScript, so a 1,000-seat, 10,000-round session plays back the way
//! a 4-seat one does.

use ludicrous_core::blackjack::{BlackjackGame, Config, Summary, STRATEGY_NAMES};
use ludicrous_core::cards::{rank, suit_name};
use ludicrous_core::events::{push_half_units, Event, EventSink, JsonSink, NullSink};
use ludicrous_core::Xoshiro256ss;
use wasm_bindgen::prelude::*;

type Quiet = BlackjackGame<Xoshiro256ss, NullSink>;

/// Ceiling on the whole checkpoint set. A 1,000-seat, 1,000-deck clone is
/// about 90 KB, so this keeps ~45 of them; small tables keep `CK_MAX`.
const CK_BYTE_BUDGET: usize = 4 << 20;
const CK_MAX: usize = 1024;

/// Seat and deck limits of the Rust Blackjack path, shared with `server.py`
/// (`MAX_BJ_SEATS`, `MAX_DECKS`) and `web/app.js`.
pub const MAX_SEATS: u32 = 1000;
pub const MAX_DECKS: u32 = 1000;
pub const MAX_ROUNDS: u32 = 10_000;

fn parse_config(seats: u32, decks: u32, rounds: u32, strategies: &str) -> Result<Config, String> {
    if !(1..=MAX_SEATS).contains(&seats) {
        return Err(format!("seats must be between 1 and {}", MAX_SEATS));
    }
    if !(1..=MAX_DECKS).contains(&decks) {
        return Err(format!("decks must be between 1 and {}", MAX_DECKS));
    }
    if !(1..=MAX_ROUNDS).contains(&rounds) {
        return Err(format!("rounds must be between 1 and {}", MAX_ROUNDS));
    }
    let names = strategies.split(',').filter(|s| !s.is_empty());
    let cfg = Config::new(seats, decks, rounds, Config::strategies_from_names(names)?);
    cfg.validate()?;
    Ok(cfg)
}

fn js_err(e: String) -> JsError {
    JsError::new(&e)
}

// ------------------------------------------------------------ summary json

/// `BlackjackGame.summary()` from `engine/blackjack.py`, plus `"engine"`.
pub fn summary_json(s: &Summary) -> String {
    let mut out = String::with_capacity(256 + s.seats.len() * 160);
    out.push_str(&format!(
        "{{\"game\": \"blackjack\", \"engine\": \"v2\", \"num_players\": {}, \"num_decks\": {}, \
         \"num_rounds\": {}, \"seed\": {}, \"completed\": {}, \"rounds\": {}",
        s.num_seats, s.num_decks, s.num_rounds, s.seed, s.completed, s.rounds
    ));
    match s.winner {
        Some(w) => out.push_str(&format!(
            ", \"winner\": {}, \"winner_name\": \"Seat {}\"",
            w, w
        )),
        None => out.push_str(", \"winner\": null, \"winner_name\": null"),
    }
    out.push_str(", \"standings\": [");
    for (i, p) in s.standings.iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        out.push_str(&p.to_string());
    }
    out.push_str("], \"seats\": {");
    for (i, st) in s.seats.iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        out.push_str(&format!(
            "\"{id}\": {{\"name\": \"Seat {id}\", \"strategy\": \"{}\", \"bankroll\": ",
            s.strategies[i],
            id = i + 1
        ));
        push_half_units(&mut out, st.bankroll_half);
        out.push_str(&format!(
            ", \"hands\": {}, \"wins\": {}, \"losses\": {}, \"pushes\": {}, \"blackjacks\": {}, \
             \"busts\": {}, \"splits\": {}}}",
            st.hands, st.wins, st.losses, st.pushes, st.blackjacks, st.busts, st.splits
        ));
    }
    out.push_str("}, \"per_strategy\": {");
    for (i, t) in s.per_strategy.iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        out.push_str(&format!("\"{}\": {{\"hands\": {}, \"net\": ", t.name, t.hands));
        push_half_units(&mut out, t.net_half);
        out.push_str(&format!(", \"seats\": {}, \"ev\": {:?}}}", t.seats, t.ev()));
    }
    out.push_str("}}");
    out
}

/// The strategies this build knows, as `[[name, label], ...]` JSON.
#[wasm_bindgen(js_name = blackjackStrategies)]
pub fn blackjack_strategies() -> String {
    let rows: Vec<String> = STRATEGY_NAMES
        .iter()
        .map(|(n, l)| format!("[\"{}\", \"{}\"]", n, l))
        .collect();
    format!("[{}]", rows.join(", "))
}

/// Play one session with no events; its summary as JSON.
#[wasm_bindgen(js_name = blackjackSimulate)]
pub fn blackjack_simulate(
    seats: u32,
    decks: u32,
    rounds: u32,
    strategies: &str,
    seed: f64,
) -> Result<String, JsError> {
    let cfg = parse_config(seats, decks, rounds, strategies).map_err(js_err)?;
    let seed = seed as u64;
    let mut g = Quiet::new(cfg, Xoshiro256ss::from_seed(seed), seed);
    g.run();
    Ok(summary_json(&g.summary()))
}

/// Play one session with the v1-shaped event log on, as NDJSON.
#[wasm_bindgen(js_name = blackjackSimulateWithEvents)]
pub fn blackjack_simulate_with_events(
    seats: u32,
    decks: u32,
    rounds: u32,
    strategies: &str,
    seed: f64,
) -> Result<String, JsError> {
    let cfg = parse_config(seats, decks, rounds, strategies).map_err(js_err)?;
    let seed = seed as u64;
    let mut g = BlackjackGame::with_sink(
        cfg,
        Xoshiro256ss::from_seed(seed),
        seed,
        JsonSink::for_blackjack(seats),
    );
    g.run();
    Ok(g.sink.out)
}

// ---------------------------------------------------------- round capture

/// One round, captured the way `buildIndexBlackjack` indexes the event log.
#[derive(Default)]
struct RoundCapture {
    /// Per seat (index = seat - 1): its hands' cards.
    hands: Vec<Vec<Vec<u8>>>,
    dealer: Vec<(u8, bool)>,
    revealed: bool,
    /// Per seat: (outcome, payout_half, player_total, dealer_total) per hand.
    results: Vec<Vec<(&'static str, i64, u32, u32)>>,
    bankrolls: Vec<i64>,
    shuffled: bool,
    splits: u32,
}

impl RoundCapture {
    fn new(seats: usize) -> Self {
        RoundCapture {
            hands: vec![Vec::new(); seats],
            results: vec![Vec::new(); seats],
            ..Default::default()
        }
    }
}

impl EventSink for RoundCapture {
    const ENABLED: bool = true;

    fn emit(&mut self, event: Event<'_>) {
        match event {
            Event::ShoeShuffled { round, .. } if round > 0 => self.shuffled = true,
            Event::CardDealt {
                seat,
                card,
                face_up,
                hand,
                ..
            } => {
                if seat == 0 {
                    self.dealer.push((card, face_up));
                } else {
                    let hands = &mut self.hands[seat as usize - 1];
                    while hands.len() <= hand as usize {
                        hands.push(Vec::new());
                    }
                    hands[hand as usize].push(card);
                }
            }
            Event::HandSplit {
                seat,
                hand,
                new_hand,
                ..
            } => {
                self.splits += 1;
                let hands = &mut self.hands[seat as usize - 1];
                let moved = hands[hand as usize].pop();
                while hands.len() <= new_hand as usize {
                    hands.push(Vec::new());
                }
                if let Some(c) = moved {
                    hands[new_hand as usize].push(c);
                }
            }
            Event::DealerRevealed { .. } => self.revealed = true,
            Event::HandResult {
                seat,
                outcome,
                payout_half,
                player_total,
                dealer_total,
                hand,
                ..
            } => {
                let r = &mut self.results[seat as usize - 1];
                debug_assert_eq!(r.len(), hand as usize);
                r.push((outcome, payout_half, player_total, dealer_total));
            }
            Event::RoundSettled { bankrolls_half, .. } => {
                self.bankrolls.clear();
                self.bankrolls.extend_from_slice(bankrolls_half);
            }
            _ => {}
        }
    }
}

fn push_card(out: &mut String, card: u8) {
    out.push('[');
    out.push_str(&rank(card).to_string());
    out.push_str(",\"");
    out.push_str(suit_name(card));
    out.push_str("\"]");
}

impl RoundCapture {
    /// `{hands, dealer, dealerRevealed, results, bankrolls, shuffled, splits}`.
    fn render(&self, round: u32) -> String {
        let mut out = String::with_capacity(256 + self.hands.len() * 120);
        out.push_str("{\"round\":");
        out.push_str(&round.to_string());
        out.push_str(",\"hands\":{");
        for (i, hands) in self.hands.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push('"');
            out.push_str(&(i + 1).to_string());
            out.push_str("\":[");
            for (h, cards) in hands.iter().enumerate() {
                if h > 0 {
                    out.push(',');
                }
                out.push('[');
                for (k, &c) in cards.iter().enumerate() {
                    if k > 0 {
                        out.push(',');
                    }
                    push_card(&mut out, c);
                }
                out.push(']');
            }
            out.push(']');
        }
        out.push_str("},\"dealer\":[");
        for (k, &(c, up)) in self.dealer.iter().enumerate() {
            if k > 0 {
                out.push(',');
            }
            out.push_str("{\"card\":");
            push_card(&mut out, c);
            out.push_str(if up { ",\"faceUp\":true}" } else { ",\"faceUp\":false}" });
        }
        out.push_str("],\"dealerRevealed\":");
        out.push_str(if self.revealed { "true" } else { "false" });
        out.push_str(",\"results\":{");
        for (i, rs) in self.results.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push('"');
            out.push_str(&(i + 1).to_string());
            out.push_str("\":[");
            for (k, &(outcome, payout, pt, dt)) in rs.iter().enumerate() {
                if k > 0 {
                    out.push(',');
                }
                out.push_str("{\"outcome\":\"");
                out.push_str(outcome);
                out.push_str("\",\"payout\":");
                push_half_units(&mut out, payout);
                out.push_str(",\"playerTotal\":");
                out.push_str(&pt.to_string());
                out.push_str(",\"dealerTotal\":");
                out.push_str(&dt.to_string());
                out.push('}');
            }
            out.push(']');
        }
        out.push_str("},\"bankrolls\":{");
        for (i, &b) in self.bankrolls.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push('"');
            out.push_str(&(i + 1).to_string());
            out.push_str("\":");
            push_half_units(&mut out, b);
        }
        out.push_str("},\"shuffled\":");
        out.push_str(if self.shuffled { "true" } else { "false" });
        out.push_str(",\"splits\":");
        out.push_str(&self.splits.to_string());
        out.push('}');
        out
    }
}

// ------------------------------------------------------------- the job

/// The prepare pass as a resumable job. `blackjackPrepare()` is the
/// one-call form.
#[wasm_bindgen]
pub struct BlackjackPrepareJob {
    g: Quiet,
    seats: usize,
    sample_rounds: Vec<u32>,
    next_sample: usize,
    /// Sample-major: `series[k * seats + s]` is seat s + 1's bankroll, in
    /// half units, at `sample_rounds[k]`.
    series: Vec<i32>,
    ck_interval: u32,
    checkpoints: Vec<Quiet>,
    ck_bytes: usize,
}

#[wasm_bindgen]
impl BlackjackPrepareJob {
    /// `strategies` is a comma-separated list of registered names, assigned
    /// to seats round-robin. `sample_rounds` are the chart's x values,
    /// ascending; rounds past the end of the session are ignored.
    #[wasm_bindgen(constructor)]
    pub fn new(
        seats: u32,
        decks: u32,
        rounds: u32,
        strategies: &str,
        seed: f64,
        sample_rounds: Vec<u32>,
    ) -> Result<BlackjackPrepareJob, JsError> {
        let cfg = parse_config(seats, decks, rounds, strategies).map_err(js_err)?;
        let seed = seed as u64;
        let mut g = Quiet::new(cfg, Xoshiro256ss::from_seed(seed), seed);
        g.start();
        let per = g.snapshot_bytes();
        let fit = (CK_BYTE_BUDGET / per.max(1)).clamp(1, CK_MAX) as u32;
        let ck_interval = rounds.div_ceil(fit).max(1);
        let mut sample_rounds = sample_rounds;
        sample_rounds.retain(|&r| r <= rounds);
        sample_rounds.dedup();
        let n = seats as usize;
        let mut job = BlackjackPrepareJob {
            seats: n,
            series: Vec::with_capacity(sample_rounds.len() * n),
            sample_rounds,
            next_sample: 0,
            ck_interval,
            checkpoints: Vec::new(),
            ck_bytes: 0,
            g,
        };
        job.checkpoint();
        job.sample();
        Ok(job)
    }

    /// Play up to `budget` more rounds. True once the session is over.
    pub fn step(&mut self, budget: u32) -> bool {
        let mut left = budget.max(1);
        while !self.g.is_over() && left > 0 {
            self.g.play_round();
            left -= 1;
            if self.g.round() % self.ck_interval == 0 && !self.g.is_over() {
                self.checkpoint();
            }
            self.sample();
        }
        self.g.is_over()
    }

    pub fn round(&self) -> u32 {
        self.g.round()
    }

    pub fn done(&self) -> bool {
        self.g.is_over()
    }

    /// Hand the finished pass over. Plays any rounds still to go first.
    pub fn finish(mut self) -> BlackjackPrepared {
        while !self.step(u32::MAX) {}
        let summary = self.g.summary();
        let cursor = self.checkpoints[0].clone();
        BlackjackPrepared {
            seats: self.seats,
            summary,
            sample_rounds: self.sample_rounds,
            series: self.series,
            ck_interval: self.ck_interval,
            ck_bytes: self.ck_bytes,
            checkpoints: self.checkpoints,
            cursor,
        }
    }
}

impl BlackjackPrepareJob {
    fn checkpoint(&mut self) {
        self.ck_bytes += self.g.snapshot_bytes();
        self.checkpoints.push(self.g.clone());
    }

    fn sample(&mut self) {
        let r = self.g.round();
        while self.next_sample < self.sample_rounds.len() && self.sample_rounds[self.next_sample] <= r
        {
            // Rounds only move forward one at a time, so a sample round below
            // the current one was already passed; it can only be round 0 at
            // the start, and every seat's bankroll is 0 there.
            let at = self.sample_rounds[self.next_sample];
            for st in self.g.seat_stats() {
                let v = if at == r { st.bankroll_half } else { 0 };
                self.series.push(v as i32);
            }
            self.next_sample += 1;
        }
    }
}

/// A prepared session: summary, chart, and round-by-round playback.
#[wasm_bindgen]
pub struct BlackjackPrepared {
    seats: usize,
    summary: Summary,
    sample_rounds: Vec<u32>,
    series: Vec<i32>,
    ck_interval: u32,
    ck_bytes: usize,
    checkpoints: Vec<Quiet>,
    /// Quiet game the last view left behind: stepping to the next round
    /// starts here instead of at a checkpoint.
    cursor: Quiet,
}

#[wasm_bindgen]
impl BlackjackPrepared {
    #[wasm_bindgen(getter)]
    pub fn rounds(&self) -> u32 {
        self.summary.rounds
    }

    #[wasm_bindgen(getter, js_name = numSeats)]
    pub fn num_seats(&self) -> u32 {
        self.seats as u32
    }

    #[wasm_bindgen(js_name = summaryJson)]
    pub fn summary_json(&self) -> String {
        summary_json(&self.summary)
    }

    /// The chart's x values (rounds).
    #[wasm_bindgen(js_name = chartRounds)]
    pub fn chart_rounds(&self) -> Vec<u32> {
        self.sample_rounds.clone()
    }

    /// Bankrolls in half units, sample-major: `[k * seats + s]`.
    #[wasm_bindgen(js_name = chartSeries)]
    pub fn chart_series(&self) -> Vec<i32> {
        self.series.clone()
    }

    #[wasm_bindgen(getter, js_name = checkpointCount)]
    pub fn checkpoint_count(&self) -> u32 {
        self.checkpoints.len() as u32
    }

    #[wasm_bindgen(getter, js_name = checkpointBytes)]
    pub fn checkpoint_bytes(&self) -> u32 {
        self.ck_bytes as u32
    }

    #[wasm_bindgen(getter, js_name = checkpointInterval)]
    pub fn checkpoint_interval(&self) -> u32 {
        self.ck_interval
    }

    /// One round as the JSON the page renders. Round 0 (before the first
    /// deal) has no round data and returns `null`.
    #[wasm_bindgen(js_name = roundView)]
    pub fn round_view(&mut self, round: u32) -> String {
        if round == 0 || self.summary.rounds == 0 {
            return "null".to_string();
        }
        let round = round.min(self.summary.rounds);
        let target = round - 1;
        let cur = self.cursor.round();
        let idx = ((target / self.ck_interval) as usize).min(self.checkpoints.len() - 1);
        if cur > target || cur < self.checkpoints[idx].round() {
            self.cursor = self.checkpoints[idx].clone();
        }
        let gap = target - self.cursor.round();
        if gap > 0 {
            self.cursor.advance(gap);
        }
        let mut live = self.cursor.clone_with_sink(RoundCapture::new(self.seats));
        live.play_round();
        let json = live.sink.render(round);
        self.cursor = live.clone_with_sink(NullSink);
        json
    }
}

/// One call: play the whole session and return it prepared.
#[wasm_bindgen(js_name = blackjackPrepare)]
pub fn blackjack_prepare(
    seats: u32,
    decks: u32,
    rounds: u32,
    strategies: &str,
    seed: f64,
    sample_rounds: Vec<u32>,
) -> Result<BlackjackPrepared, JsError> {
    Ok(BlackjackPrepareJob::new(seats, decks, rounds, strategies, seed, sample_rounds)?.finish())
}
