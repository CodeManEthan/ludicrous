//! A Blackjack session cut into pieces plays the same as one run.
//!
//! The browser's seek path keeps cloned games as checkpoints and replays
//! from the nearest one, so a clone taken between any two rounds must carry
//! everything that decides the rest of the session: the RNG, the shoe, and
//! every tally. These tests compare the full event log, not just the
//! summary.

use ludicrous_core::blackjack::{simulate, BlackjackGame, Config, Strategy};
use ludicrous_core::events::{JsonSink, NullSink};
use ludicrous_core::Xoshiro256ss;

fn cfg(seats: u32, decks: u32, rounds: u32) -> Config {
    Config::new(
        seats,
        decks,
        rounds,
        vec![Strategy::Basic, Strategy::HitBelow(17), Strategy::NeverBust],
    )
}

fn log(seats: u32, decks: u32, rounds: u32, seed: u64) -> String {
    let mut g = BlackjackGame::with_sink(
        cfg(seats, decks, rounds),
        Xoshiro256ss::from_seed(seed),
        seed,
        JsonSink::for_blackjack(seats),
    );
    g.run();
    g.sink.out
}

#[test]
fn a_clone_between_rounds_replays_the_rest_of_the_session() {
    for &(seats, decks, rounds, seed) in &[
        (1u32, 1u32, 120u32, 3u64),
        (7, 6, 80, 42),
        (12, 1, 40, 9),
        (200, 16, 12, 5),
        (1000, 77, 6, 1),
    ] {
        let whole = log(seats, decks, rounds, seed);
        for &cut in &[1u32, 2, 5, 33] {
            if cut >= rounds {
                continue;
            }
            let mut g = BlackjackGame::with_sink(
                cfg(seats, decks, rounds),
                Xoshiro256ss::from_seed(seed),
                seed,
                JsonSink::for_blackjack(seats),
            );
            g.advance(cut);
            let head = std::mem::take(&mut g.sink.out);
            let mut resumed = g.clone();
            resumed.sink.out.clear();
            resumed.run();
            assert_eq!(
                format!("{}{}", head, resumed.sink.out),
                whole,
                "{} seats / {} decks seed {} cut at {}",
                seats,
                decks,
                seed,
                cut
            );
        }
    }
}

#[test]
fn events_on_and_off_play_the_same_session() {
    for seed in 0..20u64 {
        let c = cfg(5, 2, 60);
        let quiet = simulate(c.clone(), seed);
        let mut loud = BlackjackGame::with_sink(
            c,
            Xoshiro256ss::from_seed(seed),
            seed,
            JsonSink::for_blackjack(5),
        );
        loud.run();
        assert_eq!(quiet, loud.summary(), "seed {}", seed);
        let mut stepped = BlackjackGame::<Xoshiro256ss, NullSink>::new(
            cfg(5, 2, 60),
            Xoshiro256ss::from_seed(seed),
            seed,
        );
        while !stepped.is_over() {
            stepped.advance(7);
        }
        assert_eq!(quiet, stepped.summary(), "seed {} stepped", seed);
    }
}

#[test]
fn config_checks_match_python() {
    assert!(cfg(0, 1, 1).validate().is_err());
    assert!(cfg(1, 0, 1).validate().is_err());
    assert!(cfg(1, 1, 0).validate().is_err());
    // (seats + 1) * 4 cards: 12 seats fit one deck exactly, 13 don't.
    assert!(cfg(12, 1, 1).validate().is_ok());
    assert_eq!(
        cfg(13, 1, 1).validate().unwrap_err(),
        "1 deck(s) is not enough shoe for 13 seats"
    );
    assert!(cfg(1000, 77, 1).validate().is_ok());
    assert!(cfg(1000, 76, 1).validate().is_err());
    // An empty strategy list means basic, as in Python.
    let mut g = BlackjackGame::new(
        Config::new(2, 1, 1, Vec::new()),
        Xoshiro256ss::from_seed(0),
        0,
    );
    g.run();
    assert_eq!(g.summary().strategies, vec!["basic", "basic"]);
    assert!(Config::strategies_from_names(["basic", "nope"]).is_err());
}
