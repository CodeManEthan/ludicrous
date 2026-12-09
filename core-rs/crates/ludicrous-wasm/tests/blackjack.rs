//! Cross-checks for the browser's Blackjack playback API.
//!
//! A round rebuilt from a checkpoint must be byte-identical to the same round
//! captured live while the game played straight through, and to the round
//! reached by stepping; the job run in steps of any size must match the
//! one-call form; and the chart and the views must agree with the session's
//! summary.

use ludicrous_core::blackjack::{simulate, Config, Summary};
use ludicrous_wasm::blackjack::{live_round_views, parse_config, summary_json};
use ludicrous_wasm::{blackjack_prepare, BlackjackPrepareJob, BlackjackPrepared};

const MIX: &str = "basic,never-bust,hit-below-15,hit-below-16,hit-below-17";

fn samples(rounds: u32) -> Vec<u32> {
    // The page's chartSampleRounds for a short session: every round.
    (0..=rounds).collect()
}

fn views(p: &mut BlackjackPrepared) -> Vec<String> {
    (1..=p.rounds()).map(|r| p.round_view(r)).collect()
}

fn core_summary(seats: u32, decks: u32, rounds: u32, strategies: &str, seed: u64) -> Summary {
    let list = Config::strategies_from_names(strategies.split(',')).unwrap();
    simulate(Config::new(seats, decks, rounds, list), seed)
}

fn field<'a>(json: &'a str, key: &str) -> &'a str {
    let at = json
        .find(key)
        .unwrap_or_else(|| panic!("no {key} in {json}"));
    &json[at + key.len()..]
}

/// A small xorshift for picking rounds; the test needs spread, not quality.
fn pick(state: &mut u64, below: u32) -> u32 {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    (*state % below as u64) as u32
}

#[test]
fn seek_matches_sequential_playback() {
    for &(seats, decks, rounds, strategies, seed) in &[
        (1u32, 1u32, 200u32, "basic", 0f64),
        (3, 1, 120, MIX, 4.0),
        (7, 6, 300, MIX, 1.0),
        (12, 1, 40, "basic,hit-below-17", 10.0),
        (200, 16, 30, MIX, 2.0),
        (1000, 77, 8, "basic", 5.0),
    ] {
        let mut walk =
            blackjack_prepare(seats, decks, rounds, strategies, seed, samples(rounds)).unwrap();
        let sequential = views(&mut walk);
        assert_eq!(sequential.len() as u32, rounds);

        let mut jump =
            blackjack_prepare(seats, decks, rounds, strategies, seed, samples(rounds)).unwrap();
        let probes = [
            rounds,
            1,
            rounds / 2,
            rounds / 3,
            2,
            rounds - 1,
            rounds / 7,
            rounds,
        ];
        for r in probes.into_iter().filter(|&r| r >= 1 && r <= rounds) {
            assert_eq!(
                jump.round_view(r),
                sequential[r as usize - 1],
                "{seats} seats / {decks} decks seed {seed}: round {r} by seek"
            );
        }
        assert_eq!(jump.round_view(0), "null");
    }
}

/// Every round of small games on their smallest legal shoe, where the shoe
/// refills mid-round and the next round rebuilds it whole: the view rebuilt
/// from a checkpoint equals the view captured live, in order and out of it.
#[test]
fn checkpoint_views_equal_live_views_on_the_smallest_shoe() {
    let mut refills = 0;
    let mut after_refill = 0;
    for &(seats, decks, rounds, strategies, seed) in &[
        (12u32, 1u32, 200u32, "basic", 6233u64),
        (12, 1, 150, MIX, 3),
        (25, 2, 120, "basic,hit-below-17", 8),
        (6, 1, 300, "basic", 1),
    ] {
        let live = live_round_views(seats, decks, rounds, strategies, seed as f64).unwrap();
        let s = core_summary(seats, decks, rounds, strategies, seed);
        refills += s.shuffles.refills;
        after_refill += s.shuffles.after_refill;

        let mut p =
            blackjack_prepare(seats, decks, rounds, strategies, seed as f64, samples(rounds))
                .unwrap();
        // Backwards: every view restores a checkpoint.
        for r in (1..=rounds).rev() {
            assert_eq!(
                p.round_view(r),
                live[r as usize - 1],
                "{seats}/{decks} seed {seed}: round {r}, seeking back"
            );
        }
        // Forwards: every view steps on from the one before.
        for r in 1..=rounds {
            assert_eq!(p.round_view(r), live[r as usize - 1]);
            assert_eq!(p.cursor_round(), r);
        }
    }
    assert!(refills > 0, "no game refilled mid-round");
    assert!(after_refill > 0, "no game rebuilt after a refill");
}

/// Random rounds of a 1,000-seat game on 77 decks (4,004 cards, the smallest
/// legal shoe), long enough that checkpoints sit several rounds apart.
#[test]
fn checkpoint_views_equal_live_views_at_1000_seats() {
    let (seats, decks, rounds, strategies, seed) = (1000u32, 77u32, 240u32, MIX, 21u64);
    let live = live_round_views(seats, decks, rounds, strategies, seed as f64).unwrap();
    let s = core_summary(seats, decks, rounds, strategies, seed);
    assert!(s.shuffles.refills > 0 && s.shuffles.after_refill > 0);

    let mut p =
        blackjack_prepare(seats, decks, rounds, strategies, seed as f64, vec![0, rounds]).unwrap();
    assert!(p.checkpoint_interval() > 1, "every round has a checkpoint");
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    let mut probes: Vec<u32> = (0..40).map(|_| 1 + pick(&mut state, rounds)).collect();
    // The rounds after each refill, and their neighbours, by name.
    for (i, v) in live.iter().enumerate() {
        if v.contains("\"shuffled\":true") {
            probes.push(i as u32 + 1);
        }
    }
    for r in probes {
        assert_eq!(p.round_view(r), live[r as usize - 1], "round {r}");
    }
}

#[test]
fn stepped_job_matches_one_call() {
    for &(seats, decks, rounds, seed) in &[(5u32, 2u32, 333u32, 9f64), (1000, 300, 25, 3.0)] {
        let mut one = blackjack_prepare(seats, decks, rounds, MIX, seed, samples(rounds)).unwrap();
        let one_views = views(&mut one);
        for budget in [1u32, 7, seats * 3 + 1, 250_000] {
            let mut job =
                BlackjackPrepareJob::new(seats, decks, rounds, MIX, seed, samples(rounds))
                    .unwrap();
            while !job.step(budget) {}
            let mut stepped = job.finish();
            assert_eq!(one.summary_json(), stepped.summary_json());
            assert_eq!(one.chart_series(), stepped.chart_series());
            assert_eq!(one.chart_rounds(), stepped.chart_rounds());
            assert_eq!(one.standings(), stepped.standings());
            assert_eq!(one.checkpoint_count(), stepped.checkpoint_count());
            assert_eq!(one_views, views(&mut stepped), "budget {budget}");
        }
    }
}

/// The step budget counts hands: seats x rounds, at least one round.
#[test]
fn a_step_plays_its_budget_in_hands() {
    let mut big = BlackjackPrepareJob::new(1000, 100, 1000, "basic", 1.0, vec![0]).unwrap();
    assert!(!big.step(250_000));
    assert_eq!(big.round(), 250);
    assert!(!big.step(10));
    assert_eq!(big.round(), 251, "a step under one round still plays one");

    let mut small = BlackjackPrepareJob::new(4, 6, 10_000, MIX, 2.0, vec![0]).unwrap();
    assert!(!small.step(400));
    assert_eq!(small.round(), 100);
    assert!(small.step(250_000));
    assert_eq!(small.round(), 10_000);
}

#[test]
fn chart_views_and_summary_agree() {
    let (seats, decks, rounds, seed) = (9u32, 4u32, 150u32, 77u64);
    let mut p = blackjack_prepare(seats, decks, rounds, MIX, seed as f64, samples(rounds)).unwrap();
    // The summary is the core engine's, unchanged.
    let want = core_summary(seats, decks, rounds, MIX, seed);
    assert_eq!(p.summary_json(), summary_json(&want));
    assert_eq!(p.standings(), want.standings);

    let series = p.chart_series();
    let n = seats as usize;
    assert_eq!(series.len(), (rounds as usize + 1) * n);
    assert!(series[..n].iter().all(|&b| b == 0), "round 0 is all zeros");
    assert!(series.iter().any(|&b| b < 0), "a negative bankroll is a bankroll");
    for r in 1..=rounds {
        let view = p.round_view(r);
        let bankrolls = field(&view, "\"bankrolls\":{");
        for s in 0..n {
            let key = format!("\"{}\":", s + 1);
            let rest = field(bankrolls, &key);
            let end = rest.find([',', '}']).unwrap();
            let got: f64 = rest[..end].parse().unwrap();
            assert_eq!(
                got * 2.0,
                series[r as usize * n + s] as f64,
                "round {r} seat {}",
                s + 1
            );
        }
    }
    let last = &series[rounds as usize * n..];
    for (s, st) in want.seats.iter().enumerate() {
        assert_eq!(last[s] as i64, st.bankroll_half);
    }
}

#[test]
fn checkpoints_stay_inside_the_budget_at_full_size() {
    let p = blackjack_prepare(1000, 1000, 400, "basic", 1.0, vec![0, 200, 400]).unwrap();
    assert!(
        p.checkpoint_bytes() <= 4 << 20,
        "{} bytes",
        p.checkpoint_bytes()
    );
    // No shoe in a checkpoint: a 1,000-seat one is the seats' tallies, so
    // about a hundred fit where whole-game clones fitted 45.
    assert!(p.checkpoint_count() >= 90, "{} checkpoints", p.checkpoint_count());
    assert_eq!(p.chart_rounds(), vec![0, 200, 400]);
    assert_eq!(p.chart_series().len(), 3 * 1000);
}

#[test]
fn bad_configs_are_refused_with_the_engine_words() {
    let err = |seats, decks, rounds, strategies: &str| {
        parse_config(seats, decks, rounds, strategies).err()
    };
    assert_eq!(err(1000, 77, 10, "basic"), None);
    assert_eq!(
        err(1000, 76, 10, "basic").as_deref(),
        Some("76 deck(s) is not enough shoe for 1000 seats")
    );
    assert_eq!(
        err(1001, 300, 10, "basic").as_deref(),
        Some("seats must be between 1 and 1000")
    );
    assert_eq!(
        err(4, 1001, 10, "basic").as_deref(),
        Some("decks must be between 1 and 1000")
    );
    assert_eq!(
        err(4, 6, 10_001, "basic").as_deref(),
        Some("rounds must be between 1 and 10000")
    );
    assert!(err(4, 6, 10, "card-counter").unwrap().starts_with("unknown strategy 'card-counter'"));
}
