//! A handful of v2 Blackjack games, pinned.
//!
//! A v2 link promises that the same game replays later, so a change that
//! alters any v2 game must fail a test. This file holds each pinned game's
//! summary (every seat's bankroll and tallies, per strategy totals,
//! standings and winner, null for the tied game) and the round views of its first, a middle and its
//! last round, exactly as the browser's prepared game returns them. A
//! 1,000-seat game's summary and views are pinned by length and a 64-bit
//! FNV-1a digest instead of in full: written out they would be over half a
//! megabyte.
//! `tests/test_blackjack_wasm.py` holds the same views to the Python engine
//! run on the v2 random source, through the page's own event-log reader.
//!
//! To regenerate after an intentional change to the v2 namespace (which
//! changes the game every v2 link names):
//!
//!     LUDICROUS_REGEN_PINS=1 cargo test -p ludicrous-wasm --test blackjack_pins
//!
//! The regeneration run rewrites the file and then fails; rerun without it.

use ludicrous_wasm::blackjack_prepare;
use std::path::PathBuf;

const PINS: &str = "tests/data/blackjack_v2_pins.txt";
const REGEN_ENV: &str = "LUDICROUS_REGEN_PINS";

/// (seats, decks, rounds, strategies, seed)
const GAMES: &[(u32, u32, u32, &str, u64)] = &[
    // An everyday table, every strategy.
    (5, 6, 100, "basic,never-bust,hit-below-15,hit-below-16,hit-below-17", 1),
    // The most one deck seats: the shoe refills mid-round and the next
    // round rebuilds it.
    (12, 1, 60, "basic", 6233),
    // A wide table on a tight shoe.
    (200, 16, 12, "basic,hit-below-17", 2),
    // 1,000 seats on 77 decks, the smallest legal shoe.
    (1000, 77, 6, "hit-below-17,basic,basic", 5),
    // A tie: seats 2, 3 and 4 share the top bankroll, so no seat wins.
    (4, 2, 20, "basic,hit-below-17", 92),
];

/// Tables wider than this are pinned by digest.
const IN_FULL_UP_TO: u32 = 200;

fn fnv1a64(text: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in text.as_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// The JSON itself, or `fnv1a64:<hex> bytes:<n>` for a wide table.
fn pinned(json: &str, seats: u32) -> String {
    if seats <= IN_FULL_UP_TO {
        json.to_string()
    } else {
        format!("fnv1a64:{:016x} bytes:{}", fnv1a64(json), json.len())
    }
}

fn pins_text() -> String {
    let mut out = String::from(
        "# v2 Blackjack games pinned by core-rs/crates/ludicrous-wasm/tests/blackjack_pins.rs.\n\
         # game: seats decks rounds strategies seed; then the summary JSON and the round\n\
         # views of the first, a middle and the last round. Over 200 seats each is\n\
         # pinned by its 64-bit FNV-1a digest and length.\n",
    );
    for &(seats, decks, rounds, strategies, seed) in GAMES {
        let sample: Vec<u32> = vec![0, rounds];
        let mut p = blackjack_prepare(seats, decks, rounds, strategies, seed as f64, sample)
            .expect("a pinned game's config is valid");
        out.push_str(&format!(
            "game {seats} {decks} {rounds} {strategies} {seed}\n"
        ));
        out.push_str(&format!("summary {}\n", pinned(&p.summary_json(), seats)));
        for r in [1, rounds.div_ceil(2), rounds] {
            out.push_str(&format!("round {r} {}\n", pinned(&p.round_view(r), seats)));
        }
    }
    out
}

#[test]
fn pinned_v2_games_do_not_drift() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(PINS);
    let got = pins_text();
    if std::env::var(REGEN_ENV).is_ok_and(|v| !v.is_empty() && v != "0") {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &got).unwrap();
        panic!("{REGEN_ENV} is set: rewrote {PINS}; unset it and rerun to confirm it passes");
    }
    let want = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("can't read {PINS}: {e}; regenerate with {REGEN_ENV}=1"));
    for (i, (g, w)) in got.lines().zip(want.lines()).enumerate() {
        let head: String = w.chars().take(40).collect();
        assert!(
            g == w,
            "{PINS} line {}: a pinned v2 game changed ({head}...). Every v2 link to it now \
             plays a different game. If that is intended, regenerate with {REGEN_ENV}=1.",
            i + 1
        );
    }
    assert_eq!(got.lines().count(), want.lines().count(), "{PINS}: line count");
}

#[test]
fn a_pinned_game_ends_tied_with_no_winner() {
    let p = blackjack_prepare(4, 2, 20, "basic,hit-below-17", 92.0, vec![0, 20])
        .expect("the tied game's config is valid");
    let summary = p.summary_json();
    assert!(summary.contains("\"completed\": true"), "{summary}");
    assert!(
        summary.contains("\"winner\": null, \"winner_name\": null"),
        "{summary}"
    );
    // Seats 2, 3 and 4 share the top bankroll; seat 1 is below it.
    let bankroll = |seat: u32| -> &str {
        let at = summary
            .find(&format!("\"{seat}\": {{\"name\""))
            .expect("the seat is in the summary");
        let rest = &summary[at..];
        let from = rest.find("\"bankroll\": ").unwrap() + "\"bankroll\": ".len();
        let len = rest[from..].find(',').unwrap();
        &rest[from..from + len]
    };
    assert_eq!(
        [bankroll(1), bankroll(2), bankroll(3), bankroll(4)],
        ["-1.0", "3.0", "3.0", "3.0"]
    );
}
