#!/usr/bin/env python3
"""Web server for Ludicrous.

Serves the browser UI from web/, card images from cards/, and three API
endpoints. Each takes a JSON body; "game" is "war" (the default) or
"blackjack".

    POST /api/simulate       one game, e.g.
                             {"players": 6, "decks": 3, "seed": 42, "names": "random"}
    POST /api/batch          many games, e.g. {"players": 4, "decks": 1, "games": 1000}
    POST /api/batch/stream   the same batch with live progress, as
                             newline-delimited JSON (see Handler.stream_batch)

/api/simulate returns a game recording. Small games return mode "full" (every
event, for card-by-card playback). Games whose event log exceeds
FULL_EVENT_BUDGET return mode "condensed" (chart timeline + milestones only)
to keep the payload browser-sized. Single games here run on the Python
engine: War up to 200 players and 200 decks, Blackjack up to 200 seats and
200 decks. The page plays larger games of both in the browser on the Rust
core.

Batches of both games run on the native Rust runner (bin/lud-batch) when it
is present, with the Python engine as the fallback. Standard library only, no
dependencies.

Run:  python3 server.py  [--port 8000]
"""
import argparse
import gzip
import json
import math
import os
import random
import subprocess
import sys
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from engine import (
    BlackjackGame,
    WarGame,
    run_batch,
    run_blackjack_batch,
    summarize_batch,
    summarize_blackjack_batch,
)
from engine import events as ev
from engine.batch import BatchCancelled
from random_names import random_300_first_names

ROOT = Path(__file__).parent
WEB_DIR = ROOT / "web"
CARDS_DIR = ROOT / "cards"

# The Python engine paths (single games played on the server, and the batch
# fallback when the native runner is missing) keep the old limits: Python at
# 1000 players and 1000 decks is hours per request. The native batch runner
# and the browser engine take the larger caps, for both games (Blackjack's
# seats count against MAX_PLAYERS).
PY_MAX_PLAYERS = 200
PY_MAX_DECKS = 200
MAX_PLAYERS = 1000
MAX_DECKS = 1000
DEFAULT_MAX_ROUNDS = 1_000_000  # what a pre-uncapped link meant when it said nothing
MAX_ROUNDS_CEILING = 20_000_000  # Python-run War games stop here even when asked for no cap
NATIVE_BATCH = ROOT / "bin" / "lud-batch"
ROUNDS_GRID = WEB_DIR / "rounds-grid.json"
BATCH_ROUND_BUDGET = 5_000_000_000  # games x typical rounds; a few seconds native here
MAX_BJ_ROUNDS = 10_000
# Blackjack batches on the Python fallback run on the process pool, about
# 625k hands a second on the live host, so this is roughly 16 s of every
# core. A request for more (seats x rounds x games) is refused before any
# work starts.
BJ_HAND_BUDGET = 10_000_000
# Blackjack batches on the native runner may cost the live host what the
# Python budget does, about 16 s of every core. Measured on a 16-thread
# laptop at 10 seats, 6 decks, every strategy: the Python pool dealt 1.01M
# hands a second there (1.62 times the live host's 625k) and the native
# runner 52M, so the live host's native runner deals about 32M a second and
# 16 s of it is about 515M hands, rounded down here. web/app.js checks the
# same number before sending.
BJ_NATIVE_HAND_BUDGET = 500_000_000
MAX_BATCH_GAMES = 10_000
FULL_EVENT_BUDGET = 250_000  # events; ~25 MB of JSON is the ceiling for playback mode
CHART_POINTS = 1200
GZIP_LEVEL = 6  # event JSON is highly repetitive: ~16x smaller, and level 6
                # costs far less than shipping the extra megabytes


def accepts_gzip(header: str | None) -> bool:
    """True if an Accept-Encoding header asks for gzip (and not with q=0)."""
    for part in (header or "").split(","):
        token, _, params = part.strip().partition(";")
        if token.strip().lower() not in ("gzip", "*"):
            continue
        for param in params.split(";"):
            key, _, value = param.partition("=")
            if key.strip().lower() == "q":
                try:
                    if float(value.strip()) == 0:
                        return False
                except ValueError:
                    pass
        return True
    return False


def make_names(num_players: int, mode: str, rng: random.Random) -> list[str] | None:
    if mode != "random":
        return None
    pool = random_300_first_names()
    rng.shuffle(pool)
    return [
        pool[i % len(pool)] if i < len(pool) else f"{pool[i % len(pool)]} {i // len(pool) + 1}"
        for i in range(num_players)
    ]


# Every round through here is a chart sample, then 2% steps until the uniform
# series is at least that fine. The opening of a big game is a few hundred
# rounds that playback spends real seconds on, and a uniform series puts them
# all in one pixel. Mirrored in web/app.js (chartSampleRounds) and the wasm
# prepare pass (DENSE_ROUNDS / GEO_DIVISOR in prepared.rs).
CHART_DENSE_ROUNDS = 200
CHART_GEO_DIVISOR = 50


def chart_sample_rounds(total_rounds: int) -> list[int]:
    num_samples = min(total_rounds, CHART_POINTS)
    rounds = {round(i * total_rounds / num_samples) for i in range(num_samples + 1)}
    r = 0
    while r < total_rounds:
        r = r + 1 if r < CHART_DENSE_ROUNDS else r + max(1, r // CHART_GEO_DIVISOR)
        rounds.add(min(r, total_rounds))
    return sorted(rounds)


def build_chart(counts_series: dict[int, list[int]], total_rounds: int) -> dict:
    """Downsample per-round card counts to CHART_POINTS uniform samples per
    player plus a dense opening (see chart_sample_rounds).

    counts_series[pid][r] is the player's count after round r (index 0 = deal);
    the list simply ends once the player is eliminated.
    """
    sample_rounds = chart_sample_rounds(total_rounds)
    series = {
        pid: [counts[r] if r < len(counts) else None for r in sample_rounds]
        for pid, counts in counts_series.items()
    }
    return {"rounds": sample_rounds, "series": series}


def run_blackjack_simulation(config: dict) -> dict:
    seats = int(config.get("players", 4))
    decks = int(config.get("decks", 6))
    rounds = int(config.get("rounds", 100))
    strategies = config.get("strategies") or ["basic"]
    seed = config.get("seed")
    seed = int(seed) if seed not in (None, "") else random.randrange(1_000_000_000)
    if not 1 <= seats <= PY_MAX_PLAYERS:
        raise ValueError(f"the server engine takes 1 to {PY_MAX_PLAYERS} seats "
                         f"(the in-browser engine goes to {MAX_PLAYERS})")
    if not 1 <= decks <= PY_MAX_DECKS:
        raise ValueError(f"the server engine takes 1 to {PY_MAX_DECKS} decks "
                         f"(the in-browser engine goes to {MAX_DECKS})")
    if not 1 <= rounds <= MAX_BJ_ROUNDS:
        raise ValueError(f"rounds must be between 1 and {MAX_BJ_ROUNDS}")

    game = BlackjackGame(seats, decks, rounds, strategies=strategies, seed=seed)
    game.start()
    full_events = [e.to_dict() for e in game.events]
    bankroll_series = {sid: [0.0] for sid in game.seats}
    game.events.clear()
    condensed = False

    while not game.is_over:
        round_events = game.play_round()
        for event in round_events:
            if isinstance(event, ev.RoundSettled):
                for sid, bankroll in event.bankrolls.items():
                    bankroll_series[sid].append(bankroll)
        if not condensed:
            full_events.extend(event.to_dict() for event in round_events)
            if len(full_events) > FULL_EVENT_BUDGET:
                condensed = True
                full_events = None
        game.events.clear()

    summary = game.summary()
    response = {
        "game": "blackjack",
        "summary": summary,
        "stats": {
            "hands": seats * rounds,
            "net": round(sum(s.bankroll for s in game.seats.values()), 1),
            "blackjacks": sum(s.blackjacks for s in game.seats.values()),
            "busts": sum(s.busts for s in game.seats.values()),
            "splits": sum(s.splits for s in game.seats.values()),
        },
        "names": {s.id: s.name for s in game.seats.values()},
        "strategies": {s.id: s.strategy_name for s in game.seats.values()},
    }
    if condensed:
        response["mode"] = "condensed"
        response["chart"] = build_chart(bankroll_series, game.round)
    else:
        response["mode"] = "full"
        response["events"] = full_events
    return response


def requested_max_rounds(config: dict) -> int:
    """The cap a request asks for: 0 = none. Absent means the old default,
    so a share link written before caps were optional replays the same game."""
    raw = config.get("max_rounds")
    if raw in (None, ""):
        return DEFAULT_MAX_ROUNDS
    value = int(raw)
    if value < 0:
        raise ValueError("max_rounds must be 0 (no cap) or positive")
    return value


def python_max_rounds(config: dict) -> int:
    """The cap a Python-run War game actually uses: never unlimited."""
    value = requested_max_rounds(config)
    return MAX_ROUNDS_CEILING if value == 0 else min(value, MAX_ROUNDS_CEILING)


_grid_cache: dict | None = None


def _row_median(grid: dict, players: int, decks: int) -> float | None:
    """Median rounds for one players row of the grid at `decks`, the way the
    page's estimateRounds reads a row: from that row's measured points only
    (its lattice cells and its edge cell), interpolated in log space, and
    below the row's first point (its edge) the edge cell itself."""
    points = {}
    for key, (median, *_rest) in grid.get("cells", {}).items():
        p, d = (int(x) for x in key.split(":"))
        if p == players:
            points[d] = median
    edge = grid.get("edges", {}).get(str(players))
    if edge:
        points[edge[0]] = edge[1]
    if not points:
        return None
    axis = sorted(points)
    d = min(max(decks, axis[0]), axis[-1])
    if d in points:
        return points[d]
    for lo, hi in zip(axis, axis[1:]):
        if lo <= d <= hi:
            t = (math.log(d) - math.log(lo)) / (math.log(hi) - math.log(lo))
            return math.exp(math.log(points[lo]) * (1 - t) + math.log(points[hi]) * t)
    return points[axis[0]]


def typical_rounds(players: int, decks: int) -> float | None:
    """Median round count for a War config from web/rounds-grid.json, the
    same table the page's calculator reads. Nearest cell in log space is
    plenty for a work budget, but it must not read below what was measured:
    where the nearest players row has an edge cell (the fewest decks that
    deal everyone a card), the row's own reading counts too, and the larger
    of the two wins. None when the grid is missing."""
    global _grid_cache
    if _grid_cache is None:
        try:
            _grid_cache = json.loads(ROUNDS_GRID.read_text())
        except (OSError, ValueError):
            _grid_cache = {}
    cells = _grid_cache.get("cells")
    if not cells:
        return None
    best, best_d = None, math.inf
    for key, (median, *_rest) in cells.items():
        p, d = (int(x) for x in key.split(":"))
        dist = (math.log(p) - math.log(players)) ** 2 + 4 * (math.log(d) - math.log(decks)) ** 2
        if dist < best_d:
            best, best_d = median, dist
    rows = _grid_cache.get("players") or []
    if rows:
        row = min(rows, key=lambda p: abs(math.log(p) - math.log(players)))
        if str(row) in _grid_cache.get("edges", {}):
            reading = _row_median(_grid_cache, row, decks)
            if reading is not None:
                best = max(best, reading)
    return best


def run_simulation(config: dict) -> dict:
    if config.get("game") == "blackjack":
        return run_blackjack_simulation(config)
    players = int(config.get("players", 4))
    decks = int(config.get("decks", 1))
    seed = config.get("seed")
    seed = int(seed) if seed not in (None, "") else random.randrange(1_000_000_000)
    max_rounds = python_max_rounds(config)
    if not 2 <= players <= PY_MAX_PLAYERS:
        raise ValueError(f"the server engine takes 2 to {PY_MAX_PLAYERS} players "
                         f"(the in-browser engine goes to {MAX_PLAYERS})")
    if not 1 <= decks <= PY_MAX_DECKS:
        raise ValueError(f"the server engine takes 1 to {PY_MAX_DECKS} decks "
                         f"(the in-browser engine goes to {MAX_DECKS})")

    names = make_names(players, config.get("names", "default"), random.Random(seed))
    game = WarGame(players, decks, player_names=names, seed=seed)

    game.start()
    full_events = [e.to_dict() for e in game.events]
    counts_series = {pid: [count] for pid, count in game.card_counts().items()}
    game.events.clear()

    eliminations = []
    condensed = False

    # Stream rounds: harvest each round's events, then drop them so memory
    # stays bounded no matter how long the game runs.
    while not game.is_over and game.round < max_rounds:
        round_events = game.play_round()
        for event in round_events:
            if isinstance(event, ev.RoundEnded):
                for pid, count in event.card_counts.items():
                    counts_series[pid].append(count)
            elif isinstance(event, ev.PlayerEliminated):
                counts_series[event.player].append(0)  # let chart lines touch zero
                eliminations.append({"round": event.round, "player": event.player})
        if not condensed:
            full_events.extend(event.to_dict() for event in round_events)
            if len(full_events) > FULL_EVENT_BUDGET:
                condensed = True
                full_events = None
        game.events.clear()

    response = {
        "game": "war",
        "summary": game.summary(),
        "stats": {
            "wars": game.war_count,
            "deepest_war": game.deepest_war,
            "biggest_pot": game.biggest_pot,
            "total_cards": decks * 52,
        },
        "names": {pid: p.name for pid, p in game.players.items()},
    }
    if condensed:
        response["mode"] = "condensed"
        response["chart"] = build_chart(counts_series, game.round)
        response["eliminations"] = eliminations
    else:
        response["mode"] = "full"
        response["events"] = full_events
    return response


U64_MAX = 2**64 - 1


def v2_seed(seed: int) -> int:
    """The u64 the browser engine plays for an integer seed: the page hands
    its number to the Rust core, which takes it the way `as u64` does, so
    below 0 is 0 and 2^64 and up is 2^64 - 1. A native Blackjack batch
    starts from it, so a typed seed plays the same game in a batch as on
    its own, and every row's seed replays its row."""
    return min(max(seed, 0), U64_MAX)


def hands_text(hands: int) -> str:
    """A hand count to one decimal in millions, or in billions from where
    the millions would print as 1,000.0: "510.0 million", "100.0 billion"."""
    if hands >= 999_950_000:
        return f"{hands / 1e9:,.1f} billion"
    return f"{hands / 1e6:,.1f} million"


def check_blackjack_budget(seats: int, rounds: int, games: int,
                           budget: int = BJ_HAND_BUDGET) -> None:
    """Refuse a Blackjack batch of more than `budget` hands.

    The message names the most games that fit at these seats and rounds.
    With the Python budget at its 200 seats and 10,000 rounds that is at
    least 5; with the native budget at 1,000 seats and 10,000 rounds, 50.
    """
    hands = seats * rounds * games
    if hands <= budget:
        return
    fits = budget // (seats * rounds)
    raise ValueError(
        f"that batch is about {hands_text(hands)} hands "
        f"({games:,} games x {seats:,} seats x {rounds:,} rounds); the budget is "
        f"{budget / 1e6:,.0f} million. Fewer games, seats or rounds: "
        f"at {seats:,} seats and {rounds:,} rounds, up to {fits:,} games fit.")


def native_available() -> bool:
    return NATIVE_BATCH.is_file() and os.access(NATIVE_BATCH, os.X_OK)


def run_batch_api(config: dict, progress=None, on_engine=None) -> dict:
    """One batch, on the native runner when it starts, else in Python.

    For Blackjack, `on_engine` is called once with "v2" or "v1" when the
    batch has passed every check and its runner has started, before any
    progress; a refused batch never calls it. War does not call it.
    """
    if config.get("game") == "blackjack":
        return run_blackjack_batch_api(config, progress, on_engine)

    players = int(config.get("players", 4))
    decks = int(config.get("decks", 1))
    games = int(config.get("games", 100))
    seed = config.get("seed")
    base_seed = int(seed) if seed not in (None, "") else random.randrange(1_000_000)
    if not 2 <= players <= MAX_PLAYERS:
        raise ValueError(f"players must be between 2 and {MAX_PLAYERS}")
    if not 1 <= decks <= MAX_DECKS:
        raise ValueError(f"decks must be between 1 and {MAX_DECKS}")
    if decks * 52 < players:
        raise ValueError("not enough cards for that many players")
    if not 1 <= games <= MAX_BATCH_GAMES:
        raise ValueError(f"games must be between 1 and {MAX_BATCH_GAMES}")
    wanted = requested_max_rounds(config)

    typical = typical_rounds(players, decks)
    if typical is not None:
        per_game = min(typical, wanted) if wanted else typical
        if games * per_game > BATCH_ROUND_BUDGET:
            raise ValueError(
                f"that batch is about {games * per_game / 1e9:.1f} billion rounds "
                f"({games:,} games x ~{per_game:,.0f} rounds each); the budget is "
                f"{BATCH_ROUND_BUDGET / 1e9:.0f} billion. Fewer games or fewer decks.")

    native = native_batch(
        ["--players", str(players), "--decks", str(decks), "--games", str(games),
         "--seed", str(base_seed), "--max-rounds", str(wanted)],
        progress)
    if native is not None:
        return native

    # Python fallback: the binary is missing or would not start.
    if not 2 <= players <= PY_MAX_PLAYERS or not 1 <= decks <= PY_MAX_DECKS:
        raise ValueError(f"the native batch runner is unavailable and the Python engine "
                         f"takes at most {PY_MAX_PLAYERS} players and {PY_MAX_DECKS} decks")
    max_rounds = MAX_ROUNDS_CEILING if wanted == 0 else min(wanted, MAX_ROUNDS_CEILING)
    start_time = time.perf_counter()
    rows = run_batch(players, decks, games, base_seed=base_seed,
                     max_rounds=max_rounds, progress=progress)
    elapsed = time.perf_counter() - start_time
    return {
        "game": "war",
        "engine": "v1",
        "config": {
            "players": players,
            "decks": decks,
            "games": games,
            "base_seed": base_seed,
            "total_cards": decks * 52,
            "max_rounds": max_rounds,
        },
        "elapsed": elapsed,
        "aggregate": summarize_batch(rows),
        "games": rows,
    }


def run_blackjack_batch_api(config: dict, progress=None, on_engine=None) -> dict:
    """A Blackjack batch on bin/lud-batch (v2 seeds, up to MAX_PLAYERS seats
    and MAX_DECKS decks, BJ_NATIVE_HAND_BUDGET), or on the Python pool when
    the binary is missing or won't start (v1 seeds, PY_MAX_* caps,
    BJ_HAND_BUDGET). The request's `engine`, if any, is not read: every
    Blackjack batch runs where the server can run it."""
    seats = int(config.get("players", 4))
    decks = int(config.get("decks", 6))
    rounds = int(config.get("rounds", 100))
    games = int(config.get("games", 100))
    strategies = config.get("strategies") or ["basic"]
    seed = config.get("seed")
    base_seed = int(seed) if seed not in (None, "") else random.randrange(1_000_000)
    if not 1 <= seats <= MAX_PLAYERS:
        raise ValueError(f"seats must be between 1 and {MAX_PLAYERS}")
    if not 1 <= decks <= MAX_DECKS:
        raise ValueError(f"decks must be between 1 and {MAX_DECKS}")
    if not 1 <= rounds <= MAX_BJ_ROUNDS:
        raise ValueError(f"rounds must be between 1 and {MAX_BJ_ROUNDS}")
    if not 1 <= games <= MAX_BATCH_GAMES:
        raise ValueError(f"games must be between 1 and {MAX_BATCH_GAMES}")
    # The engine's own checks (shoe size, strategy names), in its words,
    # before either runner starts.
    BlackjackGame(seats, decks, rounds, strategies=strategies, seed=0)
    batch_config = {
        "players": seats,
        "decks": decks,
        "rounds": rounds,
        "games": games,
        "strategies": strategies,
        "base_seed": base_seed,
    }

    if native_available():
        check_blackjack_budget(seats, rounds, games, BJ_NATIVE_HAND_BUDGET)
        native_seed = v2_seed(base_seed)
        start_time = time.perf_counter()
        result = native_batch(
            ["--game", "blackjack", "--seats", str(seats), "--decks", str(decks),
             "--rounds", str(rounds), "--games", str(games), "--seed", str(native_seed),
             "--strategies", ",".join(strategies)],
            progress,
            started=lambda: on_engine and on_engine("v2"))
        if result is not None:
            elapsed = time.perf_counter() - start_time
            rows = result["games"]
            return {
                "game": "blackjack",
                "engine": "v2",
                "config": {**batch_config, "base_seed": native_seed},
                "elapsed": elapsed,
                "threads": result["threads"],
                "aggregate": summarize_blackjack_batch(rows),
                "games": rows,
            }

    # Python fallback: the binary is missing or would not start.
    if seats > PY_MAX_PLAYERS or decks > PY_MAX_DECKS:
        raise ValueError(f"the native batch runner is unavailable and the Python engine "
                         f"takes at most {PY_MAX_PLAYERS} seats and {PY_MAX_DECKS} decks")
    check_blackjack_budget(seats, rounds, games)
    if on_engine is not None:
        on_engine("v1")
    start_time = time.perf_counter()
    rows = run_blackjack_batch(seats, decks, rounds, games, strategies,
                               base_seed=base_seed, progress=progress)
    elapsed = time.perf_counter() - start_time
    return {
        "game": "blackjack",
        "engine": "v1",
        "config": batch_config,
        "elapsed": elapsed,
        "aggregate": summarize_blackjack_batch(rows),
        "games": rows,
    }


_native_warned = False


def native_batch(args: list[str], progress, started=None) -> dict | None:
    """Run a batch on bin/lud-batch (the Rust core, all cores, v2 seeds).

    `args` are the runner's flags. None only when the binary cannot be
    started -- then the caller falls back to Python. Once the child is
    running, `started` (if given) is called, before any progress. A crash or
    a bad exit mid-run is an error to the client, never a silent rerun.
    Progress lines are forwarded to `progress`; if it returns False (the
    client is gone) the child is killed.
    """
    global _native_warned
    if not native_available():
        if not _native_warned:
            _native_warned = True
            print(f"[ludicrous] {NATIVE_BATCH} not found; batches run in Python", file=sys.stderr)
        return None
    argv = [str(NATIVE_BATCH), *args]
    try:
        child = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    except OSError as error:
        if not _native_warned:
            _native_warned = True
            print(f"[ludicrous] could not start {NATIVE_BATCH}: {error}; batches run in Python",
                  file=sys.stderr)
        return None

    result = None
    error = None
    try:
        if started is not None:
            started()
        for line in child.stdout:
            line = line.strip()
            if not line:
                continue
            msg = json.loads(line)
            if "progress" in msg:
                if progress is not None and progress(msg["progress"]["done"], msg["progress"]["total"]) is False:
                    child.kill()
                    break
            elif "result" in msg:
                result = msg["result"]
            elif "error" in msg:
                error = msg["error"]
    finally:
        try:
            _out, err = child.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            _out, err = child.communicate()
    if error is not None:
        raise ValueError(error)
    if result is None:
        raise RuntimeError(f"native batch runner exited with {child.returncode}: {err.strip()[:300]}")
    return result


class Handler(SimpleHTTPRequestHandler):
    # Python's mimetypes table doesn't reliably know about .wasm, and a
    # browser refuses to stream-compile a module served as anything else.
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".js": "text/javascript",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def end_headers(self):
        # Static files: revalidate on every visit. Without a Cache-Control
        # header browsers cache heuristically (a tenth of the file's age),
        # so a deploy could show up hours late. The built-in handler sends
        # Last-Modified and answers If-Modified-Since with a 304, so the
        # revalidation is one small round trip. Card art never changes and
        # is dozens of files, so it may sit in the cache for a day.
        if self.command in ("GET", "HEAD") and not self.path.startswith("/api/"):
            if self.path.startswith("/cards/"):
                self.send_header("Cache-Control", "public, max-age=86400")
            else:
                self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def translate_path(self, path):
        clean = path.split("?", 1)[0].split("#", 1)[0]
        if clean.startswith("/cards/"):
            # Serve card art from the existing cards/ folder (basename only,
            # so no path traversal).
            return str(CARDS_DIR / Path(clean).name)
        return super().translate_path(path)

    def stream_batch(self):
        """POST /api/batch/stream — the batch with live progress.

        The response is newline-delimited JSON over an HTTP/1.0-style
        stream (no Content-Length; the closed connection ends the body):
        throttled {"progress": {"done", "total"}} lines while the pool
        works, then exactly one {"result": ...} line — or {"error": ...},
        since validation happens after the 200 header is already out. A
        Blackjack batch that passes validation first sends {"engine": "v2"}
        or {"engine": "v1"}, the runner that took it, before any progress.
        Not gzipped: progress lines are tiny and the result is one line.
        """
        try:
            length = int(self.headers.get("Content-Length", 0))
            config = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, TypeError):
            self.send_error(400)
            return

        write_lock = threading.Lock()
        throttle = {"at": 0.0, "gone": False}

        def send_line(payload: dict) -> None:
            data = json.dumps(payload).encode() + b"\n"
            with write_lock:
                self.wfile.write(data)
                self.wfile.flush()

        def progress(done: int, total: int) -> bool:
            # Called from executor callback threads (or the native runner's
            # reader). Throttled so a fast batch doesn't spend its time
            # writing to the socket, and never raises. Returning False says
            # the client is gone: the native runner is killed, and the
            # Python pool drops the batch's queued chunks.
            if throttle["gone"]:
                return False
            now = time.perf_counter()
            if done < total and now - throttle["at"] < 0.1:
                return True
            throttle["at"] = now
            try:
                send_line({"progress": {"done": done, "total": total}})
            except OSError:
                throttle["gone"] = True
                return False
            return True

        def on_engine(engine: str) -> None:
            # A Blackjack batch's first line names the engine that took it,
            # once it has passed every check. A refused batch sends only its
            # error. Never raises: a gone client shows up in progress().
            try:
                send_line({"engine": engine})
            except OSError:
                throttle["gone"] = True

        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            result = run_batch_api(config, progress=progress, on_engine=on_engine)
            send_line({"result": result})
        except BatchCancelled as cancelled:
            # The client went away; nobody is left to send the error to.
            print(f"[ludicrous] {cancelled}", file=sys.stderr, flush=True)
        except (ValueError, TypeError, KeyError, RuntimeError) as error:
            try:
                send_line({"error": str(error)})
            except OSError:
                pass
        except OSError:
            pass  # client disconnected mid-stream

    def do_POST(self):
        if self.path == "/api/batch/stream":
            self.stream_batch()
            return
        routes = {"/api/simulate": run_simulation, "/api/batch": run_batch_api}
        handler = routes.get(self.path)
        if handler is None:
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            config = json.loads(self.rfile.read(length) or b"{}")
            body = json.dumps(handler(config)).encode()
            status = 200
        except (ValueError, TypeError, KeyError) as error:
            body = json.dumps({"error": str(error)}).encode()
            status = 400
        # Simulation payloads are megabytes of repetitive JSON; gzip them for
        # any client that asked, and fall back to plain bytes for one that
        # didn't. mtime=0 keeps the compressed bytes reproducible.
        encoding = None
        if accepts_gzip(self.headers.get("Accept-Encoding")):
            body = gzip.compress(body, GZIP_LEVEL, mtime=0)
            encoding = "gzip"
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        if encoding:
            self.send_header("Content-Encoding", encoding)
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main():
    parser = argparse.ArgumentParser(description="Ludicrous web server")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8000)))
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Ludicrous running at http://localhost:{args.port}  (Ctrl+C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
