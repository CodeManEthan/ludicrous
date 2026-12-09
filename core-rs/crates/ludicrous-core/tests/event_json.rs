//! The JSON sink has to produce exactly what `engine/events.py` +
//! `json.dumps` produce -- same keys, same order, same spacing, `Card` as
//! `[rank, "SuitWord"]` -- or every existing replay client breaks.
//!
//! Fixtures from `oracle/gen_event_fixture.py`. Runs in cpython-rng mode so
//! the two engines are playing the same game.

#![cfg(feature = "cpython-rng")]

use ludicrous_core::events::JsonSink;
use ludicrous_core::mt19937::CPythonRng;
use ludicrous_core::war::{Config, WarGame};

fn names(n: u32) -> Vec<String> {
    (1..=n).map(|i| format!("Player {}", i)).collect()
}

fn check(players: u32, decks: u32, seed: u64, want: &str) {
    let cfg = Config {
        num_players: players,
        num_decks: decks,
        max_rounds: 2_000_000,
    };
    let mut g = WarGame::with_sink(
        cfg,
        CPythonRng::seeded(seed),
        seed,
        JsonSink::new(names(players)),
    );
    g.run();

    let got: Vec<&str> = g.sink.out.lines().collect();
    let want: Vec<&str> = want.lines().collect();
    assert_eq!(
        got.len(),
        want.len(),
        "{}p/{}d seed {}: event count",
        players,
        decks,
        seed
    );
    for (i, (a, b)) in got.iter().zip(want.iter()).enumerate() {
        assert_eq!(a, b, "{}p/{}d seed {}: event {}", players, decks, seed, i);
    }
}

#[test]
fn json_matches_the_python_recording() {
    check(
        4,
        1,
        3,
        include_str!("data/events_4p1d_seed3.ndjson"),
    );
    check(
        2,
        1,
        0,
        include_str!("data/events_2p1d_seed0.ndjson"),
    );
    check(
        5,
        1,
        11,
        include_str!("data/events_5p1d_seed11.ndjson"),
    );
}

fn check_blackjack(seats: u32, decks: u32, rounds: u32, strategies: &[&str], seed: u64, want: &str) {
    use ludicrous_core::blackjack::{BlackjackGame, Config};
    let strategies = Config::strategies_from_names(strategies.iter().copied()).unwrap();
    let cfg = Config::new(seats, decks, rounds, strategies);
    let mut g = BlackjackGame::with_sink(
        cfg,
        CPythonRng::seeded(seed),
        seed,
        JsonSink::for_blackjack(seats),
    );
    g.run();
    let got: Vec<&str> = g.sink.out.lines().collect();
    let want: Vec<&str> = want.lines().collect();
    assert_eq!(got.len(), want.len(), "{}s/{}d seed {}: event count", seats, decks, seed);
    for (i, (a, b)) in got.iter().zip(want.iter()).enumerate() {
        assert_eq!(a, b, "{}s/{}d seed {}: event {}", seats, decks, seed, i);
    }
}

/// Between them the four sessions hold every edge the generator checks
/// (`BJ_EDGES` in `oracle/gen_event_fixture.py`): a dealer blackjack with a
/// natural pushing, a split to 4 hands, split aces, a double after a split,
/// a mid-round refill and the whole rebuild after it, a hand stopped for no
/// card, a round where every hand busts and the dealer never reveals, and a
/// dealer standing on a soft 17.
#[test]
fn blackjack_json_matches_the_python_recording() {
    check_blackjack(
        3,
        1,
        30,
        &["basic", "never-bust", "hit-below-15", "hit-below-16", "hit-below-17"],
        1,
        include_str!("data/events_bj_3s1d30r_seed1.ndjson"),
    );
    check_blackjack(
        12,
        1,
        6,
        &["basic", "hit-below-17"],
        10,
        include_str!("data/events_bj_12s1d6r_seed10.ndjson"),
    );
    // Round 16 takes all 52 cards: two seats' hands stand and the dealer
    // stops drawing for no card.
    check_blackjack(
        12,
        1,
        16,
        &["basic"],
        6233,
        include_str!("data/events_bj_12s1d16r_seed6233.ndjson"),
    );
    check_blackjack(
        2,
        1,
        10,
        &["hit-below-17", "basic"],
        22,
        include_str!("data/events_bj_2s1d10r_seed22.ndjson"),
    );
}
