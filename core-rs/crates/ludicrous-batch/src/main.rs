//! `lud-batch`: the native batch runner behind `server.py`, for War and
//! Blackjack.
//!
//!     lud-batch --players P --decks D --games N --seed S [--max-rounds M] [--threads T]
//!     lud-batch --game blackjack --players SEATS --decks D --rounds R --games N
//!               --strategies basic,never-bust --seed S [--threads T]
//!
//! Writes newline-delimited JSON to stdout: throttled
//! `{"progress": {"done", "total"}}` lines while the games run, then exactly
//! one `{"result": ...}` line in the shape `engine/batch.py` produces
//! (`summarize_batch` for War, `summarize_blackjack_batch` for Blackjack)
//! plus the per-game rows -- so `run_batch_api` returns the same JSON whether
//! the batch ran here or in the Python pool. Errors are one `{"error": ...}`
//! line and a non-zero exit.
//!
//! Seeds are the v2 namespace (xoshiro256**), the same as the browser engine,
//! so a row's seed replays as the same game in the single-game view.
//! `--max-rounds 0` means no cap (War only; a Blackjack session is always
//! `--rounds` long).
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use ludicrous_core::blackjack::{self, BlackjackGame};
use ludicrous_core::war::{Config, WarGame};
use ludicrous_core::Xoshiro256ss;

#[derive(Clone, Copy)]
struct Row {
    seed: u64,
    completed: bool,
    rounds: u32,
    winner: Option<u32>,
    wars: u64,
    deepest_war: u32,
    biggest_pot: u32,
}

fn row_json(r: &Row) -> String {
    format!(
        "{{\"seed\": {}, \"completed\": {}, \"rounds\": {}, \"winner\": {}, \"wars\": {}, \
         \"deepest_war\": {}, \"biggest_pot\": {}}}",
        r.seed,
        r.completed,
        r.rounds,
        r.winner.map(|w| w.to_string()).unwrap_or_else(|| "null".into()),
        r.wars,
        r.deepest_war,
        r.biggest_pot
    )
}

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn fail(msg: &str) -> ! {
    println!("{{\"error\": {}}}", json_str(msg));
    std::process::exit(2);
}

fn json_str(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Run `games` games across `threads` workers, game i on seed
/// `base_seed + i`, printing progress lines while they run. Rows come back
/// in seed order.
fn run_parallel<T: Send>(
    games: u64,
    base_seed: u64,
    threads: usize,
    play: impl Fn(u64) -> T + Sync,
) -> Vec<(u64, T)> {
    let next = AtomicU64::new(0);
    let done = AtomicU64::new(0);
    let rows: Mutex<Vec<(u64, T)>> = Mutex::new(Vec::with_capacity(games as usize));
    let stdout = Mutex::new(std::io::stdout());

    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= games {
                    break;
                }
                let seed = base_seed + i;
                let row = play(seed);
                rows.lock().unwrap().push((seed, row));
                done.fetch_add(1, Ordering::Relaxed);
            });
        }
        // Progress reporter: one line per ~100 ms while work is in flight. If
        // the reader has gone away the write fails and we stop the batch --
        // nobody is waiting for the result.
        let mut last = 0;
        loop {
            std::thread::sleep(Duration::from_millis(100));
            let d = done.load(Ordering::Relaxed);
            if d != last {
                last = d;
                let mut out = stdout.lock().unwrap();
                if writeln!(out, "{{\"progress\": {{\"done\": {d}, \"total\": {games}}}}}")
                    .and_then(|_| out.flush())
                    .is_err()
                {
                    std::process::exit(3);
                }
            }
            if d >= games {
                break;
            }
        }
    });

    let mut rows = rows.into_inner().unwrap();
    rows.sort_by_key(|r| r.0);
    rows
}

fn print_result(result: &str) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{{\"result\": {result}}}");
    let _ = out.flush();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match arg(&args, "--game").as_deref() {
        None | Some("war") => run_war(&args),
        Some("blackjack") => run_blackjack(&args),
        Some(other) => fail(&format!("unknown game {}", json_str(other))),
    }
}

fn num_arg(args: &[String], name: &str, default: Option<u64>) -> u64 {
    match arg(args, name) {
        Some(v) => v.parse().unwrap_or_else(|_| fail(&format!("{name} must be an integer"))),
        None => default.unwrap_or_else(|| fail(&format!("{name} is required"))),
    }
}

fn threads_arg(args: &[String]) -> usize {
    num_arg(
        args,
        "--threads",
        Some(std::thread::available_parallelism().map(|n| n.get() as u64).unwrap_or(4)),
    )
    .max(1) as usize
}

fn run_war(args: &[String]) {
    let num = |name: &str, default: Option<u64>| num_arg(args, name, default);
    let players = num("--players", None) as u32;
    let decks = num("--decks", None) as u32;
    let games = num("--games", None);
    let base_seed = num("--seed", Some(0));
    let max_rounds = num("--max-rounds", Some(0));
    let threads = threads_arg(args);
    if games < 1 {
        fail("--games must be at least 1");
    }

    let cfg = Config {
        num_players: players,
        num_decks: decks,
        max_rounds: if max_rounds == 0 { u64::MAX } else { max_rounds },
    };
    if let Err(e) = cfg.validate() {
        fail(e);
    }

    let started = Instant::now();
    let rows: Vec<Row> = run_parallel(games, base_seed, threads, |seed| {
        let mut g = WarGame::new(cfg, Xoshiro256ss::from_seed(seed), seed);
        g.run();
        let sm = g.summary();
        Row {
            seed,
            completed: sm.completed,
            rounds: sm.rounds,
            winner: sm.winner,
            wars: sm.wars,
            deepest_war: sm.deepest_war,
            biggest_pot: sm.biggest_pot,
        }
    })
    .into_iter()
    .map(|(_, r)| r)
    .collect();
    let elapsed = started.elapsed().as_secs_f64();

    // ---- summarize_batch, faithfully
    let finished: Vec<&Row> = rows.iter().filter(|r| r.completed).collect();
    let source: Vec<&Row> = if finished.is_empty() { rows.iter().collect() } else { finished.clone() };
    let mut rs: Vec<f64> = source.iter().map(|r| r.rounds as f64).collect();
    rs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = rs.len() as f64;
    let mean = rs.iter().sum::<f64>() / n;
    let median = if rs.len() % 2 == 1 {
        rs[rs.len() / 2]
    } else {
        (rs[rs.len() / 2 - 1] + rs[rs.len() / 2]) / 2.0
    };
    let stdev = if rs.len() > 1 {
        (rs.iter().map(|x| (x - mean) * (x - mean)).sum::<f64>() / (n - 1.0)).sqrt()
    } else {
        0.0
    };
    let mean_wars = source.iter().map(|r| r.wars as f64).sum::<f64>() / n;
    let deepest = rows.iter().map(|r| r.deepest_war).max().unwrap_or(0);
    let biggest = rows.iter().map(|r| r.biggest_pot).max().unwrap_or(0);
    let mut wins: Vec<(u32, u64)> = Vec::new();
    for r in &rows {
        if let Some(w) = r.winner {
            match wins.iter_mut().find(|(seat, _)| *seat == w) {
                Some(e) => e.1 += 1,
                None => wins.push((w, 1)),
            }
        }
    }
    let mut by_rounds: Vec<&Row> = rows.iter().collect();
    by_rounds.sort_by_key(|r| (r.rounds, r.seed));
    let shortest: Vec<String> = by_rounds.iter().take(5).map(|r| row_json(r)).collect();
    let longest: Vec<String> = by_rounds.iter().rev().take(5).map(|r| row_json(r)).collect();
    let wins_json = wins
        .iter()
        .map(|(seat, c)| format!("\"{seat}\": {c}"))
        .collect::<Vec<_>>()
        .join(", ");

    let result = format!(
        "{{\"game\": \"war\", \"engine\": \"v2\", \"config\": {{\"players\": {players}, \
         \"decks\": {decks}, \"games\": {games}, \"base_seed\": {base_seed}, \"total_cards\": {}, \
         \"max_rounds\": {max_rounds}}}, \"elapsed\": {elapsed:.6}, \"threads\": {threads}, \
         \"aggregate\": {{\"games\": {}, \"completed\": {}, \"unfinished\": {}, \
         \"rounds\": {{\"min\": {}, \"max\": {}, \"mean\": {mean:.3}, \"median\": {median:.1}, \"stdev\": {stdev:.3}}}, \
         \"mean_wars\": {mean_wars:.3}, \"deepest_war\": {deepest}, \"biggest_pot\": {biggest}, \
         \"wins_by_seat\": {{{wins_json}}}, \"shortest\": [{}], \"longest\": [{}]}}, \
         \"games\": [{}]}}",
        decks * 52,
        rows.len(),
        finished.len(),
        rows.len() - finished.len(),
        rs.first().map(|x| *x as u64).unwrap_or(0),
        rs.last().map(|x| *x as u64).unwrap_or(0),
        shortest.join(", "),
        longest.join(", "),
        rows.iter().map(row_json).collect::<Vec<_>>().join(", "),
    );
    print_result(&result);
}

// ------------------------------------------------------------- blackjack

/// One session's row: `engine/batch.py::_run_one_blackjack`.
struct BjRow {
    seed: u64,
    net_half: i64,
    /// (name, hands, net) per strategy, in table order.
    per_strategy: Vec<(&'static str, u64, i64)>,
    best_half: i64,
    worst_half: i64,
}

/// A half-unit amount as Python writes the float: `-3.5`, `12.0`.
fn half(h: i64) -> String {
    let mut s = String::new();
    ludicrous_core::events::push_half_units(&mut s, h);
    s
}

fn bj_row_json(r: &BjRow) -> String {
    let per = r
        .per_strategy
        .iter()
        .map(|(name, hands, net)| {
            format!("\"{name}\": {{\"hands\": {hands}, \"net\": {}, \"wins\": 0}}", half(*net))
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "{{\"seed\": {}, \"net\": {}, \"per_strategy\": {{{per}}}, \"best_seat\": {}, \
         \"worst_seat\": {}}}",
        r.seed,
        half(r.net_half),
        half(r.best_half),
        half(r.worst_half)
    )
}

/// A float for JSON. Rust's shortest round-trip form, which JSON.parse reads
/// back to the same double Python's repr would.
fn float(x: f64) -> String {
    if x.is_finite() {
        format!("{x:?}")
    } else {
        "null".into()
    }
}

fn run_blackjack(args: &[String]) {
    let num = |name: &str, default: Option<u64>| num_arg(args, name, default);
    let seats = num("--players", None);
    let decks = num("--decks", None);
    let rounds = num("--rounds", None);
    let games = num("--games", None);
    let base_seed = num("--seed", Some(0));
    let threads = threads_arg(args);
    if games < 1 {
        fail("--games must be at least 1");
    }
    if seats > u32::MAX as u64 || decks > u32::MAX as u64 || rounds > u32::MAX as u64 {
        fail("seats, decks and rounds must fit in 32 bits");
    }
    let names_arg = arg(args, "--strategies").unwrap_or_else(|| "basic".into());
    let names: Vec<&str> = names_arg.split(',').filter(|s| !s.is_empty()).collect();
    let strategies = blackjack::Config::strategies_from_names(names.iter().copied())
        .unwrap_or_else(|e| fail(&e));
    let cfg = blackjack::Config::new(seats as u32, decks as u32, rounds as u32, strategies);
    if let Err(e) = cfg.validate() {
        fail(&e);
    }

    let started = Instant::now();
    let rows: Vec<BjRow> = run_parallel(games, base_seed, threads, |seed| {
        let mut g = BlackjackGame::new(cfg.clone(), Xoshiro256ss::from_seed(seed), seed);
        g.run();
        let stats = g.seat_stats();
        BjRow {
            seed,
            net_half: stats.iter().map(|s| s.bankroll_half).sum(),
            per_strategy: g
                .per_strategy()
                .into_iter()
                .map(|t| (t.name, t.hands, t.net_half))
                .collect(),
            best_half: stats.iter().map(|s| s.bankroll_half).max().unwrap_or(0),
            worst_half: stats.iter().map(|s| s.bankroll_half).min().unwrap_or(0),
        }
    })
    .into_iter()
    .map(|(_, r)| r)
    .collect();
    let elapsed = started.elapsed().as_secs_f64();

    // ---- summarize_blackjack_batch, faithfully
    let mut per: Vec<(&'static str, u64, i64)> = Vec::new();
    for r in &rows {
        for &(name, hands, net) in &r.per_strategy {
            match per.iter_mut().find(|e| e.0 == name) {
                Some(e) => {
                    e.1 += hands;
                    e.2 += net;
                }
                None => per.push((name, hands, net)),
            }
        }
    }
    let ev = |hands: u64, net_half: i64| -> f64 {
        if hands == 0 {
            0.0
        } else {
            (net_half as f64 / 2.0) / hands as f64
        }
    };
    let per_json = per
        .iter()
        .map(|&(name, hands, net)| {
            format!(
                "\"{name}\": {{\"hands\": {hands}, \"net\": {}, \"ev\": {}}}",
                half(net),
                float(ev(hands, net))
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    let total_hands: u64 = per.iter().map(|e| e.1).sum();
    let total_net: i64 = per.iter().map(|e| e.2).sum();
    let nets: Vec<f64> = rows.iter().map(|r| r.net_half as f64 / 2.0).collect();
    let n = nets.len() as f64;
    let mean = nets.iter().sum::<f64>() / n;
    let stdev = if nets.len() > 1 {
        (nets.iter().map(|x| (x - mean) * (x - mean)).sum::<f64>() / (n - 1.0)).sqrt()
    } else {
        0.0
    };
    // Python's sorted() is stable: equal nets stay in seed order.
    let mut by_net: Vec<&BjRow> = rows.iter().collect();
    by_net.sort_by_key(|r| r.net_half);
    let worst: Vec<String> = by_net.iter().take(5).map(|r| bj_row_json(r)).collect();
    let k = by_net.len().saturating_sub(5);
    let best: Vec<String> = by_net[k..].iter().rev().map(|r| bj_row_json(r)).collect();
    let strategies_json = names
        .iter()
        .map(|s| json_str(s))
        .collect::<Vec<_>>()
        .join(", ");

    let result = format!(
        "{{\"game\": \"blackjack\", \"engine\": \"v2\", \"config\": {{\"players\": {seats}, \
         \"decks\": {decks}, \"rounds\": {rounds}, \"games\": {games}, \
         \"strategies\": [{strategies_json}], \"base_seed\": {base_seed}}}, \
         \"elapsed\": {elapsed:.6}, \"threads\": {threads}, \
         \"aggregate\": {{\"games\": {}, \"hands\": {total_hands}, \"net\": {}, \"ev\": {}, \
         \"per_strategy\": {{{per_json}}}, \
         \"session_net\": {{\"min\": {}, \"max\": {}, \"mean\": {}, \"stdev\": {}}}, \
         \"worst\": [{}], \"best\": [{}]}}, \"games\": [{}]}}",
        rows.len(),
        half(total_net),
        float(ev(total_hands, total_net)),
        half(rows.iter().map(|r| r.net_half).min().unwrap_or(0)),
        half(rows.iter().map(|r| r.net_half).max().unwrap_or(0)),
        float(mean),
        float(stdev),
        worst.join(", "),
        best.join(", "),
        rows.iter().map(bj_row_json).collect::<Vec<_>>().join(", "),
    );
    print_result(&result);
}
