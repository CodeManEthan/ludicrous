//! A Blackjack session cut into pieces plays the same as one run.
//!
//! The browser's seek path keeps checkpoints and replays from the nearest
//! one, so a checkpoint taken between any two rounds must carry everything
//! that decides the rest of the session: the random state, the shoe (which a
//! checkpoint regenerates from one whole shuffle), whether a rebuild is due
//! after a refill, and every tally. These tests compare the full event log,
//! not just the summary.

use ludicrous_core::blackjack::{simulate, BlackjackGame, Config, Strategy};
use ludicrous_core::rng::GameRng;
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

/// Play `cut` rounds, checkpoint, restore onto a fresh sink and play the
/// rest; the two halves must make the whole log, and the restored game must
/// end as the original does. Returns whether the checkpoint had a rebuild
/// due.
fn resume_from_checkpoint<R: GameRng>(
    c: &Config,
    make_rng: &dyn Fn() -> R,
    seed: u64,
    cut: u32,
    whole: &str,
) -> bool {
    let seats = c.num_seats;
    let mut g =
        BlackjackGame::with_sink(c.clone(), make_rng(), seed, JsonSink::for_blackjack(seats));
    if cut > 0 {
        g.advance(cut);
    }
    let head = std::mem::take(&mut g.sink.out);
    let cp = g.checkpoint();
    let mut resumed =
        BlackjackGame::from_checkpoint(c.clone(), seed, &cp, JsonSink::for_blackjack(seats));
    if !cp.rebuild_due {
        assert_eq!(resumed.shoe_len(), g.shoe_len(), "cut at {}: shoe length", cut);
    }
    resumed.run();
    assert!(
        format!("{}{}", head, resumed.sink.out) == whole,
        "{} seats / {} decks seed {} cut at {}: the log differs",
        seats,
        c.num_decks,
        seed,
        cut
    );
    g.run();
    assert_eq!(resumed.summary(), g.summary(), "cut at {}: summary", cut);
    cp.rebuild_due
}

#[test]
fn a_checkpoint_at_every_round_replays_the_rest_of_the_session() {
    // The smallest legal shoes, where about a third of the rounds refill,
    // so many checkpoints fall right after a refill with a rebuild due.
    let mut due = 0;
    for &(seats, decks, rounds, seed) in &[(12u32, 1u32, 60u32, 9u64), (6, 1, 60, 4), (25, 2, 30, 1)] {
        let c = cfg(seats, decks, rounds);
        let whole = log(seats, decks, rounds, seed);
        for cut in 0..=rounds {
            if resume_from_checkpoint(&c, &|| Xoshiro256ss::from_seed(seed), seed, cut, &whole) {
                due += 1;
            }
        }
    }
    assert!(due > 10, "too few checkpoints with a rebuild due: {}", due);
}

#[test]
fn a_checkpoint_at_1000_seats_replays_the_rest_of_the_session() {
    let (seats, decks, rounds, seed) = (1000u32, 77u32, 12u32, 3u64);
    let c = cfg(seats, decks, rounds);
    let whole = log(seats, decks, rounds, seed);
    let mut due = 0;
    for cut in [0u32, 1, 2, 3, 5, 6, 7, 9, 11, 12] {
        if resume_from_checkpoint(&c, &|| Xoshiro256ss::from_seed(seed), seed, cut, &whole) {
            due += 1;
        }
    }
    assert!(due > 0, "no checkpoint with a rebuild due");
}

#[cfg(feature = "cpython-rng")]
#[test]
fn a_checkpoint_on_the_cpython_source_replays_the_rest() {
    use ludicrous_core::mt19937::CPythonRng;
    // The session where round 16 takes every card and hands stop for no card.
    let c = Config::new(12, 1, 20, vec![Strategy::Basic]);
    let mut g =
        BlackjackGame::with_sink(c.clone(), CPythonRng::seeded(6233), 6233, JsonSink::for_blackjack(12));
    g.run();
    let whole = g.sink.out;
    for cut in 0..=20 {
        resume_from_checkpoint(&c, &|| CPythonRng::seeded(6233), 6233, cut, &whole);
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

/// The first seed from 0 whose session ends with two or more seats sharing
/// the highest bankroll.
fn first_tied_seed(c: &Config) -> u64 {
    (0u64..1000)
        .find(|&seed| {
            let s = simulate(c.clone(), seed);
            let top = s.seats.iter().map(|x| x.bankroll_half).max().unwrap();
            s.seats.iter().filter(|x| x.bankroll_half == top).count() > 1
        })
        .expect("a tied session in the first 1,000 seeds")
}

#[test]
fn one_top_seat_wins_and_seats_sharing_the_top_tie() {
    let (mut ties, mut wins) = (0, 0);
    for seed in 0..60u64 {
        let s = simulate(cfg(3, 1, 5), seed);
        assert!(s.completed);
        let top = s.seats.iter().map(|x| x.bankroll_half).max().unwrap();
        let leaders: Vec<u32> = (0..s.seats.len())
            .filter(|&i| s.seats[i].bankroll_half == top)
            .map(|i| i as u32 + 1)
            .collect();
        if leaders.len() > 1 {
            ties += 1;
            assert_eq!(s.winner, None, "seed {}: a tie names no winner", seed);
        } else {
            wins += 1;
            assert_eq!(s.winner, Some(leaders[0]), "seed {}", seed);
        }
        // standings stay an order: highest first, equal bankrolls by seat id
        assert_eq!(s.standings[0], leaders[0], "seed {}", seed);
    }
    assert!(ties > 0 && wins > 0, "ties {} wins {}", ties, wins);
}

#[test]
fn a_one_seat_game_always_has_a_winner() {
    for seed in 0..30u64 {
        assert_eq!(simulate(cfg(1, 1, 3), seed).winner, Some(1), "seed {}", seed);
    }
}

#[test]
fn a_tied_game_ends_with_a_null_winner_and_keeps_it_through_a_checkpoint() {
    let (seats, decks, rounds) = (3u32, 1u32, 5u32);
    let c = cfg(seats, decks, rounds);
    let seed = first_tied_seed(&c);
    let whole = log(seats, decks, rounds, seed);
    assert!(
        whole.ends_with("\"winner\": null, \"total_rounds\": 5, \"type\": \"GameOver\"}\n"),
        "{}",
        whole.lines().last().unwrap()
    );
    for cut in 0..=rounds {
        resume_from_checkpoint(&c, &|| Xoshiro256ss::from_seed(seed), seed, cut, &whole);
    }
    // A checkpoint of the finished game restores it finished, with no winner.
    let mut g = BlackjackGame::new(c.clone(), Xoshiro256ss::from_seed(seed), seed);
    g.run();
    let cp = g.checkpoint();
    assert!(cp.is_over);
    assert_eq!(cp.winner, None);
    let back = BlackjackGame::from_checkpoint(c, seed, &cp, NullSink);
    assert!(back.is_over());
    assert_eq!(back.summary().winner, None);
    assert_eq!(back.summary(), g.summary());
}
