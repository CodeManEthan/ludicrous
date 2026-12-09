//! `lud-batch --game blackjack`: the binary's rows are the core's games, in
//! game order, on any thread count, and its refusals are the engine's.
use std::process::{Command, Output};

use ludicrous_core::blackjack::{simulate, Config, Strategy};

fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_lud-batch"))
        .args(args)
        .output()
        .expect("lud-batch runs")
}

fn half(h: i64) -> String {
    let sign = if h < 0 { "-" } else { "" };
    let a = h.unsigned_abs();
    format!("{sign}{}.{}", a / 2, if a % 2 == 1 { 5 } else { 0 })
}

/// The row `engine/batch.py::_run_one_blackjack` writes, from the core's
/// summary of the same session.
fn expected_row(cfg: &Config, seed: u64) -> String {
    let sm = simulate(cfg.clone(), seed);
    let banks: Vec<i64> = sm.seats.iter().map(|s| s.bankroll_half).collect();
    let per = sm
        .per_strategy
        .iter()
        .map(|t| {
            format!(
                "\"{}\": {{\"hands\": {}, \"net\": {}, \"wins\": 0}}",
                t.name,
                t.hands,
                half(t.net_half)
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "{{\"seed\": {seed}, \"net\": {}, \"per_strategy\": {{{per}}}, \"best_seat\": {}, \
         \"worst_seat\": {}}}",
        half(banks.iter().sum()),
        half(*banks.iter().max().unwrap()),
        half(*banks.iter().min().unwrap())
    )
}

fn result_line(out: &Output) -> String {
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stdout));
    let stdout = String::from_utf8(out.stdout.clone()).unwrap();
    let lines: Vec<&str> = stdout.lines().collect();
    for line in &lines[..lines.len() - 1] {
        assert!(line.starts_with("{\"progress\": {\"done\": "), "{line}");
    }
    lines.last().unwrap().to_string()
}

#[test]
fn rows_are_the_core_games_in_game_order_on_any_thread_count() {
    let names = ["basic", "never-bust", "hit-below-17", "basic"];
    let strategies: Vec<Strategy> = names.iter().map(|n| Strategy::from_name(n).unwrap()).collect();
    // The smallest shoes refill mid-round; 1,000 seats on 77 decks is the
    // widest table the page allows on its smallest shoe.
    for (seats, decks, rounds, games, base) in
        [(12u32, 1u32, 60u32, 9u64, 0u64), (5, 6, 100, 7, 4_294_967_290), (1000, 77, 3, 3, 11),
         (4, 2, 20, 5, u64::MAX - 1)]
    {
        let cfg = Config::new(seats, decks, rounds, strategies.clone());
        // Past u64::MAX the seeds wrap to 0, and the rows stay in game order.
        let rows: Vec<String> =
            (0..games).map(|i| expected_row(&cfg, base.wrapping_add(i))).collect();
        for threads in [1, 3] {
            let out = run(&[
                "--game", "blackjack", "--seats", &seats.to_string(), "--decks",
                &decks.to_string(), "--rounds", &rounds.to_string(), "--games",
                &games.to_string(), "--seed", &base.to_string(), "--strategies",
                &names.join(","), "--threads", &threads.to_string(),
            ]);
            assert_eq!(
                result_line(&out),
                format!("{{\"result\": {{\"games\": [{}], \"threads\": {threads}}}}}", rows.join(", ")),
                "{seats} seats, {decks} decks, {threads} threads"
            );
        }
    }
}

#[test]
fn no_strategies_means_basic() {
    let out = run(&["--game", "blackjack", "--seats", "2", "--decks", "1", "--rounds", "4",
        "--games", "1", "--seed", "3", "--threads", "1"]);
    let cfg = Config::new(2, 1, 4, vec![Strategy::from_name("basic").unwrap()]);
    assert_eq!(
        result_line(&out),
        format!("{{\"result\": {{\"games\": [{}], \"threads\": 1}}}}", expected_row(&cfg, 3))
    );
}

#[test]
fn refusals_are_the_engine_messages_in_its_order() {
    for (args, msg) in [
        (vec!["--seats", "0", "--decks", "1", "--rounds", "5", "--strategies", "nope"],
            "Blackjack needs at least 1 seat"),
        (vec!["--seats", "3", "--decks", "0", "--rounds", "5"], "Blackjack needs at least 1 deck"),
        (vec!["--seats", "3", "--decks", "1", "--rounds", "0"], "Blackjack needs at least 1 round"),
        (vec!["--seats", "1000", "--decks", "76", "--rounds", "5", "--strategies", "nope"],
            "76 deck(s) is not enough shoe for 1000 seats"),
        (vec!["--seats", "3", "--decks", "1", "--rounds", "5", "--strategies", "basic,nope"],
            "unknown strategy 'nope' (available: basic, never-bust, hit-below-15, hit-below-16, hit-below-17)"),
    ] {
        let mut argv = vec!["--game", "blackjack", "--games", "2"];
        argv.extend(args);
        let out = run(&argv);
        assert_eq!(out.status.code(), Some(2));
        assert_eq!(String::from_utf8(out.stdout).unwrap(), format!("{{\"error\": \"{msg}\"}}\n"));
    }
    let out = run(&["--game", "blackjack", "--players", "3", "--decks", "1", "--rounds", "5",
        "--games", "1"]);
    assert_eq!(String::from_utf8(out.stdout).unwrap(), "{\"error\": \"--seats is required\"}\n");
}

#[test]
fn war_keeps_its_argv_and_result() {
    let out = run(&["--players", "4", "--decks", "1", "--games", "3", "--seed", "5",
        "--max-rounds", "0", "--threads", "2"]);
    let line = result_line(&out);
    assert!(line.starts_with("{\"result\": {\"game\": \"war\", \"engine\": \"v2\", \"config\": \
        {\"players\": 4, \"decks\": 1, \"games\": 3, \"base_seed\": 5, \"total_cards\": 52, \
        \"max_rounds\": 0}, \"elapsed\": "), "{line}");
    assert!(line.contains("\"threads\": 2, \"aggregate\": {\"games\": 3,"), "{line}");
}
