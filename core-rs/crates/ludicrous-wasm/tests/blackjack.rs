//! Cross-checks for the browser's Blackjack playback API.
//!
//! A round reached by seeking (nearest checkpoint, then resim) must be
//! byte-identical to the same round reached by stepping, the job run in
//! small steps must match the one-call form, and the chart and the views
//! must agree with the session's summary.

use ludicrous_core::blackjack::{simulate, Config};
use ludicrous_wasm::blackjack::summary_json;
use ludicrous_wasm::{blackjack_prepare, BlackjackPrepareJob, BlackjackPrepared};

const MIX: &str = "basic,never-bust,hit-below-15,hit-below-16,hit-below-17";

fn samples(rounds: u32) -> Vec<u32> {
    // The page's chartSampleRounds for a short session: every round.
    (0..=rounds).collect()
}

fn views(p: &mut BlackjackPrepared) -> Vec<String> {
    (1..=p.rounds()).map(|r| p.round_view(r)).collect()
}

fn field<'a>(json: &'a str, key: &str) -> &'a str {
    let at = json
        .find(key)
        .unwrap_or_else(|| panic!("no {key} in {json}"));
    &json[at + key.len()..]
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

#[test]
fn stepped_job_matches_one_call() {
    for &(seats, decks, rounds, seed) in &[(5u32, 2u32, 333u32, 9f64), (1000, 300, 25, 3.0)] {
        let one = blackjack_prepare(seats, decks, rounds, MIX, seed, samples(rounds)).unwrap();
        let mut job =
            BlackjackPrepareJob::new(seats, decks, rounds, MIX, seed, samples(rounds)).unwrap();
        while !job.step(7) {}
        let stepped = job.finish();
        assert_eq!(one.summary_json(), stepped.summary_json());
        assert_eq!(one.chart_series(), stepped.chart_series());
        assert_eq!(one.chart_rounds(), stepped.chart_rounds());
    }
}

#[test]
fn chart_views_and_summary_agree() {
    let (seats, decks, rounds, seed) = (9u32, 4u32, 150u32, 77u64);
    let mut p = blackjack_prepare(seats, decks, rounds, MIX, seed as f64, samples(rounds)).unwrap();
    // The summary is the core engine's, unchanged.
    let strategies = Config::strategies_from_names(MIX.split(',')).unwrap();
    let want = simulate(Config::new(seats, decks, rounds, strategies), seed);
    assert_eq!(p.summary_json(), summary_json(&want));

    let series = p.chart_series();
    let n = seats as usize;
    assert_eq!(series.len(), (rounds as usize + 1) * n);
    assert!(series[..n].iter().all(|&b| b == 0), "round 0 is all zeros");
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
    assert!(p.checkpoint_count() >= 1);
    assert_eq!(p.chart_rounds(), vec![0, 200, 400]);
    assert_eq!(p.chart_series().len(), 3 * 1000);
}
