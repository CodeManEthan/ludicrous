/* Ludicrous — playback UI over engine recordings. No dependencies. */
"use strict";

const $ = (sel) => document.querySelector(sel);
const fmt = new Intl.NumberFormat("en-US");
// Ten hues that hold apart on the dark panel: the five categorical hues of
// style.css (--s1 to --s5), then five more. Highlight index k gets hue k % 10; from k = 10
// the same hue comes back paler and thinner (the "chasers" tier).
const PALETTE = [
  "#3987e5", "#d95926", "#199e70", "#c98500", "#d55181",
  "#9b7be8", "#35b6d9", "#8fb52a", "#c25fd0", "#b58a5a",
];
const HIGHLIGHT_MAX = 20;
const FIELD = "rgba(137, 135, 129, 0.28)";
const CARD_BACK = "/cards/card_back_red.png";
const RANK_NAMES = { 11: "jack", 12: "queen", 13: "king", 14: "ace" };
const CHART_POINTS = 1200;
const V2_WORKER_URL = "war-worker.js";

const STRATEGY_META = [
  ["basic", "Basic strategy"],
  ["never-bust", "Never bust"],
  ["hit-below-15", "Hit below 15"],
  ["hit-below-16", "Hit below 16"],
  ["hit-below-17", "Hit below 17"],
];
const STRATEGY_LABELS = Object.fromEntries(STRATEGY_META);
const STRATEGY_TIPS = {
  "basic": "The standard chart for this table: hit, stand, double or split by your hand and the dealer's up card. The best you can do without counting cards.",
  "never-bust": "Hits only when no card can bust the hand (hard 11 or less, soft 17 or less), then stands, whatever the dealer shows.",
  "hit-below-15": "Hits until the hand reaches 15, then stands. Ignores the dealer's card; never doubles or splits.",
  "hit-below-16": "Hits until the hand reaches 16, then stands. Ignores the dealer's card; never doubles or splits.",
  "hit-below-17": "Hits until the hand reaches 17, then stands, like the dealer. Ignores the dealer's card; never doubles or splits.",
};

// Most hands one Blackjack batch may ask for, counted as seats x rounds x
// games: the native batch runner's budget (BJ_NATIVE_HAND_BUDGET in
// server.py), about 16 s of every core on the live host. The page checks it
// before sending, so the refusal is instant. It checks every Blackjack batch
// against it: the page can't know whether the server has the native runner,
// and when it doesn't, the server's refusal names the Python budget.
const BJ_NATIVE_HAND_BUDGET = 500_000_000;
// The Python fallback's budget (BJ_HAND_BUDGET in server.py), also about
// 16 s of every core. Only the "Large batch" note reads it, once the server
// says the batch runs in Python.
const BJ_PY_HAND_BUDGET = 10_000_000;

// Blackjack's seat and deck limits per engine. The Rust core (the in-browser
// engine and the native batch runner) takes 1,000 of each; a single game the
// server plays on the Python engine takes 200 (server.py PY_MAX_PLAYERS and
// PY_MAX_DECKS). Rounds stay 1 to 10,000 everywhere.
const BJ_MAX_SEATS = 1000;
const BJ_MAX_DECKS = 1000;
const BJ_PY_MAX_SEATS = 200;
const BJ_PY_MAX_DECKS = 200;

// A v2 Blackjack link, or a batch row's Replay of a v2 batch, names a game
// only the browser engine plays. Where that engine can't run, the page
// refuses rather than play a different game on the server.
const V2_LINK_UNAVAILABLE = "This link's game runs in the browser engine, which this browser can't run";
const BJ_SERVER_LIMIT_TEXT =
  "This browser can't run the in-browser engine, so the server plays it: up to 200 seats and 200 decks";

// The showcase game: what "Simulate a game" in the welcome popup plays, and
// the "Ludicrous War" preset. Its deck count is the most decks, among the
// rounds grid's deck counts, whose estimated in-browser simulation time is
// under SHOWCASE_MAX_SECONDS (see showcaseDecks()). The seed is fixed so
// every visitor sees the same game, one whose length is typical for its cell.
const SHOWCASE_PLAYERS = 1000;
const SHOWCASE_SEED = 10;
const SHOWCASE_MAX_SECONDS = 2;
const SHOWCASE_FALLBACK_DECKS = 256;  // the pick on the committed grid

// Presets fill the form and run. "war" is the showcase game; "huge" is the
// biggest War game the form allows, behind its progress screen; "showdown"
// is a Blackjack batch of every strategy, well inside either hand budget.
const PRESETS = {
  war: { game: "war", mode: "single", players: SHOWCASE_PLAYERS, decks: "showcase", seed: SHOWCASE_SEED, play: true },
  huge: { game: "war", mode: "single", players: 1000, decks: 1000, seed: 2, play: true },
  showdown: {
    game: "blackjack", mode: "batch", players: 10, decks: 6, rounds: 100, games: 1000,
    strategies: STRATEGY_META.map(([name]) => name),
  },
};

let state = null;      // prepared recording (see prepare())
let pendingRound = null; // round to jump to after load (from ?round= URL param)
let mode = "single";   // "single" | "batch"
let gameType = "war";  // "war" | "blackjack"
let batchData = null;  // last /api/batch response

const SINGLE_SECTIONS = ["#stats", "#condensedNote", "#unfinishedNote", "#playback", "#table", "#chartSection", "#elimSection"];
const BATCH_SECTIONS = ["#batchStats", "#evSection", "#histSection", "#seatSection", "#outlierSection"];
let current = -1;      // round currently rendered
let pos = 0;           // playhead position (fractional rounds)
let playing = false;
let lastTs = 0;
let winsCache = { round: -1, wins: {} };
let chartScale = null; // set by drawChart()
let hoverX = null;

// v2 (client-side wasm) engine. See war-worker.js for the protocol.
let v2Worker = null;
let v2Seq = 0;
const v2Pending = new Map();
let v2RoundInFlight = false;
let v2RoundQueued = null;
let urlEngine = null;  // engine the URL asked for, consumed by the first run
let loadGen = 0;       // bumped per loaded game, so late replies can't paint
let playOnLoad = false;    // offer Play (the finished screen) when the next game loads
let replaceUrlNext = false; // the next run replaces the URL instead of pushing

// ---------------------------------------------------------------- helpers

function cardUrl([rank, suit]) {
  const name = RANK_NAMES[rank] || String(rank);
  return `/cards/${name}_of_${suit.toLowerCase()}.png`;
}

function showError(message) {
  const el = $("#error");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.hidden = true; }, 8000);
}

// Any text is a valid seed: integers (incl. hex) pass through, anything else
// — "lucky", "my-seed", "3.5" — is hashed (FNV-1a) to a deterministic 32-bit
// integer. Returns null for empty input (= pick a random seed).
function parseSeed(text) {
  const t = text.trim();
  if (t === "") return null;
  if (/^[+-]?(\d+|0[xX][0-9a-fA-F]+)$/.test(t)) return Number(t);
  let h = 2166136261;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// The integer the browser engine plays for a seed parseSeed returns, for a
// Blackjack batch to send, so the batch's first session is that seed's
// game. The worker hands the number to the core, whose u64 takes it the way
// Rust's `as u64` does: below 0 (and NaN) is 0, 2^64 and up is 2^64 - 1.
// Past 2^53 it goes as an exact decimal string; JSON would print a shorter
// decimal that names a different integer.
function engineSeed(seed) {
  if (!(seed > 0)) return 0;
  if (seed >= 2 ** 64) return "18446744073709551615";
  const n = Math.trunc(seed);
  return Number.isSafeInteger(n) ? n : BigInt(n).toString();
}

// The seed box is one-shot. Whatever it holds — typed, filled in from a run
// URL, or set by a Replay button — runs once and the box empties, so the
// next Simulate is a new game. The seed that ran stays visible in the Seed
// tile and the URL; a reload or Back replays it, a click does not.
function takeSeed() {
  const seed = parseSeed($("#seed").value);
  $("#seed").value = "";
  return seed;
}

function fmtMs(ms) {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

// ------------------------------------------------------ layout preferences
//
// Per-viewer conveniences: cards/chart order, collapsed cards, how long
// eliminated players stay in the grid. localStorage may be unavailable
// (private windows, blocked site data) — every touch is guarded.

function loadLayoutPrefs() {
  try { return JSON.parse(localStorage.getItem("ludicrous-layout")) || {}; }
  catch { return {}; }
}

let layoutPrefs = loadLayoutPrefs();

function saveLayoutPrefs() {
  try { localStorage.setItem("ludicrous-layout", JSON.stringify(layoutPrefs)); }
  catch { /* per-viewer convenience only */ }
}

// Phone-width viewports get the compact layout (see the media query in
// style.css) and start a crowded table folded. Same breakpoint as the CSS.
const narrowScreen = window.matchMedia("(max-width: 640px)");
const PHONE_FOLD_PLAYERS = 24;

function tableCollapsed() {
  if (layoutPrefs.tableCollapsed != null) return !!layoutPrefs.tableCollapsed;
  return narrowScreen.matches && !!state && state.summary.num_players > PHONE_FOLD_PLAYERS;
}

function applyLayoutPrefs() {
  // Chart above the cards unless the viewer turned it off: on a phone a big
  // table is a wall of tiles, and the chart is what you scroll to see.
  const chartFirst = layoutPrefs.chartFirst !== false;
  $("#results").classList.toggle("chart-first", chartFirst);
  $("#chartTopChk").checked = chartFirst;
  $("#slowOpening").checked = layoutPrefs.slowOpening === true;
  $("#highlightN").value = String(highlightPref());
  const collapsed = tableCollapsed();
  $("#table").classList.toggle("collapsed", collapsed);
  $("#collapseBtn").textContent = collapsed ? "+" : "−";
  $("#collapseBtn").title = collapsed ? "Expand the cards" : "Collapse the cards";
  const elim = layoutPrefs.elimDisplay || "strip";
  if ($("#elimDisplay").value !== elim) $("#elimDisplay").value = elim;
}

function elimMode() {
  return layoutPrefs.elimDisplay || "strip";
}

// How many rounds an eliminated player's tile stays in the grid.
// null = forever (dimmed); 0 = gone at once ("hide" and "strip" — strip
// re-homes them below the grid); linger scales with game length so the
// choice means the same thing at 100 rounds and at 300,000 — and scrubbing
// backward always brings players back (it's all a function of the current
// round).
function elimHideAfter() {
  const mode = elimMode();
  if (mode === "hide" || mode === "strip") return 0;
  if (mode === "linger") return Math.max(25, Math.round(state.rounds * 0.02));
  return null;
}

// ----------------------------------------------------------- run signal
//
// #simulateBtn.disabled is the page's one "a run is claimed or in flight"
// signal: every run start sets it for the run's whole life, presets and the
// tour refuse while it is set. Each claim also counts, so a preset that
// claimed the signal before waiting on the rounds grid can tell whether
// another run took it over during the wait.

let runClaims = 0;

function claimRun() {
  $("#simulateBtn").disabled = true;
  return ++runClaims;
}

// ------------------------------------------------- loading overlay (server)
//
// v2 games build in ~100 ms and never show this. v1 games, and especially
// batches, run on the server and can take real time — this is the "the app
// is working on it" screen: what's running, a live elapsed clock, a cancel.
// It only appears if the wait exceeds 250 ms, so fast runs never flash.

let loadingDelay = null;
let loadingClock = null;
let loadingAbort = null;

function showLoading(title, note) {
  $("#loadingTitle").textContent = title;
  setLoadingNote(note);
  $("#loadingElapsed").textContent = " ";
  $("#loadingBarWrap").hidden = true;
  $("#loadingCount").hidden = true;
  $("#loadingBar").style.width = "0%";
  const startedAt = performance.now();
  clearTimeout(loadingDelay);
  loadingDelay = setTimeout(() => {
    $("#loading").hidden = false;
    loadingClock = setInterval(() => {
      $("#loadingElapsed").textContent =
        `${((performance.now() - startedAt) / 1000).toFixed(1)} s`;
    }, 100);
  }, 250);
}

function hideLoading() {
  clearTimeout(loadingDelay);
  clearInterval(loadingClock);
  loadingDelay = null;
  loadingClock = null;
  $("#loading").hidden = true;
}

function updateLoadingCount(text) {
  $("#loadingCount").hidden = false;
  $("#loadingCount").textContent = text;
}

function updateLoadingProgress(done, total, unit, label) {
  $("#loadingBarWrap").hidden = false;
  $("#loadingCount").hidden = false;
  $("#loadingBar").style.width = `${(100 * done) / Math.max(total, 1)}%`;
  $("#loadingCount").textContent = label !== undefined
    ? `${label} ${unit}`
    : `${fmt.format(done)} / ${fmt.format(total)} ${unit}`;
}

// Read an /api/batch/stream response: NDJSON progress lines, then exactly
// one {result} (or {error}) line. A Blackjack batch that passed the
// server's checks first sends {engine}, the runner that took it. The
// connection closing ends the stream.
async function readBatchStream(response, onProgress, onEngine) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let payload = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.error) throw new Error(msg.error);
      if (msg.engine && onEngine) onEngine(msg.engine);
      if (msg.progress) onProgress(msg.progress.done, msg.progress.total);
      if (msg.result) payload = msg.result;
    }
    if (done) break;
  }
  if (!payload) throw new Error("the batch stream ended without a result");
  return payload;
}

// ------------------------------------------------------- v2 engine (wasm)
//
// A v2 game never posts to /api/simulate. It is (config, seed) plus a
// checkpoint set living in a worker: prepare() runs the whole game once,
// then every rendered round is reconstructed on demand. There is no event
// log and therefore no size cliff — full playback at any scale.

function v2Available() {
  return typeof Worker === "function" && typeof WebAssembly === "object";
}

function v2Start() {
  if (v2Worker) return v2Worker;
  const worker = new Worker(V2_WORKER_URL);
  worker.onmessage = (event) => {
    const { id, ok, result, error, progress } = event.data;
    const entry = v2Pending.get(id);
    if (!entry) return;
    if (progress) {  // interim: the request is still running
      if (entry.onProgress) entry.onProgress(progress);
      return;
    }
    v2Pending.delete(id);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error));
  };
  worker.onerror = (event) => {
    const error = new Error(event.message || "engine worker failed to start");
    for (const entry of v2Pending.values()) entry.reject(error);
    v2Pending.clear();
    worker.terminate();
    if (v2Worker === worker) v2Worker = null;
  };
  v2Worker = worker;
  return worker;
}

function v2Send(message, onProgress) {
  const worker = v2Start();
  const id = ++v2Seq;
  const promise = new Promise((resolve, reject) => {
    v2Pending.set(id, { resolve, reject, onProgress });
    worker.postMessage({ ...message, id });
  });
  promise.requestId = id;
  return promise;
}

// Errors that must NOT fall back to the server: the user canceled, or the
// engine rejected the config (the server would reject it the same way, or
// worse, grind through it in Python).
function finalError(message) {
  const error = new Error(message);
  error.v2Final = true;
  return error;
}

// Which engine a click on Simulate should use, and whether a link chose it.
// The URL (or a batch row's Replay) wins for the run it came with, so an old
// share link — no engine param — still replays through the server; everything
// else prefers v2. `linked` is true for a Blackjack run a link or a Replay
// pinned to v2: that run never falls back to the server, because the server
// would play a different game under the same seed. It is returned here
// because this call clears urlEngine. (A War v2 link still falls back, as it
// always has.)
function pickEngine() {
  const forced = urlEngine;
  urlEngine = null;
  if (mode !== "single") return { engine: "v1", linked: false };
  if (gameType === "blackjack" && forced === "v2") return { engine: "v2", linked: true };
  if (!v2Available()) return { engine: "v1", linked: false };
  return { engine: forced === null || forced === "v2" ? "v2" : "v1", linked: false };
}

// Deterministic shuffle for client-side names: same seed, same table, so a
// share URL reproduces the names as well as the cards.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeNames(players, nameMode, seed) {
  const names = {};
  if (nameMode !== "random" || typeof NAME_POOL === "undefined") {
    for (let i = 1; i <= players; i++) names[i] = `Player ${i}`;
    return names;
  }
  const pool = NAME_POOL.slice();
  const rand = mulberry32(seed);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  for (let i = 0; i < players; i++) {
    names[i + 1] = i < pool.length
      ? pool[i]
      : `${pool[i % pool.length]} ${Math.floor(i / pool.length) + 1}`;
  }
  return names;
}

function buildV2State(result, names) {
  const summary = result.summary;
  const players = result.numPlayers;
  const xs = Array.from(result.chartRounds);
  const samples = xs.length;
  const series = {};
  const initialCounts = {};
  for (let p = 0; p < players; p++) {
    const row = new Array(samples);
    for (let i = 0; i < samples; i++) {
      const value = result.chartSeries[p * samples + i];
      row[i] = value < 0 ? null : value;  // -1 = already eliminated
    }
    series[p + 1] = row;
    initialCounts[p + 1] = result.initialCounts[p];
  }
  const elimRound = {};
  const elimSorted = [];
  for (let i = 0; i < result.elimRounds.length; i++) {
    const player = result.elimPlayers[i];
    elimRound[player] = result.elimRounds[i];
    elimSorted.push({ player, round: result.elimRounds[i] });
  }
  const stats = {
    wars: summary.wars,
    deepest_war: summary.deepest_war,
    biggest_pot: summary.biggest_pot,
    deepest_war_round: summary.deepest_war_round || 0,
    biggest_pot_round: summary.biggest_pot_round || 0,
    total_cards: summary.num_decks * 52,
  };
  return {
    game: "war",
    mode: "full",
    engine: "v2",
    summary,
    rounds: summary.rounds,
    standings: Array.from(result.standings),
    names,
    stats,
    chartData: { rounds: xs, series },
    initialCounts,
    elimRound,
    elimSorted,
    totalCards: stats.total_cards,
    chartRange: { yMin: 0, yMax: stats.total_cards },
  };
}

// The Max rounds cap is opt-in; 0 means no cap everywhere (URL, API, engine).
function roundCap() {
  if (!$("#capRounds").checked) return 0;
  return Math.max(0, Math.floor(Number($("#maxRounds").value) || 0));
}

function setRoundCap(value) {
  const n = Math.max(0, Math.floor(Number(value) || 0));
  $("#capRounds").checked = n > 0;
  if (n > 0) $("#maxRounds").value = n;
  $("#maxRounds").disabled = n === 0;
}

// ----------------------------------------------------- rounds calculator
//
// How long will this game be? rounds-grid.json holds, per (players, decks)
// cell, the median / p10 / p90 round count over 50 seeds and the native
// rounds/s, measured offline (core-rs/crates/ludicrous-bench/examples/grid.rs).
// Rounds grow ~quadratically with the shoe and barely with players, so
// interpolating in log space between measured cells is plenty. The wasm
// build runs at a fraction of native speed (wasm_speed_factor).
//
// Every estimate is built from measured cells only. A players row is
// measured at its lattice cells and at its edge, the fewest decks that deal
// every player a card (the grid's "edges" when that is not a lattice deck
// count). At or above its edge a row interpolates between its own measured
// points; below it (where that row's game can't be dealt) the row reads its
// edge cell. Never from another row's cells. The estimate blends the two
// rows that bracket the players count.

let roundsGrid = null;

// Settles (never rejects) once the grid has loaded or failed to.
const gridReady = fetch("/rounds-grid.json")
  .then((r) => (r.ok ? r.json() : null))
  .then((grid) => { roundsGrid = grid; updateEstimateLine(); })
  .catch(() => {});

// [lo, hi, t] on a sorted axis for value v (clamped to the axis), with t the
// position of v between lo and hi in log space.
function logBracket(axis, v) {
  const c = Math.min(Math.max(v, axis[0]), axis[axis.length - 1]);
  let i = 0;
  while (i < axis.length - 2 && axis[i + 1] < c) i++;
  const lo = axis[i], hi = axis[i + 1] ?? axis[i];
  const t = hi === lo ? 0 : (Math.log(c) - Math.log(lo)) / (Math.log(hi) - Math.log(lo));
  return [lo, hi, t];
}

// Logs of [median, p10, p90, rps] for one players row at `decks`, from that
// row's measured points only. Null when the row has none.
function rowEstimate(players, decks) {
  const { decks: ds, cells, edges } = roundsGrid;
  const points = new Map();
  for (const d of ds) {
    const cell = cells[`${players}:${d}`];
    if (cell) points.set(d, cell);
  }
  const edge = edges && edges[players];
  if (edge) points.set(edge[0], edge.slice(1));
  if (!points.size) return null;
  const axis = [...points.keys()].sort((a, b) => a - b);
  // Below the first measured point (the edge) the row reads that point.
  const [lo, hi, t] = logBracket(axis, Math.max(decks, axis[0]));
  const a = points.get(lo), b = points.get(hi);
  return [0, 1, 2, 3].map((k) => Math.log(a[k]) * (1 - t) + Math.log(b[k]) * t);
}

function estimateRounds(players, decks) {
  if (decks * 52 < players) return null;
  if (!roundsGrid) return undefined;
  const [p0, p1, tp] = logBracket(roundsGrid.players, players);
  const r0 = rowEstimate(p0, decks), r1 = rowEstimate(p1, decks);
  if (!r0 && !r1) return null;
  const lo = r0 || r1, hi = r1 || r0;
  const [median, p10, p90, rps] = lo.map((v, k) => Math.exp(v * (1 - tp) + hi[k] * tp));
  const wasmRps = rps * (roundsGrid.wasm_speed_factor || 0.33);
  return { median, p10, p90, seconds: median / wasmRps, wasmRps };
}

// Deck count of the showcase game: the most decks, among the grid's deck
// counts, whose estimated simulation time for SHOWCASE_PLAYERS is under
// SHOWCASE_MAX_SECONDS. Deck counts too small to deal everyone a card
// drop out. Without the grid, the committed grid's pick.
function showcaseDecks() {
  if (!roundsGrid) return SHOWCASE_FALLBACK_DECKS;
  let best = null;
  for (const decks of roundsGrid.decks) {
    const est = estimateRounds(SHOWCASE_PLAYERS, decks);
    if (est && est.seconds < SHOWCASE_MAX_SECONDS && (best === null || decks > best)) best = decks;
  }
  return best ?? SHOWCASE_FALLBACK_DECKS;
}

// A War game never starts with a player holding no cards. The engines and
// the server refuse it too; the page refuses first, and the cards hint says
// so while the inputs are being typed.
const NOT_ENOUGH_CARDS = "Not enough cards: add decks or remove players";

function warDealProblem(players, decks) {
  return decks * 52 < players ? NOT_ENOUGH_CARDS : null;
}

// A Blackjack shoe has to hold four cards for every seat and the dealer
// (decks x 52 >= (seats + 1) x 4, the engines' rule). The fewest decks that
// seat a table, and the words the page refuses a smaller shoe with.
function blackjackMinDecks(seats) {
  return Math.max(1, Math.ceil(((seats + 1) * 4) / 52));
}

function blackjackShoeText(seats) {
  const min = blackjackMinDecks(seats);
  return `${fmt.format(seats)} seat${seats === 1 ? "" : "s"} need${seats === 1 ? "s" : ""} ` +
    `at least ${fmt.format(min)} deck${min === 1 ? "" : "s"}`;
}

function blackjackShoeProblem(seats, decks) {
  if (!(seats >= 1) || !(decks >= 1)) return null;
  return decks < blackjackMinDecks(seats) ? blackjackShoeText(seats) : null;
}

// "≈ 13 cards each" next to Players/Decks.
function cardsHintText(players, decks) {
  if (!(players >= 1) || !(decks >= 1)) return "";
  const problem = warDealProblem(players, decks);
  if (problem) return problem;
  const cards = decks * 52;
  const each = cards / players;
  const shown = each >= 10 ? Math.round(each) : Math.round(each * 10) / 10;
  const exact = cards % players === 0;
  return `${exact ? "" : "≈ "}${fmt.format(shown)} card${shown === 1 ? "" : "s"} each`;
}

// Blackjack's hint beside Seats/Decks: the fewest decks the table needs,
// shown once that is more than one, in the words a short shoe is refused
// with. Where single games run on the server (no WebAssembly), a table past
// the server's limits is named instead.
function blackjackHint(seats, decks, single, wasm) {
  if (!(seats >= 1) || !(decks >= 1)) return { text: "", warn: false };
  if (single && !wasm && (seats > BJ_PY_MAX_SEATS || decks > BJ_PY_MAX_DECKS)) {
    return { text: BJ_SERVER_LIMIT_TEXT, warn: true };
  }
  if (blackjackMinDecks(seats) <= 1) return { text: "", warn: false };
  return { text: blackjackShoeText(seats), warn: blackjackShoeProblem(seats, decks) !== null };
}

const CARDS_HINT_TITLE = "Cards are dealt round-robin, so when they don't divide evenly the first seats get one more";
const SHOE_HINT_TITLE = "The shoe holds at least four cards for every seat and the dealer";

function updateCardsHint() {
  const hint = $("#cardsHint");
  const players = Number($("#players").value);
  const decks = Number($("#decks").value);
  let text, warn;
  if (gameType === "war") {
    text = cardsHintText(players, decks);
    warn = text === NOT_ENOUGH_CARDS;
    hint.title = CARDS_HINT_TITLE;
  } else {
    ({ text, warn } = blackjackHint(players, decks, mode === "single", v2Available()));
    hint.title = SHOE_HINT_TITLE;
  }
  hint.textContent = text;
  hint.hidden = !text;
  hint.classList.toggle("warn", warn);
}

// Cards are dealt round-robin, so when they don't divide evenly the first
// seats each get one more. Null when they divide evenly.
function seatBiasCaption(players, decks) {
  const cards = decks * 52;
  const extra = cards % players;
  if (!extra || cards < players) return null;
  const who = extra === 1 ? "Seat 1 gets" : `Seats 1–${fmt.format(extra)} get`;
  return `${who} one more card than the rest (${fmt.format(cards)} cards, ` +
    `${fmt.format(players)} players).`;
}

// A hand count to one decimal in millions, or in billions from where the
// millions would print as 1,000.0, the way server.py's hands_text prints it
// with Python's "{:,.1f}", so the budget message matches the server's. The
// two differ only on an exact tie (Python rounds half to even, toFixed
// rounds up), and hands / unit is an exact tie only at an odd multiple of a
// quarter unit.
function handsText(hands) {
  const [unit, name] = hands >= 999_950_000 ? [1e9, "billion"] : [1e6, "million"];
  const x = hands / unit;
  let text = x.toFixed(1);
  if (hands % (unit / 4) === 0 && (hands / (unit / 4)) % 2 === 1) {
    const lower = Math.floor(x * 10);
    text = ((lower % 2 === 0 ? lower : lower + 1) / 10).toFixed(1);
  }
  const [whole, tenth] = text.split(".");
  return `${fmt.format(Number(whole))}.${tenth} ${name}`;
}

// The server's refusal of an over-budget Blackjack batch, word for word
// (server.py check_blackjack_budget). Null when the batch fits.
function blackjackBudgetProblem(seats, rounds, games) {
  const hands = seats * rounds * games;
  if (hands <= BJ_NATIVE_HAND_BUDGET) return null;
  const fits = Math.floor(BJ_NATIVE_HAND_BUDGET / (seats * rounds));
  return `that batch is about ${handsText(hands)} hands ` +
    `(${fmt.format(games)} games x ${fmt.format(seats)} seats x ${fmt.format(rounds)} rounds); ` +
    `the budget is ${fmt.format(BJ_NATIVE_HAND_BUDGET / 1e6)} million. Fewer games, seats or rounds: ` +
    `at ${fmt.format(seats)} seats and ${fmt.format(rounds)} rounds, up to ${fmt.format(fits)} games fit.`;
}

// The "Large batch" note on the loading screen: shown when a batch will
// take noticeable time on the engine that runs it, about 3 s of every core
// on the live host, which is a fifth of that engine's hand budget; its text
// names the engine. A Blackjack batch is judged on the native runner when
// it is sent and again if the server says Python took it ("v1"). War's note
// counts games. "" when no note shows.
function largeBatchNote(game, games, hands, engine) {
  if (game !== "blackjack") {
    return games >= 2000 ? "Large batch — the server simulates every game, so this can take minutes." : "";
  }
  const python = engine === "v1";
  if (hands < (python ? BJ_PY_HAND_BUDGET : BJ_NATIVE_HAND_BUDGET) / 5) return "";
  return `Large batch — the server's ${python ? "Python" : "native"} engine deals every hand, ` +
    "so this can take a while.";
}

function setLoadingNote(note) {
  $("#loadingNote").textContent = note || "";
  $("#loadingNote").hidden = !note;
}

function describeEstimate(est, cap) {
  if (est === null) return "Not enough cards for that many players.";
  if (est === undefined) return "";
  let text = `Typical game: ~${fmtNum(est.median)} rounds (${fmtNum(est.p10)} to ${fmtNum(est.p90)}) · ` +
    `about ${fmtDuration(Math.max(1, est.seconds)).replace("~", "")} to simulate`;
  if (cap && cap < est.p90) {
    text += ` · a cap of ${fmtNum(cap)} rounds will stop ${cap < est.median ? "most" : "some"} games early`;
  }
  return text;
}

function updateEstimateLine() {
  const line = $("#estimateLine");
  if (gameType !== "war") { line.hidden = true; return; }
  const est = estimateRounds(Number($("#players").value), Number($("#decks").value));
  const text = describeEstimate(est, roundCap());
  line.textContent = text;
  line.hidden = !text;
  line.classList.toggle("warn", est === null);
}

async function simulateV2(typedSeed) {
  const players = Number($("#players").value);
  const decks = Number($("#decks").value);
  const maxRounds = roundCap();
  const seed = typedSeed === null ? Math.floor(Math.random() * 1e9) : typedSeed;
  const nameMode = $("#nameMode").value;

  pause();
  const problem = warDealProblem(players, decks);
  if (problem) throw finalError(problem);
  const estimate = estimateRounds(players, decks);
  loadingAbort = new AbortController();
  showLoading(
    `Simulating War — ${fmt.format(players)} players, ${fmt.format(decks)} decks`,
    describeEstimate(estimate, maxRounds));
  const startedAt = performance.now();
  // Progress against the typical long game (p90). Clamped short of full so
  // the bar never sits at 100% while the engine is still going.
  // Without an estimate (grid not loaded) there is no bar, only the count.
  const p90 = estimate ? estimate.p90 : 0;
  const target = maxRounds && p90 ? Math.min(maxRounds, p90) : maxRounds || p90;
  const request = v2Send({ type: "prepare", players, decks, seed, maxRounds }, (p) => {
    const secs = (performance.now() - startedAt) / 1000;
    const unit = `rounds · ${fmt.format(p.alive)} still in · ${secs.toFixed(1)} s`;
    if (target) updateLoadingProgress(Math.min(p.rounds, target * 0.95), target, unit, fmtNum(p.rounds));
    else updateLoadingCount(`${fmtNum(p.rounds)} ${unit}`);
  });
  const onAbort = () => v2Send({ type: "cancel", target: request.requestId });
  loadingAbort.signal.addEventListener("abort", onAbort);
  let result;
  try {
    result = await request;
  } catch (error) {
    if (error.message === "canceled") throw finalError("Simulation canceled.");
    throw finalError(error.message);
  } finally {
    loadingAbort.signal.removeEventListener("abort", onAbort);
    hideLoading();
  }
  console.info(
    `[ludicrous] v2 prepare: ${fmt.format(result.rounds)} rounds in ` +
    `${result.prepareMs.toFixed(1)} ms · ${fmt.format(result.checkpoints)} checkpoints ` +
    `every ${fmt.format(result.checkpointInterval)} rounds ` +
    `(${(result.checkpointBytes / 1048576).toFixed(2)} MB)`);
  state = buildV2State(result, makeNames(players, nameMode, seed));
  state.prepareMs = result.prepareMs;
  activate();
  writeRunUrl({
    game: "war", mode: "single", engine: "v2", players, decks, maxRounds,
    names: nameMode, seed,
  });
}

// A Blackjack session on the Rust core, in the worker. Like War's v2 path it
// never posts to /api/simulate: the worker plays the session once, keeps
// checkpoints, and rebuilds each round on demand, so the page holds the chart
// and the summary but never an event log. The round count is known up front,
// so the progress bar is exact.
async function simulateBlackjackV2(typedSeed) {
  const seats = Number($("#players").value);
  const decks = Number($("#decks").value);
  const rounds = Number($("#rounds").value);
  const strategies = selectedStrategies();
  const seed = typedSeed === null ? Math.floor(Math.random() * 1e9) : typedSeed;

  pause();
  const problem = blackjackShoeProblem(seats, decks);
  if (problem) throw finalError(problem);
  loadingAbort = new AbortController();
  showLoading(
    `Dealing ${fmt.format(rounds)} round${rounds === 1 ? "" : "s"} of blackjack — ` +
    `${fmt.format(seats)} seat${seats === 1 ? "" : "s"}, ${fmt.format(decks)} deck${decks === 1 ? "" : "s"}`);
  const request = v2Send(
    {
      type: "prepare", game: "blackjack", seats, decks, rounds, strategies, seed,
      sampleRounds: chartSampleRounds(rounds),
    },
    (p) => updateLoadingProgress(p.rounds, rounds, "rounds"));
  const onAbort = () => v2Send({ type: "cancel", target: request.requestId });
  loadingAbort.signal.addEventListener("abort", onAbort);
  let result;
  try {
    result = await request;
  } catch (error) {
    if (error.message === "canceled") throw finalError("Simulation canceled.");
    throw error;
  } finally {
    loadingAbort.signal.removeEventListener("abort", onAbort);
    hideLoading();
  }
  console.info(
    `[ludicrous] v2 blackjack prepare: ${fmt.format(result.rounds)} rounds x ` +
    `${fmt.format(result.numSeats)} seats in ${result.prepareMs.toFixed(1)} ms · ` +
    `${fmt.format(result.checkpoints)} checkpoints every ` +
    `${fmt.format(result.checkpointInterval)} rounds ` +
    `(${(result.checkpointBytes / 1048576).toFixed(2)} MB) · wasm memory ` +
    `${((result.wasmMemoryBytes || 0) / 1048576).toFixed(1)} MB`);
  state = buildV2BlackjackState(result);
  state.prepareMs = result.prepareMs;
  activate();
  writeRunUrl({
    game: "blackjack", mode: "single", engine: "v2", players: seats, decks, rounds,
    strategies, seed,
  });
}

// Blackjack's chart from the worker: bankrolls in half units, sample-major
// (`series[k * seats + s]`). Every value is a bankroll, negatives included;
// unlike War's series there is no "eliminated" sentinel to read.
function decodeBlackjackChart(chartRounds, chartSeries, seats) {
  const xs = Array.from(chartRounds);
  const series = {};
  for (let s = 0; s < seats; s++) {
    const row = new Array(xs.length);
    for (let k = 0; k < xs.length; k++) row[k] = chartSeries[k * seats + s] / 2;
    series[s + 1] = row;
  }
  return { rounds: xs, series };
}

// The state prepareBlackjack() builds from a server response, built from the
// worker's reply instead: the same summary, names, strategies, stats and
// chart, and no perRound (rounds come from the worker as they are shown).
function buildV2BlackjackState(result) {
  const summary = result.summary;
  // The engine leaves EV out of the summary JSON; it is net / hands, the same
  // division the Python engine does.
  for (const entry of Object.values(summary.per_strategy)) {
    entry.ev = entry.hands ? entry.net / entry.hands : 0;
  }
  const names = {};
  const strategies = {};
  for (const [sid, seat] of Object.entries(summary.seats)) {
    names[sid] = seat.name;
    strategies[sid] = seat.strategy;
  }
  const chartData = decodeBlackjackChart(result.chartRounds, result.chartSeries, result.numSeats);
  const all = Object.values(summary.seats);
  return {
    game: "blackjack",
    mode: "full",
    engine: "v2",
    summary,
    rounds: summary.rounds,
    standings: result.standings ? Array.from(result.standings) : summary.standings,
    names,
    strategies,
    stats: {
      hands: all.reduce((a, x) => a + x.hands, 0),
      net: Math.round(all.reduce((a, x) => a + x.bankroll, 0) * 10) / 10,
      blackjacks: all.reduce((a, x) => a + x.blackjacks, 0),
      busts: all.reduce((a, x) => a + x.busts, 0),
      splits: all.reduce((a, x) => a + x.splits, 0),
    },
    chartData,
    chartRange: bankrollChartRange(chartData.series),
  };
}

function paintV2Round(round, view) {
  if (state.game === "blackjack") paintBlackjackRound(round, view);
  else paintWarRound(round, view, view ? view.wins : {});
}

// One round, reconstructed in the worker. Only one request is ever in
// flight: a scrub that outruns the engine collapses to its latest position
// instead of queueing a frame per mousemove.
function requestV2Round(round) {
  if (round === 0) {
    paintV2Round(0, null);
    return;
  }
  if (v2RoundInFlight) {
    v2RoundQueued = round;
    return;
  }
  v2RoundInFlight = true;
  const gen = loadGen;
  v2Send({ type: "round", round })
    .then(({ round: got, json }) => {
      v2RoundInFlight = false;
      if (gen !== loadGen) return;
      const view = json === "null" ? null : JSON.parse(json);
      if (got === current) paintV2Round(got, view);
      const queued = v2RoundQueued;
      v2RoundQueued = null;
      if (queued !== null && queued !== got) requestV2Round(queued);
    })
    .catch((error) => {
      v2RoundInFlight = false;
      v2RoundQueued = null;
      pause();
      showError(`Playback failed: ${error.message}`);
    });
}

// ------------------------------------------------------------ data loading

function setMode(next) {
  mode = next;
  for (const button of $("#modeToggle").children) {
    button.classList.toggle("active", button.dataset.mode === next);
  }
  updateForm();
  showResults();
}

function setGameType(next) {
  if (next === gameType) return;
  gameType = next;
  // Old results describe the other game — showing a Blackjack form above a
  // finished War game reads as a bug, so clear them.
  pause();
  state = null;
  batchData = null;
  $("#gameSel").value = next;
  if (next === "blackjack") {
    $("#decks").value = 6;
    $("#players").value = Math.min(Number($("#players").value), 8) || 4;
  } else {
    $("#decks").value = 3;
    $("#players").value = Math.max(Number($("#players").value), 2) || 6;
  }
  updateForm();
  showResults();
}

// The Players/Seats and Decks inputs' limits, per game and per mode. A limit
// that depends on the browser applies only to what runs in the browser:
// a Blackjack single game runs in the browser engine (1,000 seats and decks)
// or, without WebAssembly, on the server's Python engine (200 of each); a
// batch runs on the server whatever the browser can do, so it keeps 1,000.
function sizeLimits(game, kind, wasm) {
  if (game !== "blackjack") {
    return { seatsMin: 2, seatsMax: 1000, decksMax: 1000, seatsTitle: "2–1000", decksTitle: "1–1000" };
  }
  if (kind === "single" && !wasm) {
    const why = "this browser can't run the in-browser engine, so the server plays single games";
    return {
      seatsMin: 1, seatsMax: BJ_PY_MAX_SEATS, decksMax: BJ_PY_MAX_DECKS,
      seatsTitle: `1–${BJ_PY_MAX_SEATS}: ${why}`, decksTitle: `1–${BJ_PY_MAX_DECKS}: ${why}`,
    };
  }
  return {
    seatsMin: 1, seatsMax: BJ_MAX_SEATS, decksMax: BJ_MAX_DECKS,
    seatsTitle: `1–${BJ_MAX_SEATS}`, decksTitle: `1–${BJ_MAX_DECKS}`,
  };
}

function applySizeLimits() {
  const limits = sizeLimits(gameType, mode, v2Available());
  const players = $("#players");
  const decks = $("#decks");
  players.min = limits.seatsMin;
  players.max = limits.seatsMax;
  players.title = limits.seatsTitle;
  decks.max = limits.decksMax;
  decks.title = limits.decksTitle;
}

function updateForm() {
  const batch = mode === "batch";
  const blackjack = gameType === "blackjack";
  applySizeLimits();
  $("#gamesLabel").hidden = !batch;
  $("#roundsLabel").hidden = !blackjack;
  $("#maxRoundsLabel").hidden = blackjack;
  updateEstimateLine();
  $("#stratWrap").hidden = !blackjack;
  $("#namesLabel").hidden = batch || blackjack;
  $("#importBtn").hidden = batch;
  $("#playersLabel").firstChild.textContent = blackjack ? "Seats" : "Players";
  $("#seed").placeholder = batch ? "base seed" : "random";
  $("#simulateBtn").textContent = batch ? "Run batch" : "Simulate";
  $("#welcomeSingle").hidden = batch;
  $("#welcomeBatch").hidden = !batch;
  updateCardsHint();
}

function selectedStrategies() {
  return [...$("#stratChips").children]
    .filter((chip) => chip.classList.contains("on"))
    .map((chip) => chip.dataset.name);
}

function selectStrategies(names) {
  const wanted = new Set(names);
  for (const chip of $("#stratChips").children) {
    chip.classList.toggle("on", wanted.has(chip.dataset.name));
  }
}

function showResults() {
  const hasData = mode === "single" ? state !== null : batchData !== null;
  $("#welcome").hidden = hasData;
  $("#results").hidden = !hasData;
  // The empty state shows the presets as cards; over results they move to
  // the small row under the header.
  $("#presetRow").hidden = !hasData;
  if (mode !== "single") hideBatchHint();
  for (const sel of BATCH_SECTIONS) $(sel).hidden = mode !== "batch" || !batchData;
  if (mode === "batch" && batchData) {
    $("#evSection").hidden = batchData.game !== "blackjack";
    $("#seatSection").hidden = batchData.game === "blackjack";
  }
  $("#batchNote").hidden = mode !== "batch" || !batchData || !batchNoteText;
  if (mode === "single" && state) {
    const full = state.mode === "full";
    $("#stats").hidden = false;
    $("#chartSection").hidden = false;
    $("#playback").hidden = !full;
    $("#table").hidden = !full;
    $("#elimSection").hidden = full || state.game !== "war";
    $("#condensedNote").hidden = full;
    // "WINNER: unfinished" needs the sentence that explains it. Kept quiet
    // during suspense (it would spoil that nobody wins).
    const unfinished = state.game === "war" && !state.summary.completed && !state.suspense;
    if (unfinished) {
      $("#unfinishedNote").textContent =
        `⚠ No winner: this game hit the ${fmt.format(state.rounds)}-round "Max rounds" ` +
        `safety cap and was stopped unfinished. Raise Max rounds (or use fewer decks — ` +
        `more cards mean longer games) to let it play to the end.`;
    }
    $("#unfinishedNote").hidden = !unfinished;
  } else {
    for (const sel of SINGLE_SECTIONS) $(sel).hidden = true;
  }
}

// Start the run the form holds, as a link or a batch row's Replay does. A
// Blackjack run pinned to v2 in a browser that can't run the browser engine
// is refused here, before the form's own limits (200 seats there) could stop
// it with a message that doesn't say why; simulate() refuses it the same way.
// The refusal empties the seed box: the link's seed is spent, so the next
// plain Simulate draws a new seed instead of playing the link's seed on the
// server's engine as a different game.
function submitRun() {
  if (gameType === "blackjack" && mode === "single" && urlEngine === "v2" && !v2Available()) {
    urlEngine = null;
    playOnLoad = false;
    replaceUrlNext = false;
    $("#seed").value = "";
    showError(V2_LINK_UNAVAILABLE);
    return;
  }
  $("#setup").requestSubmit();
}

async function simulate(event) {
  event.preventDefault();
  hideBatchHint();
  if (mode === "batch") return runBatch();
  {
    const players = Number($("#players").value);
    const decks = Number($("#decks").value);
    const problem = gameType === "war"
      ? warDealProblem(players, decks)
      : blackjackShoeProblem(players, decks);
    if (problem) {
      playOnLoad = false;
      replaceUrlNext = false;
      showError(problem);
      return;
    }
  }
  const { engine, linked } = pickEngine();
  if (engine === "v2" && linked && !v2Available()) {
    playOnLoad = false;
    replaceUrlNext = false;
    $("#seed").value = "";
    showError(V2_LINK_UNAVAILABLE);
    return;
  }
  const button = $("#simulateBtn");
  claimRun();
  button.textContent = "Simulating…";
  const typedSeed = takeSeed();  // once, up front: the server fallback runs the same seed
  try {
    if (engine === "v2") {
      try {
        if (gameType === "blackjack") await simulateBlackjackV2(typedSeed);
        else await simulateV2(typedSeed);
        return;
      } catch (error) {
        // A run a link pinned to v2 shows the engine's error: the server
        // would play a different game under the same seed.
        if (error.v2Final || linked) throw error;
        console.warn(
          "[ludicrous] client-side (v2) engine unavailable — falling back to the server:",
          error);
      }
    }
    const payload = {
      game: gameType,
      players: Number($("#players").value),
      decks: Number($("#decks").value),
      names: $("#nameMode").value,
      seed: typedSeed ?? "",
    };
    if (gameType === "blackjack") {
      payload.rounds = Number($("#rounds").value);
      payload.strategies = selectedStrategies();
    } else {
      payload.max_rounds = roundCap();
    }
    loadingAbort = new AbortController();
    showLoading(gameType === "blackjack"
      ? `Dealing ${fmt.format(payload.rounds)} rounds of blackjack…`
      : "Simulating on the server…");
    const startedAt = performance.now();
    const response = await fetch("/api/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: loadingAbort.signal,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    load(data, performance.now() - startedAt);
    writeRunUrl(serverRunConfig(payload, data.summary));
  } catch (error) {
    showError(error.name === "AbortError" ? "Simulation canceled." : error.message);
  } finally {
    hideLoading();
    playOnLoad = false;
    replaceUrlNext = false;
    historyNav = false;
    button.disabled = false;
    button.textContent = "Simulate";
  }
}

function importRecording(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      if (!data.summary || !data.events) throw new Error("not a recording (expected summary + events)");
      load({ mode: "full", summary: data.summary, events: data.events });
    } catch (error) {
      showError(`Import failed: ${error.message}`);
    }
  };
  reader.readAsText(file);
}

// --------------------------------------------------------------- indexing

function buildIndex(events, rounds) {
  const perRound = new Array(rounds + 1).fill(null);
  const roundAt = (r) => (perRound[r] ??= { faces: {}, counts: null, war: null, win: null, drawn: null, elims: [] });
  const countsSeries = {};
  const elimRound = {};
  const winners = new Int32Array(rounds + 1);
  let names = null;
  let wars = 0, deepestWar = 0, biggestPot = 0;
  let deepestWarRound = 0, biggestPotRound = 0;

  for (const e of events) {
    switch (e.type) {
      case "GameStarted":
        names = e.player_names;
        break;
      case "CardsDealt":
        for (const [pid, count] of Object.entries(e.card_counts)) countsSeries[pid] = [count];
        break;
      case "CardPlayed":
        if (e.face_up) roundAt(e.round).faces[e.player] = e.card;
        break;
      case "WarDeclared": {
        const round = roundAt(e.round);
        round.war = { depth: e.depth, tiebreaker: e.tiebreaker, players: e.players };
        wars += 1;
        if (e.depth > deepestWar) {
          deepestWar = e.depth;
          deepestWarRound = e.round;
        }
        break;
      }
      case "PlayerEliminated":
        roundAt(e.round).elims.push(e.player);
        elimRound[e.player] = e.round;
        countsSeries[e.player].push(0);
        break;
      case "RoundWon": {
        roundAt(e.round).win = { winner: e.winner, cards: e.cards_won, via: e.via };
        winners[e.round] = e.winner;
        if (e.cards_won > biggestPot) {
          biggestPot = e.cards_won;
          biggestPotRound = e.round;
        }
        break;
      }
      case "RoundDrawn":
        roundAt(e.round).drawn = { players: e.players };
        break;
      case "RoundEnded": {
        roundAt(e.round).counts = e.card_counts;
        for (const [pid, count] of Object.entries(e.card_counts)) countsSeries[pid].push(count);
        break;
      }
    }
  }
  const elimSorted = Object.entries(elimRound)
    .map(([pid, round]) => ({ player: Number(pid), round }))
    .sort((a, b) => a.round - b.round);
  return {
    perRound, countsSeries, elimRound, winners, elimSorted,
    namesFromEvents: names,
    computedStats: {
      wars, deepest_war: deepestWar, biggest_pot: biggestPot,
      deepest_war_round: deepestWarRound, biggest_pot_round: biggestPotRound,
    },
  };
}

// Chart sample rounds: CHART_POINTS uniform samples across the game, plus a
// dense opening — every round through CHART_DENSE_ROUNDS, then 2% steps until
// the uniform series is at least that fine. The opening of a big game is a
// few hundred rounds that playback spends real seconds on, and a uniform
// series puts them all in one pixel. Mirrored in server.py
// (chart_sample_rounds) and the wasm prepare pass (prepared.rs).
const CHART_DENSE_ROUNDS = 200;
const CHART_GEO_DIVISOR = 50;

function chartSampleRounds(totalRounds) {
  const samples = Math.min(totalRounds, CHART_POINTS);
  const sampleSet = new Set();
  for (let i = 0; i <= samples; i++) sampleSet.add(Math.round((i * totalRounds) / samples));
  for (let r = 0; r < totalRounds;) {
    r = r < CHART_DENSE_ROUNDS ? r + 1 : r + Math.max(1, Math.floor(r / CHART_GEO_DIVISOR));
    sampleSet.add(Math.min(r, totalRounds));
  }
  return [...sampleSet].sort((a, b) => a - b);
}

function downsampleCounts(countsSeries, totalRounds) {
  const rounds = chartSampleRounds(totalRounds);
  const series = {};
  for (const [pid, counts] of Object.entries(countsSeries)) {
    series[pid] = rounds.map((r) => (r < counts.length ? counts[r] : null));
  }
  return { rounds, series };
}

function prepare(data) {
  const gameName = data.game || data.summary.game || "war";
  if (gameName === "blackjack") return prepareBlackjack(data);
  const s = {
    game: "war",
    mode: data.mode,
    summary: data.summary,
    rounds: data.summary.rounds,
    standings: data.summary.standings,
    names: data.names || null,
    stats: data.stats || null,
  };
  if (data.mode === "full") {
    Object.assign(s, buildIndex(data.events, s.rounds));
    s.chartPrefixMax = null;
    s.names = s.names || s.namesFromEvents || {};
    s.stats = s.stats || { ...s.computedStats, total_cards: data.summary.num_decks * 52 };
    s.chartData = downsampleCounts(s.countsSeries, s.rounds);
    s.initialCounts = {};
    for (const [pid, counts] of Object.entries(s.countsSeries)) s.initialCounts[pid] = counts[0];
  } else {
    s.chartData = data.chart;
    s.eliminations = data.eliminations;
    s.elimRound = {};
    for (const e of data.eliminations) s.elimRound[e.player] = e.round;
  }
  s.totalCards = s.stats.total_cards;
  s.chartRange = { yMin: 0, yMax: s.totalCards };
  return s;
}

function buildIndexBlackjack(events, rounds) {
  const perRound = new Array(rounds + 1).fill(null);
  const roundAt = (r) => (perRound[r] ??= {
    hands: {}, dealer: [], dealerRevealed: false, results: {},
    bankrolls: null, shuffled: false, splits: 0,
  });
  const bankrollSeries = {};
  let names = null;
  let strategies = null;
  for (const e of events) {
    switch (e.type) {
      case "GameStarted":
        names = e.player_names;
        for (const sid of Object.keys(e.player_names)) bankrollSeries[sid] = [0];
        break;
      case "StrategiesAssigned":
        strategies = e.strategies;
        break;
      case "ShoeShuffled":
        if (e.round > 0) roundAt(e.round).shuffled = true;
        break;
      case "CardDealt": {
        const round = roundAt(e.round);
        if (e.seat === 0) round.dealer.push({ card: e.card, faceUp: e.face_up });
        else {
          // hands[seat] is an array of hands (splits create indexes 1+);
          // e.hand is undefined in pre-split recordings -> hand 0
          const seatHands = (round.hands[e.seat] ??= []);
          (seatHands[e.hand ?? 0] ??= []).push(e.card);
        }
        break;
      }
      case "HandSplit": {
        // the pair card was dealt to the source hand; move it to the new one
        const round = roundAt(e.round);
        round.splits += 1;
        const seatHands = (round.hands[e.seat] ??= []);
        const from = seatHands[e.hand ?? 0] || [];
        (seatHands[e.new_hand] ??= []).push(from.pop());
        break;
      }
      case "DealerRevealed":
        roundAt(e.round).dealerRevealed = true;
        break;
      case "HandResult":
        (roundAt(e.round).results[e.seat] ??= [])[e.hand ?? 0] = {
          outcome: e.outcome, payout: e.payout,
          playerTotal: e.player_total, dealerTotal: e.dealer_total,
        };
        break;
      case "RoundSettled": {
        roundAt(e.round).bankrolls = e.bankrolls;
        for (const [sid, bankroll] of Object.entries(e.bankrolls)) {
          bankrollSeries[sid].push(bankroll);
        }
        break;
      }
    }
  }
  return { perRound, bankrollSeries, namesFromEvents: names, strategiesFromEvents: strategies };
}

function prepareBlackjack(data) {
  const s = {
    game: "blackjack",
    mode: data.mode || "full",
    summary: data.summary,
    rounds: data.summary.rounds,
    standings: data.summary.standings,
    names: data.names || null,
    strategies: data.strategies || null,
    stats: data.stats || null,
  };
  if (s.mode === "full") {
    Object.assign(s, buildIndexBlackjack(data.events, s.rounds));
    s.names = s.names || s.namesFromEvents || {};
    s.strategies = s.strategies || s.strategiesFromEvents || {};
    s.chartData = downsampleCounts(s.bankrollSeries, s.rounds);
  } else {
    s.chartData = data.chart;
  }
  if (!s.stats) {
    const seats = Object.values(data.summary.seats);
    s.stats = {
      hands: seats.reduce((a, x) => a + x.hands, 0),
      net: Math.round(seats.reduce((a, x) => a + x.bankroll, 0) * 10) / 10,
      blackjacks: seats.reduce((a, x) => a + x.blackjacks, 0),
      busts: seats.reduce((a, x) => a + x.busts, 0),
      splits: seats.reduce((a, x) => a + (x.splits || 0), 0),
    };
  }
  s.chartRange = bankrollChartRange(s.chartData.series);
  return s;
}

function bankrollChartRange(series) {
  let lo = 0, hi = 1;
  for (const values of Object.values(series)) {
    for (const v of values) {
      if (v == null) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  return { yMin: lo === 0 ? 0 : Math.floor(lo * 1.1), yMax: Math.ceil(hi * 1.1) };
}

// -------------------------------------------------------------- rendering

function load(data, elapsedMs) {
  pause();
  state = prepare(data);
  if (elapsedMs !== undefined) state.prepareMs = elapsedMs;
  activate();
}

// Everything that happens once `state` is built, whichever engine built it.
function activate() {
  // The tour's steps were chosen for what was on screen; a new game (an
  // Import included) changes that, so it ends the tour.
  endTour();
  if ($("#ready").open) $("#ready").close();
  pause();
  current = -1;
  pos = 0;
  winsCache = { round: -1, wins: {} };
  v2RoundQueued = null;
  loadGen += 1;

  const full = state.mode === "full";
  const blackjack = state.game === "blackjack";

  // Suspense is the default: the winner, the spoiler stats, and the chart's
  // future stay hidden until playback gets there (or "Skip to results").
  // Only a ?round= deep link starts revealed — it points at a specific
  // moment in a known game. A plain run=1 URL does NOT reveal: the app
  // writes run=1 into the address bar after every simulate, so a reload of
  // your own game would spoil it (that bug shipped once; don't rebuild it).
  state.suspense = full && pendingRound === null;
  $("#skipBtn").hidden = !state.suspense;
  $("#finale").hidden = true;
  $("#pauseNote").hidden = true;
  $("#banner").classList.remove("stale");
  $("#banner")._round = undefined;

  showResults();
  $("#chartHint").hidden = !full;
  $("#chartTitle").textContent = blackjack ? "Bankroll over rounds — u = units (1 bet)" : "Card counts over time";
  $("#pauseElim").parentElement.hidden = blackjack;

  renderStats();
  renderLegend();
  applyLayoutPrefs();
  drawChart();
  updateSpeedLabels();

  state.highlights = full && state.game === "war" ? buildHighlights() : null;
  const hasReel = !!state.highlights && state.highlights.length >= 3;
  $("#reelBtn").hidden = !hasReel;
  if (hasReel) {
    const secs = state.highlights.length * ((REEL_LEAD + REEL_TAIL) / REEL_SPEED + 0.15);
    $("#reelBtn").textContent = `▶ Highlights (${fmtDuration(secs)})`;
    $("#reelBtn").dataset.label = $("#reelBtn").textContent;
    $("#reelBtn").classList.remove("active");
  }
  renderHighlights();

  if (full) {
    $("#scrubber").max = state.rounds;
    $("#scrubber").value = 0;
    buildGrid();
    seek(pendingRound !== null ? pendingRound : 0);
    pendingRound = null;
    if (playOnLoad) openReady();
  } else {
    $("#condensedNote").textContent = blackjack
      ? `This session ran ${fmt.format(state.rounds)} rounds — too long for hand-by-hand playback, ` +
        `so here's the aggregate view.`
      : `This game ran ${fmt.format(state.rounds)} rounds — too long for card-by-card playback, ` +
        `so here's the aggregate view. (Full playback kicks in for games under ~40,000 rounds.)`;
    if (!blackjack) renderElimFeed();
    drawOverlay();
  }
}

// Ends suspense: unmask the tiles, unmask the chart, show the finale line.
// Reached by playback arriving at the last round, by "Skip to results", by
// ⏭, or by scrubbing to the end.
function revealResults() {
  if (!state || !state.suspense) return;
  state.suspense = false;
  $("#skipBtn").hidden = true;
  renderStats();
  showResults();   // re-evaluates the unfinished-game note
  drawChart();     // snap the zoomed axis back to the full game, mask off
  renderLegend();  // final standings now: their colors no longer change
  renderHighlights();  // the labeled chips waited for the reveal
  showFinale();
  maybeShowBatchHint();
}

// After the first single game a visitor sees to the end, one line points at
// Batch. Once per viewer; the next run or a click on it hides it.
function maybeShowBatchHint() {
  if (layoutPrefs.batchHintShown || mode !== "single") return;
  layoutPrefs.batchHintShown = true;
  saveLayoutPrefs();
  $("#batchHint").hidden = false;
}

function hideBatchHint() {
  $("#batchHint").hidden = true;
}

function showFinale() {
  const el = $("#finale");
  const { summary, stats } = state;
  if (state.game === "war") {
    el.innerHTML = summary.completed
      ? `🏆 <span class="win-name">${state.names[summary.winner]}</span> takes it in ` +
        `${fmt.format(summary.rounds)} rounds — ${fmt.format(stats.wars)} wars` +
        (stats.deepest_war ? `, deepest ×${stats.deepest_war}` : "") +
        `, biggest pot ${fmt.format(stats.biggest_pot)} cards.`
      : `No winner — the game was stopped at the ${fmt.format(summary.rounds)}-round safety cap.`;
  } else {
    el.innerHTML = blackjackFinale(summary, stats.net);
  }
  el.hidden = false;
}

// The end of a Blackjack game: the one seat holding the highest bankroll, or,
// when the game completed with no winner, the seats sharing it (a tie). Both
// engines' summaries say a tie this way; the tied seats are read from the
// seats themselves.
function blackjackTop(summary) {
  if (summary.winner) {
    const seat = summary.seats[summary.winner];
    return { tie: false, seats: [seat], bankroll: seat.bankroll };
  }
  if (!summary.completed) return null;
  const seats = Object.values(summary.seats);
  const top = Math.max(...seats.map((s) => s.bankroll));
  return { tie: true, seats: seats.filter((s) => s.bankroll === top), bankroll: top };
}

// "Seat 2", "Seat 2 and Seat 5", "Seat 2, Seat 3 and Seat 5".
function joinNames(names) {
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

const TIE_NAMED_UP_TO = 4;  // past this many tied seats the finale counts them

function blackjackFinale(summary, net) {
  const top = blackjackTop(summary);
  const table = `${signed(net)}u over ${fmt.format(summary.rounds)} rounds.`;
  if (!top) return `Table finishes ${table}`;
  const bankroll = signed(top.bankroll);
  if (!top.tie) {
    return `🏆 <span class="win-name">${top.seats[0].name}</span> finishes ${bankroll}u — table ${table}`;
  }
  const who = top.seats.length > TIE_NAMED_UP_TO
    ? `${fmt.format(top.seats.length)} seats`
    : joinNames(top.seats.map((s) => `<span class="win-name">${s.name}</span>`));
  return `Tie: ${who} finish ${bankroll}u — table ${table}`;
}

// The "Best seat" tile: its value, and the tooltip naming every tied seat.
function bestSeatTile(summary) {
  const top = blackjackTop(summary);
  if (!top) return ["—", undefined];
  if (!top.tie) {
    const value = `${top.seats[0].name} · ${signed(top.bankroll)}u`;
    return [value, value];
  }
  return [`Tie · ${signed(top.bankroll)}u`,
          `Tied: ${joinNames(top.seats.map((s) => s.name))}`];
}

function fmtDuration(seconds) {
  if (seconds < 90) return `~${Math.max(1, Math.round(seconds))}s`;
  if (seconds < 5400) return `~${Math.round(seconds / 60)}m`;
  if (seconds < 99 * 3600) return `~${(seconds / 3600).toFixed(1)}h`;
  return `~${Math.round(seconds / 86400)}d`;
}

// -------------------------------------------------------- highlight reel
//
// An OPTIONAL way to watch, never the default: the game's key moments —
// first blood, the endgame eliminations, the deepest war, the biggest pot,
// lead changes — played a few rounds each in order. In suspense mode the
// reel works (it only ever moves the playhead forward, so the chart reveal
// stays honest) but the labeled chips wait for the reveal.

const REEL_SPEED = 6;  // rnd/s while the reel plays
const REEL_LEAD = 4;   // rounds shown before each moment
const REEL_TAIL = 3;   // rounds shown after it
let reel = null;       // {idx, until} while the reel is playing
let reelJumping = false;

function buildHighlights() {
  if (state.game !== "war" || state.mode !== "full") return null;
  const raw = [];
  const push = (round, label) => {
    if (round >= 1 && round <= state.rounds) raw.push({ round, label });
  };

  const elims = state.elimSorted || [];
  if (elims.length) {
    const first = elims[0];
    push(first.round, `☠ first blood — ${state.names[first.player]} out`);
    for (const e of elims.slice(-3)) {
      if (e.round === first.round) continue;
      push(e.round, `☠ ${state.names[e.player]} out (#${state.standings.indexOf(e.player) + 1})`);
    }
  }
  const stats = state.stats;
  if (stats.deepest_war_round && stats.deepest_war > 1) {
    push(stats.deepest_war_round, `⚔ deepest war ×${stats.deepest_war}`);
  }
  if (stats.biggest_pot_round) {
    push(stats.biggest_pot_round, `💰 biggest pot — ${fmt.format(stats.biggest_pot)} cards`);
  }

  // Lead changes, at chart-sample resolution (exactness doesn't matter for
  // "take me to where the game turned"). The opening rounds are churn, not
  // narrative — skip changes before round 10.
  const { rounds: xs, series } = state.chartData;
  const pids = Object.keys(series);
  let leader = null;
  const changes = [];
  for (let i = 0; i < xs.length; i++) {
    let best = -1;
    let bestPid = null;
    for (const pid of pids) {
      const v = series[pid][i];
      if (v != null && v > best) { best = v; bestPid = Number(pid); }
    }
    if (bestPid === null) continue;
    if (leader !== null && bestPid !== leader && xs[i] >= 10) {
      changes.push({ round: xs[i], pid: bestPid });
    }
    leader = bestPid;
  }
  const step = Math.max(1, Math.ceil(changes.length / 5));
  for (let i = 0; i < changes.length; i += step) {
    push(changes[i].round, `📈 ${state.names[changes[i].pid]} takes the lead`);
  }

  push(state.rounds, "🏁 the finish");

  // Sort, and merge moments that share a round.
  raw.sort((a, b) => a.round - b.round);
  const merged = [];
  for (const m of raw) {
    const last = merged[merged.length - 1];
    if (last && last.round === m.round) last.label += ` · ${m.label}`;
    else merged.push({ ...m });
  }
  return merged;
}

function renderHighlights() {
  const strip = $("#highlights");
  const moments = state.highlights;
  const show = !!(moments && moments.length) && !state.suspense;
  strip.hidden = !show;
  if (!show) return;
  strip.innerHTML = moments
    .map((m, i) =>
      `<button class="hl-chip" data-hl="${i}" type="button">` +
      `${m.label} <span class="hint" title="round ${fmt.format(m.round)}">· r${fmtNum(m.round)}</span></button>`)
    .join("");
}

function reelSeek(round) {
  reelJumping = true;
  seek(round);
  reelJumping = false;
}

// Move the reel to its next moment; false when the reel is finished.
function advanceReel() {
  reel.idx += 1;
  const moments = state.highlights;
  if (reel.idx >= moments.length) {
    setReel(null);
    return false;
  }
  const moment = moments[reel.idx];
  reel.until = Math.min(state.rounds, moment.round + REEL_TAIL);
  reelSeek(Math.max(0, moment.round - REEL_LEAD));
  return true;
}

// While the reel plays its button stops it (so does Escape).
function setReel(next) {
  reel = next;
  const button = $("#reelBtn");
  if (!button || !state || !state.highlights) return;
  const label = (button.dataset.label ??= button.textContent);
  button.textContent = reel ? "■ Stop highlights" : label;
  button.classList.toggle("active", !!reel);
}

function toggleReel() {
  if (reel) pause();
  else playReel();
}

function playReel() {
  if (!state || !state.highlights || !state.highlights.length) return;
  pause();  // also clears any running reel
  setReel({ idx: -1, until: 0 });
  advanceReel();
  playing = true;
  lastTs = 0;
  $("#playBtn").textContent = "⏸";
  requestAnimationFrame(tick);
}

// Playback speed in rounds/sec for a speed-select value. Absolute values
// ("10") pass through; duration values ("d60" = the whole game in ~60 s)
// scale to the round count, so "game in ~1 min" means the same thing at
// 1,500 rounds and at 300,000. The floor keeps tiny games from crawling —
// they just finish early.
const MIN_SCALED_SPEED = 3;

function speedFor(value) {
  if (value.startsWith("d")) {
    return Math.max(MIN_SCALED_SPEED, state.rounds / Number(value.slice(1)));
  }
  return Number(value);
}

// ---- elimination-aware schedule for the scaled speeds
//
// A big War game is a crowded opening (three quarters of the field goes out
// inside the first hand's worth of rounds), a middle where the last dozen
// drop one by one, and a duel that is most of the game by round count. At
// one constant rate the opening is over in a millisecond. So the "game in
// ~N" budget is split by phase: the opening plays at a fixed slow pace, each
// middle elimination gets the same beat, and the duel takes what is left,
// never under 60%. Speed is constant inside a span between eliminations, so
// the scrubber and round counter need to know nothing about this.
const OPENING_RATE = 3;        // rounds/s while the field is crowded
const OPENING_SHARE = 0.20;    // of the budget, at most
const MIDDLE_SHARE = 0.20;
const MIDDLE_MIN_BEAT = 0.5;   // seconds per elimination, when the budget allows

function buildPlaybackPlan(budget) {
  const total = state.rounds;
  const players = state.summary.num_players;
  const elims = state.elimSorted || [];
  const bounds = [0];
  for (const e of elims) {
    if (e.round > 0 && e.round < total && e.round !== bounds[bounds.length - 1]) bounds.push(e.round);
  }
  bounds.push(total);
  const crowded = Math.max(10, players / 4);
  const spans = [];
  let outSoFar = 0;
  for (let i = 0; i + 1 < bounds.length; i++) {
    while (outSoFar < elims.length && elims[outSoFar].round <= bounds[i]) outSoFar++;
    const alive = players - outSoFar;
    spans.push({
      from: bounds[i], to: bounds[i + 1],
      phase: alive > crowded ? "opening" : alive > 2 ? "middle" : "duel",
    });
  }
  const rounds = (phase) => spans.filter((x) => x.phase === phase).reduce((a, x) => a + x.to - x.from, 0);
  const middle = spans.filter((x) => x.phase === "middle");
  const openingSecs = Math.min(OPENING_SHARE * budget, rounds("opening") / OPENING_RATE);
  let beat = middle.length ? (MIDDLE_SHARE * budget) / middle.length : 0;
  if (middle.length && beat < MIDDLE_MIN_BEAT && middle.length * MIDDLE_MIN_BEAT <= 0.25 * budget) {
    beat = MIDDLE_MIN_BEAT;
  }
  const middleSecs = beat * middle.length;
  const duelRounds = rounds("duel");
  const duelSecs = Math.max(budget - openingSecs - middleSecs, 0.6 * budget);
  const duelSpeed = Math.max(MIN_SCALED_SPEED, duelRounds / duelSecs);
  // The opening's slow pace is a floor on speed, not a ceiling on time: a
  // 1000-deck field stays crowded for tens of thousands of rounds, and at
  // 3 rnd/s that is hours. The opening gets its share of the budget and no
  // more; a long opening runs faster to fit.
  const openingSpeed = Math.max(OPENING_RATE, rounds("opening") / openingSecs || 0);
  for (const span of spans) {
    const n = span.to - span.from;
    span.speed = span.phase === "opening" ? openingSpeed
      : span.phase === "middle" ? Math.max(MIN_SCALED_SPEED, n / beat)
      : duelSpeed;
  }
  return { spans, duelSpeed, openingSecs, middleSecs, duelSecs };
}

function slowOpeningOn() {
  return layoutPrefs.slowOpening === true;
}

function highlightPref() {
  const n = Number(layoutPrefs.highlightN);
  return n >= 1 && n <= HIGHLIGHT_MAX ? n : 10;
}

// The default: one constant rate across the budget, with one exception. At
// 600k rounds/s the crowded opening is a single frame, so while the field is
// crowded the rate is capped at one round per frame — the opening of a
// 1000-player game is about two seconds of cards flipping, then the game
// runs proportionally. Small games never hit the cap.
const FRAME_RATE = 60;  // rounds/s: one round per frame

function buildStraightPlan(budget) {
  const total = state.rounds;
  const players = state.summary.num_players;
  const crowded = Math.max(10, players / 4);
  let openingEnd = 0;
  const elims = state.elimSorted || [];
  for (let i = 0; i < elims.length; i++) {
    if (players - (i + 1) <= crowded) { openingEnd = Math.min(elims[i].round, total); break; }
  }
  if (players <= crowded) openingEnd = 0;
  const straight = Math.max(MIN_SCALED_SPEED, total / budget);
  // One round per frame while crowded, but never more than OPENING_SHARE of
  // the budget: a 1000-deck field is crowded for tens of thousands of rounds,
  // and at 60 rnd/s that opening alone outlasts the whole budget.
  const openingSpeed = Math.min(straight, Math.max(FRAME_RATE, openingEnd / (OPENING_SHARE * budget)));
  const openingSecs = openingEnd / openingSpeed;
  const restSpeed = openingEnd < total
    ? Math.max(MIN_SCALED_SPEED, (total - openingEnd) / Math.max(budget - openingSecs, 0.5 * budget))
    : straight;
  const spans = [];
  if (openingEnd > 0) spans.push({ from: 0, to: openingEnd, phase: "opening", speed: openingSpeed });
  spans.push({ from: openingEnd, to: total, phase: "duel", speed: restSpeed });
  return { spans, duelSpeed: restSpeed, openingSecs, phased: false };
}

function playbackPlan(value) {
  if (!value.startsWith("d")) return null;
  if (!state || state.game !== "war" || state.mode !== "full" || !state.elimSorted) return null;
  state.plans ??= {};
  const key = value + (slowOpeningOn() ? ":phased" : ":straight");
  return (state.plans[key] ??= slowOpeningOn()
    ? { ...buildPlaybackPlan(Number(value.slice(1))), phased: true }
    : buildStraightPlan(Number(value.slice(1))));
}

function spanAt(plan, at) {
  const spans = plan.spans;
  let lo = 0, hi = spans.length - 1;
  while (lo < hi) {  // last span whose `from` is <= at
    const mid = (lo + hi + 1) >> 1;
    if (spans[mid].from <= at) lo = mid; else hi = mid - 1;
  }
  return spans[lo];
}

// Rounds/s at playhead position `at` for the selected speed.
function playSpeedAt(at) {
  const value = $("#speedSel").value;
  const plan = playbackPlan(value);
  return plan ? spanAt(plan, at).speed : speedFor(value);
}

function playSpeed() {
  return playSpeedAt(pos);
}

// How long playback takes, for the speed labels: "~33 s", "~15 min".
function fmtPlayTime(seconds) {
  if (seconds < 90) return `~${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 5400) return `~${Math.round(seconds / 60)} min`;
  if (seconds < 99 * 3600) return `~${(seconds / 3600).toFixed(1)} h`;
  return `~${Math.round(seconds / 86400)} d`;
}

// Seconds the whole game takes at a speed-select value.
function playTime(value) {
  const plan = playbackPlan(value);
  if (!plan) return state.rounds / speedFor(value);
  return plan.spans.reduce((secs, span) => secs + (span.to - span.from) / span.speed, 0);
}

// The label of one speed option for the loaded game. "10 rnd/s" means
// nothing for a 41,919-round game until you do the division, so both kinds
// read "<rate> · <duration>" the same way round: absolute speeds show how
// long THIS game takes, scaled speeds the rate they work out to. A short game
// hits the 3 rnd/s floor and finishes early; then its "game in ~N" says the
// real time ("game in ~33 s · 3 rnd/s"), not the budget it couldn't use.
function speedLabel(value, base) {
  const plan = playbackPlan(value);
  const speed = plan ? plan.duelSpeed : speedFor(value);
  const secs = playTime(value);
  if (!value.startsWith("d")) return `${base} · game in ${fmtPlayTime(secs)}`;
  const budget = Number(value.slice(1));
  const head = secs < 0.95 * budget ? `game in ${fmtPlayTime(secs)}` : base;
  return `${head} · ${fmtNum(Math.round(speed))} rnd/s${plan && plan.phased ? " in the duel" : ""}`;
}

// Relabel the speed options for the loaded game. Options that end up with
// the same label play the same way, so only one of them shows: the selected
// one if it is among them (the default never disappears), else the first.
function updateSpeedLabels() {
  const full = state && state.mode === "full";
  const select = $("#speedSel");
  const groups = new Map();
  for (const option of select.options) {
    const base = (option.dataset.base ??= option.textContent);
    option.textContent = full ? speedLabel(option.value, base) : base;
    const group = groups.get(option.textContent) || [];
    group.push(option);
    groups.set(option.textContent, group);
  }
  for (const group of groups.values()) {
    const keep = group.find((option) => option.selected) || group[0];
    for (const option of group) {
      option.hidden = option !== keep;
      option.disabled = option !== keep;
    }
  }
}

function renderStats() {
  const { summary, stats } = state;
  const MASK = "?";  // suspense mode: outcome tiles stay masked until reveal
  const MASK_TIP = "revealed at the end, or Skip to results";
  const hide = state.suspense;
  const tileHtmlMasked = ([label, value, exact]) =>
    `<div class="tile"><div class="label">${label}</div>` +
    `<div class="value${value === MASK ? " masked" : ""}" ` +
    `title="${value === MASK ? MASK_TIP : exact ?? value}">${value}</div></div>`;
  let tiles;
  if (state.game === "blackjack") {
    const [best, bestTip] = bestSeatTile(summary);
    tiles = [
      ["Best seat", hide ? MASK : best, bestTip],
      ["Rounds", fmtNum(summary.rounds), fmt.format(summary.rounds)],
      ["Hands", fmtNum(stats.hands), fmt.format(stats.hands)],
      ["Table net", hide ? MASK : `${stats.net >= 0 ? "+" : ""}${fmt.format(stats.net)}u`],
      ["Blackjacks", hide ? MASK : fmt.format(stats.blackjacks)],
      ["Splits", hide ? MASK : fmt.format(stats.splits ?? 0)],
      ["Busts", hide ? MASK : fmt.format(stats.busts)],
      ["Seats / decks", `${summary.num_players} / ${summary.num_decks}`],
      ["Seed", String(summary.seed)],
    ];
  } else {
    const winnerName = summary.winner ? state.names[summary.winner] : "—";
    tiles = [
      ["Winner", hide ? MASK : summary.completed ? winnerName : "unfinished"],
      ["Rounds", fmtNum(summary.rounds), fmt.format(summary.rounds)],
      ["Wars", hide ? MASK : fmtNum(stats.wars), hide ? MASK : fmt.format(stats.wars)],
      ["Deepest war", hide ? MASK : stats.deepest_war ? `×${stats.deepest_war}` : "—"],
      ["Biggest pot", hide ? MASK : `${fmtNum(stats.biggest_pot)} cards`,
       hide ? MASK : `${fmt.format(stats.biggest_pot)} cards`],
      ["Players / cards", `${fmt.format(summary.num_players)} / ${fmtNum(stats.total_cards)}`,
       `${fmt.format(summary.num_players)} / ${fmt.format(stats.total_cards)}`],
      ["Seed", String(summary.seed)],
    ];
  }
  if (state.prepareMs !== undefined) tiles.push(["Simulated in", fmtMs(state.prepareMs)]);
  $("#stats").innerHTML = tiles.map(tileHtmlMasked).join("");
  fitTiles($("#stats"));
}

function buildGrid() {
  const grid = $("#grid");
  const dealerArea = $("#dealerArea");
  const count = Object.keys(state.names).length;
  $("#outStrip").hidden = true;
  $("#outStrip")._count = -1;
  $("#tableTitle")._in = undefined;
  $("#tableTitle").textContent = state.game === "blackjack"
    ? `The table — ${count} seat${count === 1 ? "" : "s"} vs the dealer`
    : `The table — ${count} players`;
  $("#tableHint").textContent = state.game === "blackjack"
    ? "" : "— under each card: cards held · rounds won";
  $("#elimDisplayLabel").hidden = state.game === "blackjack";
  grid.innerHTML = "";
  grid.classList.toggle("bj", state.game === "blackjack");
  if (state.game === "blackjack") {
    dealerArea.hidden = false;
    dealerArea.innerHTML =
      `<span class="dlabel">Dealer</span>` +
      `<div class="hand-cards" id="dealerCards"></div>` +
      `<span class="dtotal" id="dealerTotal"></span>`;
    for (const sid of Object.keys(state.names)) {
      const tile = document.createElement("div");
      tile.className = "player";
      tile.dataset.pid = sid;
      const strategy = STRATEGY_LABELS[state.strategies[sid]] || state.strategies[sid] || "";
      tile.innerHTML =
        `<div class="pname" title="${state.names[sid]}">${state.names[sid]}</div>` +
        `<div class="pstrat" title="${strategy}">${strategy}</div>` +
        `<div class="hand-cards"></div>` +
        `<div class="pmeta"></div>`;
      grid.appendChild(tile);
    }
    return;
  }
  dealerArea.hidden = true;
  for (const pid of Object.keys(state.names)) {
    const tile = document.createElement("div");
    tile.className = "player";
    tile.dataset.pid = pid;
    tile.innerHTML =
      `<div class="pname" title="${state.names[pid]}">${state.names[pid]}</div>` +
      `<img src="${CARD_BACK}" alt="">` +
      `<div class="pmeta" title="cards held · rounds won"></div>`;
    grid.appendChild(tile);
  }
}

function winsAt(round) {
  if (winsCache.round === round) return winsCache.wins;
  if (winsCache.round === round - 1) {
    const w = state.winners[round];
    if (w) winsCache.wins[w] = (winsCache.wins[w] || 0) + 1;
    winsCache.round = round;
    return winsCache.wins;
  }
  const wins = {};
  for (let r = 1; r <= round; r++) {
    const w = state.winners[r];
    if (w) wins[w] = (wins[w] || 0) + 1;
  }
  winsCache = { round, wins };
  return wins;
}

function describeRound(roundData, round) {
  if (!roundData) return `Cards dealt — ${state.summary.num_players} players, ${fmt.format(state.totalCards)} cards. Press play.`;
  const parts = [];
  if (roundData.win) {
    const { winner, cards, via } = roundData.win;
    let tail = "";
    if (via === "war") tail = ` <span class="war-flash">after a WAR${roundData.war && roundData.war.depth > 1 ? ` ×${roundData.war.depth}` : ""}</span>`;
    if (via === "forfeit") tail = " by forfeit";
    parts.push(`<span class="win-name">${state.names[roundData.win.winner]}</span> wins ${fmt.format(cards)} cards${tail}`);
  } else if (roundData.drawn) {
    parts.push(`<span class="war-flash">Drawn war</span> — table split between ${roundData.drawn.players.length} players`);
  }
  const out = roundData.elims.map((pid) => ({ place: state.standings.indexOf(pid) + 1, name: state.names[pid] }));
  if (out.length) parts.push(describeEliminations(out));
  return `Round ${fmt.format(round)}: ` + parts.join(" · ");
}

// The eliminations of one round, for the banner. Up to three are named;
// more are counted, with their places as a range when the places run
// without a gap ("210 players eliminated (#791–#1000)"), or the first three
// and "and N more" when they don't. `out` is [{place, name}].
const NAMED_ELIMINATIONS = 3;

function describeEliminations(out) {
  if (out.length <= NAMED_ELIMINATIONS) {
    return out.map(({ place, name }) => `${name} eliminated (#${place})`).join(" · ");
  }
  const places = out.map((e) => e.place).sort((a, b) => a - b);
  const first = places[0], last = places[places.length - 1];
  const contiguous = last - first === places.length - 1;
  const which = contiguous
    ? `#${first}–#${last}`
    : places.slice(0, NAMED_ELIMINATIONS).map((p) => `#${p}`).join(", ") +
      ` and ${fmt.format(places.length - NAMED_ELIMINATIONS)} more`;
  return `${fmt.format(out.length)} players eliminated (${which})`;
}

function render(round) {
  current = round;
  $("#scrubber").value = round;
  const label = $("#roundLabel");
  label.textContent = `Round ${fmtNum(round)} / ${fmtNum(state.rounds)}`;
  label.title = `Round ${fmt.format(round)} of ${fmt.format(state.rounds)}`;
  if (state.suspense && round >= state.rounds) revealResults();
  if (state.game === "blackjack") {
    renderBlackjackRound(round);
    // In-browser sessions paint when the worker answers, as War's do below.
    const banner = $("#banner");
    banner.classList.toggle("stale", banner._round !== round);
    if (state.suspense) drawChart(); else drawOverlay();  // live axis follows the playhead
    return;
  }
  renderWarRound(round);
  // In-browser games paint each round when the worker answers, one request
  // at a time; at high speed the playhead runs ahead of the banner, which is
  // dimmed until it describes the round on screen again.
  const banner = $("#banner");
  banner.classList.toggle("stale", banner._round !== round);
  if (state.suspense) drawChart(); else drawOverlay();
}

function renderWarRound(round) {
  // v1 has the whole round index in memory; v2 asks the worker for it and
  // paints when the answer comes back.
  if (state.engine === "v2") {
    requestV2Round(round);
    return;
  }
  paintWarRound(round, round > 0 ? state.perRound[round] : null, winsAt(round));
}

function paintWarRound(round, roundData, wins) {
  const warPlayers = roundData?.war ? new Set(roundData.war.players) : null;
  const linger = elimHideAfter();
  if (!state.rankOf) state.rankOf = new Map(state.standings.map((pid, i) => [pid, i + 1]));

  // At 1000 tiles, touching every tile every frame is the frame budget. Each
  // tile remembers what it last painted and is skipped when nothing changed
  // -- in a long game that is every eliminated tile, which is most of them.
  for (const tile of $("#grid").children) {
    const pid = Number(tile.dataset.pid);
    const outAt = state.elimRound[pid];
    const out = outAt !== undefined && outAt <= round;
    const hidden = out && linger !== null && round >= outAt + linger;
    const winner = roundData?.win?.winner === pid;
    const war = !out && !!warPlayers?.has(pid);
    let src, text;
    if (out) {
      src = CARD_BACK;
      text = `#${state.rankOf.get(pid) || "?"}`;
    } else {
      const face = roundData?.faces[pid];
      src = face ? cardUrl(face) : CARD_BACK;
      const count = round === 0 ? state.initialCounts[pid] : roundData?.counts?.[pid] ?? 0;
      text = `${fmtNum(count)} · ${fmtNum(wins[pid] || 0)}W`;
    }
    const sig = `${hidden}|${out}|${winner}|${war}|${src}|${text}`;
    if (tile._sig === sig) continue;
    tile._sig = sig;
    tile.hidden = hidden;
    tile.classList.toggle("out", out);
    tile.classList.toggle("winner", winner);
    tile.classList.toggle("war", war);
    const img = tile.querySelector("img");
    if (img.getAttribute("src") !== src) img.src = src;
    tile.querySelector(".pmeta").textContent = text;
  }
  renderOutStrip(round);
  const banner = $("#banner");
  banner.innerHTML = describeRound(roundData, round);
  banner._round = round;
  banner.classList.toggle("stale", round !== current);
}

// The out-strip: in "collapse into a strip" mode, eliminated players leave
// the grid and stack up here as compact placement chips — the active table
// stays a clean block that shrinks as the field thins, instead of a sea of
// grayed-out tiles at 200 players. Newest elimination first. Rebuilt only
// when the set changes; eliminations are monotonic in round, so the count
// identifies the set (scrubbing back shrinks it again).
function renderOutStrip(round) {
  const strip = $("#outStrip");
  const out = state.elimSorted.filter((e) => e.round <= round);
  const total = Object.keys(state.names).length;
  const title = $("#tableTitle");
  const inCount = total - out.length;
  if (title._in !== inCount) {
    title._in = inCount;
    title.textContent = out.length > 0
      ? `The table — ${fmt.format(inCount)} of ${fmt.format(total)} still in`
      : `The table — ${total} players`;
  }
  const show = elimMode() === "strip" && out.length > 0;
  if (!show) {
    strip.hidden = true;
    strip._count = -1;
    return;
  }
  strip.hidden = false;
  if (strip._count === out.length) return;
  strip._count = out.length;
  strip.innerHTML =
    `<span class="out-label">Out · ${fmtNum(out.length)}</span>` +
    out.slice().reverse().map(({ player, round: r }) =>
      `<span class="out-chip" title="eliminated round ${fmt.format(r)}">` +
      `<b>#${state.standings.indexOf(player) + 1}</b> ${state.names[player]}</span>`)
      .join("");
}

const OUTCOME_LABELS = { win: "Win", blackjack: "Blackjack!", lose: "Lose", bust: "Bust", push: "Push" };

function renderBlackjackRound(round) {
  // As in War: v1 holds every round in memory, v2 asks the worker.
  if (state.engine === "v2") {
    requestV2Round(round);
    return;
  }
  paintBlackjackRound(round, round > 0 ? state.perRound[round] : null);
}

function paintBlackjackRound(round, roundData) {
  const dealerCards = $("#dealerCards");
  const dealerTotal = $("#dealerTotal");
  let dealerHtml = "", dealerText = "";
  if (roundData) {
    dealerHtml = roundData.dealer
      .map((entry) => `<img src="${entry.faceUp || roundData.dealerRevealed ? cardUrl(entry.card) : CARD_BACK}" alt="">`)
      .join("");
    const anyResult = Object.values(roundData.results).flat()[0];
    dealerText = roundData.dealerRevealed && anyResult ? String(anyResult.dealerTotal) : "?";
  }
  if (dealerCards._html !== dealerHtml) {
    dealerCards._html = dealerHtml;
    dealerCards.innerHTML = dealerHtml;
  }
  dealerTotal.textContent = dealerText;
  const outcomeClass = (r) =>
    r.outcome === "win" || r.outcome === "blackjack" ? "o-win"
      : r.outcome === "lose" || r.outcome === "bust" ? "o-lose" : "o-push";
  // At 1,000 tiles, rewriting every tile's HTML each round is the frame
  // budget. As in paintWarRound, each tile remembers what it last painted and
  // its DOM is touched only when that changed.
  for (const tile of $("#grid").children) {
    const sid = tile.dataset.pid;
    const hands = roundData?.hands[sid] || [];
    const results = roundData?.results[sid] || [];
    const handsHtml = hands
      .map((cards, hi) => {
        const r = results[hi];
        const cls = r ? outcomeClass(r).replace("o-", "h-") : "";
        return `<span class="bjhand ${cls}">` +
          cards.map((card) => `<img src="${cardUrl(card)}" alt="">`).join("") +
          `</span>`;
      })
      .join("");
    let metaHtml = "±0u";
    if (roundData) {
      const bankroll = roundData.bankrolls?.[sid] ?? 0;
      const perHand = results
        .map((r) => `${r.playerTotal} <span class="outcome ${outcomeClass(r)}">${OUTCOME_LABELS[r.outcome]}</span>`)
        .join(" / ");
      metaHtml = `${perHand} · ${bankroll >= 0 ? "+" : ""}${bankroll}u`;
    }
    if (tile._hands !== handsHtml) {
      tile._hands = handsHtml;
      tile.querySelector(".hand-cards").innerHTML = handsHtml;
    }
    if (tile._meta !== metaHtml) {
      tile._meta = metaHtml;
      tile.querySelector(".pmeta").innerHTML = metaHtml;
    }
  }
  const banner = $("#banner");
  banner.innerHTML = describeBlackjackRound(roundData, round);
  banner._round = round;
  banner.classList.toggle("stale", round !== current);
}

function describeBlackjackRound(roundData, round) {
  if (!roundData) {
    return `Session start — ${state.summary.num_players} seat(s) vs the dealer, ` +
      `${state.summary.num_decks}-deck shoe. Press play.`;
  }
  const outcomes = Object.values(roundData.results).flat();
  const wins = outcomes.filter((r) => r.outcome === "win" || r.outcome === "blackjack").length;
  const losses = outcomes.filter((r) => r.outcome === "lose" || r.outcome === "bust").length;
  const pushes = outcomes.length - wins - losses;
  const net = Math.round(outcomes.reduce((sum, r) => sum + r.payout, 0) * 10) / 10;
  const parts = [
    `${wins} won · ${losses} lost · ${pushes} push${pushes === 1 ? "" : "es"}`,
    `table ${net >= 0 ? "+" : ""}${net}u this round`,
  ];
  if (outcomes.some((r) => r.outcome === "blackjack")) parts.push(`<span class="win-name">Blackjack!</span>`);
  if (roundData.splits) parts.push(`${roundData.splits} split${roundData.splits > 1 ? "s" : ""}`);
  if (roundData.shuffled) parts.push("shoe reshuffled");
  return `Round ${fmt.format(round)}: ` + parts.join(" · ");
}

function renderElimFeed() {
  const feed = $("#elimFeed");
  feed.innerHTML = state.eliminations
    .map(({ round, player }) => {
      const place = state.standings.indexOf(player) + 1;
      return `<li><span class="rnd" title="round ${fmt.format(round)}">Round ${fmtNum(round)}</span> — ${state.names[player]} out (#${place})</li>`;
    })
    .join("");
}

// --------------------------------------------------------------- playback

function seek(round) {
  if (!reelJumping && reel) setReel(null);  // manual navigation ends the reel
  round = Math.max(0, Math.min(state.rounds, Math.round(round)));
  pos = round;
  if (round !== current) render(round);
}

function pause() {
  playing = false;
  if (reel) setReel(null);
  const btn = $("#playBtn");
  if (btn) btn.textContent = "▶";
  const note = $("#pauseNote");
  if (note) note.hidden = true;
}

function togglePlay() {
  if (!state || state.mode !== "full") return;
  if (playing) { pause(); return; }
  if (pos >= state.rounds) seek(0);
  playing = true;
  lastTs = 0;
  $("#playBtn").textContent = "⏸";
  requestAnimationFrame(tick);
}

function tick(ts) {
  if (!playing) return;
  if (!lastTs) lastTs = ts;
  const dt = (ts - lastTs) / 1000;
  lastTs = ts;
  let next;
  if (reel) {
    next = Math.min(pos + REEL_SPEED * dt, state.rounds);
  } else {
    // Advance span by span: a frame that crosses into a slower span spends
    // the remaining time at that span's speed, so a long frame never skips
    // the opening.
    const plan = playbackPlan($("#speedSel").value);
    let left = dt;
    next = pos;
    for (let guard = 0; left > 0 && next < state.rounds && guard < 64; guard++) {
      const span = plan ? spanAt(plan, next) : null;
      const speed = span ? span.speed : speedFor($("#speedSel").value);
      const edge = span ? span.to : state.rounds;
      const step = Math.min(speed * left, edge - next);
      left -= step / speed;
      next += step;
    }
    next = Math.min(next, state.rounds);
  }

  if (reel && next >= reel.until) {
    // Land on the moment's last round (so it actually renders — the finale
    // hook included), then cut to the next moment or stop.
    pos = reel.until;
    if (Math.floor(pos) !== current) render(Math.floor(pos));
    if (pos >= state.rounds || !advanceReel()) {
      pause();
      return;
    }
    requestAnimationFrame(tick);
    return;
  }

  if (!reel && state.game === "war" && $("#pauseElim").checked) {
    const from = Math.floor(pos);
    const hit = state.elimSorted.find((e) => e.round > from && e.round <= Math.floor(next));
    if (hit && hit.round < state.rounds) {  // final elimination = game over, no need to pause
      pos = hit.round;
      render(hit.round);
      pause();
      $("#pauseNote").hidden = false;  // say WHY playback stopped
      return;
    }
  }
  pos = next;
  const round = Math.floor(pos);
  if (round !== current) render(round);
  if (pos >= state.rounds) { pause(); return; }
  requestAnimationFrame(tick);
}

// ------------------------------------------------------------------ chart

function highlightN() {
  return Math.min(highlightPref(), state.summary.num_players);
}

function highlightStyle(index) {
  const hue = PALETTE[index % PALETTE.length];
  const tier = Math.floor(index / PALETTE.length);
  return tier === 0 ? { color: hue, width: 2 } : { color: hue + "a6", width: 1.25 };
}

// Everyone ranked by what has happened up to `round`: players still in by
// cards held (bankroll for blackjack), then players already out, most recent
// first. An eliminated player's rank never changes again — it is their final
// place — so nothing here leaks the ending.
function rankingAt(round) {
  const { rounds: xs, series } = state.chartData;
  let i = sampleIndexAt(xs, round);
  if (xs[i] > round && i > 0) i--;
  const alive = [], out = [];
  for (const pid of Object.keys(series)) {
    const e = state.elimRound ? state.elimRound[pid] : undefined;
    if (e != null && e <= round) out.push([pid, e]);
    else alive.push([pid, series[pid][i] ?? -Infinity]);
  }
  alive.sort((a, b) => b[1] - a[1]);
  out.sort((a, b) => b[1] - a[1]);
  return alive.map((a) => a[0]).concat(out.map((o) => o[0]));
}

// While the outcome is hidden the colored lines are the leaders of the
// moment, not the finishers. Colors are sticky: a player takes a free color
// on entering the top N and keeps it until they fall well below the cutoff,
// so two players trading tenth place do not swap colors every frame.
// Scrubbing backwards rebuilds the assignment from scratch (deterministic).
function liveHighlights(round) {
  const n = highlightN();
  const hl = (state.hl ??= { map: new Map(), at: -1, n: 0, cache: null });
  if (hl.cache && hl.cache.round === round && hl.cache.n === n) return hl.cache.list;
  if (round < hl.at || hl.n !== n) { hl.map.clear(); hl.n = n; }
  hl.at = round;
  const ranking = rankingAt(round);
  const rankOf = new Map(ranking.map((pid, i) => [pid, i]));
  const margin = Math.max(2, Math.round(n * 0.3));
  for (const pid of [...hl.map.keys()]) {
    if ((rankOf.get(pid) ?? Infinity) >= n + margin) hl.map.delete(pid);
  }
  const used = new Set(hl.map.values());
  for (let i = 0; i < n && i < ranking.length; i++) {
    const pid = ranking[i];
    if (hl.map.has(pid)) continue;
    if (hl.map.size >= n) {
      // Full: the worst-ranked member is a holder in the hysteresis band
      // (all n members inside the top n would leave no room for this one).
      let worst = null;
      for (const m of hl.map.keys()) {
        if (worst === null || (rankOf.get(m) ?? Infinity) > (rankOf.get(worst) ?? Infinity)) worst = m;
      }
      if ((rankOf.get(worst) ?? Infinity) < n) break;
      used.delete(hl.map.get(worst));
      hl.map.delete(worst);
    }
    let k = 0;
    while (used.has(k)) k++;
    used.add(k);
    hl.map.set(pid, k);
  }
  const list = [...hl.map]
    .sort((a, b) => rankOf.get(a[0]) - rankOf.get(b[0]))
    .map(([pid, k]) => ({ pid: Number(pid), rank: rankOf.get(pid) + 1, ...highlightStyle(k) }));
  hl.cache = { round, n, list };
  return list;
}

function topSeries() {
  if (state.mode === "full" && state.suspense) return liveHighlights(Math.floor(pos));
  return state.standings.slice(0, highlightN()).map((pid, i) => ({ pid, rank: i + 1, ...highlightStyle(i) }));
}

function renderLegend() {
  const top = topSeries();
  const others = state.summary.num_players - top.length;
  // A Blackjack seat's line is only readable next to the strategy it played.
  const strategyOf = (pid) => {
    if (state.game !== "blackjack" || !state.strategies) return "";
    const name = state.strategies[pid];
    return name ? ` <span class="hint">· ${STRATEGY_LABELS[name] || name}</span>` : "";
  };
  let html = top
    .map(({ pid, color }) =>
      `<span class="chip"><i style="background:${color}"></i>${state.names[pid]}${strategyOf(pid)}</span>`)
    .join("");
  state.legendKey = top.map((t) => t.pid + t.color).join();
  if (others > 0) html += `<span class="chip"><i style="background:${FIELD}"></i>Field (${others} other${others === 1 ? "" : "s"})</span>`;
  $("#legend").innerHTML = html;
  // While the outcome is hidden the colored lines are the leaders of the
  // moment (see liveHighlights), so a player's color can change mid-game.
  const live = state.mode === "full" && state.suspense && others > 0;
  $("#colorCaption").hidden = !live;
  if (live) {
    $("#colorCaption").textContent =
      `Colors follow the current top ${highlightN()}; a player can change color as the lead changes.`;
  }
}

// Numbers in boxes are compact ("7.07M", "45.2k"); numbers in sentences are
// exact ("7,070,047"). Three significant figures, trailing zeros dropped,
// exact below 10,000. The exact value belongs in the tooltip.
function fmtNum(n) {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n < 0) return "-" + fmtNum(-n);
  const sig = (v) => {
    const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2;
    return String(Number(v.toFixed(digits)));
  };
  if (n >= 1e9) return sig(n / 1e9) + "B";
  if (n >= 1e6) return sig(n / 1e6) + "M";
  if (n >= 1e4) return sig(n / 1e3) + "k";
  return fmt.format(Math.round(n));
}
const compact = fmtNum;

function setupCanvas(canvas) {
  const rect = canvas.parentElement.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return [ctx, rect.width, rect.height];
}

// Index of the first chart sample at or past `round`.
function sampleIndexAt(xs, round) {
  let lo = 0, hi = xs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] < round) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// Round a value up to the next 5% step, so an axis that follows the playhead
// moves in a couple of hundred jumps per game instead of one per frame (the
// field layer is redrawn whenever the axes move).
function snapUp(v) {
  return Math.ceil(Math.pow(1.05, Math.ceil(Math.log(Math.max(v, 1)) / Math.log(1.05))));
}

// Largest card count held by anyone at or before sample i, for every i, so
// the live y-axis can read "the biggest stack so far" in O(1) per frame.
function chartPrefixMax() {
  if (state.chartPrefixMax) return state.chartPrefixMax;
  const { rounds: xs, series } = state.chartData;
  const out = new Float64Array(xs.length);
  for (const values of Object.values(series)) {
    for (let i = 0; i < xs.length; i++) {
      const v = values[i];
      if (v == null) break;
      if (v > out[i]) out[i] = v;
    }
  }
  for (let i = 1; i < out.length; i++) if (out[i - 1] > out[i]) out[i] = out[i - 1];
  return (state.chartPrefixMax = out);
}

const MIN_VISIBLE_SAMPLES = 12;

function drawChart() {
  const [ctx, width, height] = setupCanvas($("#chart"));
  const { rounds: xs, series } = state.chartData;
  // Suspense on a big game: against a fixed full-game axis the reveal edge
  // moves invisibly (round 400 of 300,000 is half a pixel). So while the
  // outcome is hidden, both axes span only the revealed portion and grow
  // with the playhead — a live feed — then snap to the full game on reveal.
  // The x window keeps at least MIN_VISIBLE_SAMPLES samples on screen; the
  // samples are dense through the opening (chartSampleRounds), so early in
  // the game that floor is a dozen rounds, not a hundred thousand.
  let xMax = Math.max(state.rounds, 1);
  let { yMin, yMax } = state.chartRange;
  const live = state.suspense && state.mode === "full";
  if (live) {
    const at = sampleIndexAt(xs, pos);
    const floorX = xs[Math.min(at + MIN_VISIBLE_SAMPLES, xs.length - 1)];
    xMax = Math.min(Math.max(state.rounds, 1), snapUp(Math.max(pos * 1.25, floorX, MIN_VISIBLE_SAMPLES)));
    if (state.game === "war") {
      // With 200 players every line starts at 1/200 of the shoe; against a
      // full-shoe axis the opening is a flat smear along the bottom. So the
      // y-axis starts at a few opening stacks and rises with the leader.
      const biggest = chartPrefixMax()[Math.min(at, xs.length - 1)];
      const start = Math.max(...Object.values(state.initialCounts || { a: 1 })) * 2.5;
      yMax = Math.min(state.chartRange.yMax, snapUp(Math.max(biggest * 1.15, start, 10)));
    }
  }
  const pad = { left: 46, right: 12, top: 8, bottom: 22 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const x = (r) => pad.left + (r / xMax) * plotW;
  const y = (v) => pad.top + (1 - (v - yMin) / (yMax - yMin)) * plotH;
  chartScale = { x, y, xs, xMax, yMax, pad, width, height };

  ctx.clearRect(0, 0, width, height);
  ctx.font = "11px system-ui, sans-serif";

  // gridlines + y labels
  ctx.strokeStyle = "#2c2c2a";
  ctx.fillStyle = "#898781";
  ctx.lineWidth = 1;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const gridYs = [];
  for (const v of valueTicks(yMin, yMax, 4)) {
    ctx.beginPath();
    ctx.moveTo(pad.left, y(v));
    ctx.lineTo(width - pad.right, y(v));
    ctx.stroke();
    ctx.fillText(compact(v), pad.left - 6, y(v));
    gridYs.push(y(v));
  }
  chartScale.gridYs = gridYs;
  if (yMin < 0) {
    // emphasize break-even
    ctx.strokeStyle = "#54534f";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(pad.left, y(0));
    ctx.lineTo(width - pad.right, y(0));
    ctx.stroke();
    ctx.setLineDash([]);
  }
  // x labels
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (const r of valueTicks(0, xMax, 6)) {
    ctx.fillText(compact(r), x(r), height - pad.bottom + 6);
  }

  const drawSeries = (pid, color, lineWidth) => {
    const values = series[pid];
    if (!values) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < xs.length; i++) {
      if (values[i] == null) break; // series ends at elimination
      if (!started) { ctx.moveTo(x(xs[i]), y(values[i])); started = true; }
      else ctx.lineTo(x(xs[i]), y(values[i]));
    }
    ctx.stroke();
  };

  const top = topSeries();
  const topIds = new Set(top.map((t) => String(t.pid)));
  // Clip to the plot: on the live axes a future value can sit above yMax or
  // past xMax, and the suspense mask only covers the plot itself.
  ctx.save();
  ctx.beginPath();
  ctx.rect(pad.left, pad.top - 2, plotW + pad.right, plotH + 4);
  ctx.clip();
  drawField(ctx, width, height, xMax, series, topIds, x, y, xs);
  for (let i = top.length - 1; i >= 0; i--) drawSeries(String(top[i].pid), top[i].color, top[i].width);
  ctx.restore();
  if (top.map((t) => t.pid + t.color).join() !== state.legendKey) renderLegend();
  drawOverlay();
}

// The field: every series that is not one of the top few, in one muted
// color. With 1000 players that is 1000 polylines, so it is stroked into an
// offscreen canvas and blitted, redrawn only when the axes move. In suspense
// the x axis grows with the playhead; drawChart snaps it to 5% steps, which
// turns thousands of redraws into a couple of hundred across a whole game.
// Series stop at their elimination and the loop stops past the window, so
// the cost is bounded by points actually on screen.
let fieldCache = null;

function drawField(ctx, width, height, xMax, series, topIds, x, y, xs) {
  const key = `${loadGen}|${width}|${height}|${xMax}|${chartScale.yMax}|${[...topIds].join(",")}`;
  if (!fieldCache || fieldCache.key !== key) {
    const layer = fieldCache?.layer || document.createElement("canvas");
    if (layer.width !== ctx.canvas.width || layer.height !== ctx.canvas.height) {
      layer.width = ctx.canvas.width;
      layer.height = ctx.canvas.height;
    }
    const fctx = layer.getContext("2d");
    fctx.setTransform(1, 0, 0, 1, 0, 0);
    fctx.clearRect(0, 0, layer.width, layer.height);
    fctx.setTransform(ctx.getTransform());
    fctx.strokeStyle = FIELD;
    fctx.lineWidth = 1;
    fctx.beginPath();
    for (const pid of Object.keys(series)) {
      if (topIds.has(pid)) continue;
      const values = series[pid];
      let started = false;
      for (let i = 0; i < xs.length; i++) {
        if (values[i] == null) break;
        if (!started) { fctx.moveTo(x(xs[i]), y(values[i])); started = true; }
        else fctx.lineTo(x(xs[i]), y(values[i]));
        if (xs[i] > xMax) break;
      }
    }
    fctx.stroke();
    fieldCache = { key, layer };
  }
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(fieldCache.layer, 0, 0);
  ctx.restore();
}

function drawOverlay() {
  if (!chartScale) return;
  const [ctx, width, height] = setupCanvas($("#overlay"));
  const { x, pad } = chartScale;
  ctx.clearRect(0, 0, width, height);
  if (state.mode === "full" && state.suspense) {
    // Suspense: the chart is the biggest spoiler of all, so everything past
    // the playhead is papered over in the panel color — the line "draws
    // itself" as playback advances. Gridlines are re-stroked so the covered
    // region still looks like an empty plot, not a hole.
    const xp = Math.max(pad.left, Math.min(x(pos), width - pad.right));
    ctx.fillStyle = "#1a1a19";  // --surface (committed dark theme)
    // Mask to the canvas edge, not just the plot edge: on a zoomed axis the
    // series overdraws into the right padding, and a sliver would spoil.
    ctx.fillRect(xp, pad.top - 4, width - xp, height - pad.top - pad.bottom + 8);
    ctx.strokeStyle = "#2c2c2a";  // --grid-line
    ctx.lineWidth = 1;
    for (const gy of chartScale.gridYs || []) {
      ctx.beginPath();
      ctx.moveTo(xp, gy);
      ctx.lineTo(width - pad.right, gy);
      ctx.stroke();
    }
  }
  if (state.mode === "full") {
    ctx.strokeStyle = "#c3c2b7";
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x(pos), pad.top);
    ctx.lineTo(x(pos), height - pad.bottom);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (hoverX !== null) {
    ctx.strokeStyle = "rgba(137,135,129,0.6)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hoverX, pad.top);
    ctx.lineTo(hoverX, height - pad.bottom);
    ctx.stroke();
  }
}

function chartRoundAt(px) {
  const { pad, width, xMax } = chartScale;
  const frac = (px - pad.left) / (width - pad.left - pad.right);
  return Math.max(0, Math.min(xMax, frac * xMax));
}

function handleChartHover(event) {
  if (!chartScale || !state) return;
  const rect = $("#overlay").getBoundingClientRect();
  let px = event.clientX - rect.left;
  // In suspense the future is masked; don't let the tooltip read through it.
  if (state.mode === "full" && state.suspense) px = Math.min(px, chartScale.x(pos));
  hoverX = px;
  const round = chartRoundAt(px);
  const { xs } = chartScale;
  // nearest sample index
  let lo = 0, hi = xs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] < round) lo = mid + 1; else hi = mid;
  }
  const idx = lo > 0 && Math.abs(xs[lo - 1] - round) < Math.abs(xs[lo] - round) ? lo - 1 : lo;

  const tooltip = $("#tooltip");
  const top = topSeries();
  const shown = top.slice(0, 10);
  let rows = shown
    .map(({ pid, color }) => {
      const value = state.chartData.series[pid]?.[idx];
      const text = value == null ? "out" : fmtNum(value);
      return `<div><span class="dot" style="background:${color}"></span>${state.names[pid]}: <span class="t-val">${text}</span></div>`;
    })
    .join("");
  if (top.length > shown.length) rows += `<div class="t-round">+${top.length - shown.length} more highlighted</div>`;
  tooltip.innerHTML = `<div class="t-round">Round ${fmtNum(xs[idx])}</div>${rows}`;
  tooltip.hidden = false;
  const wrapRect = $("#chartWrap").getBoundingClientRect();
  const flip = px > wrapRect.width - 170;
  tooltip.style.left = flip ? `${px - tooltip.offsetWidth - 12}px` : `${px + 12}px`;
  tooltip.style.top = "12px";
  drawOverlay();
}

// ------------------------------------------------------------------ batch

async function runBatch() {
  const players = Number($("#players").value);
  const decks = Number($("#decks").value);
  const games = Number($("#games").value);
  const rounds = Number($("#rounds").value);
  // Refused here, before anything is sent or cleared: the server would
  // refuse the same batch with the same words.
  const problem = gameType === "blackjack"
    ? blackjackShoeProblem(players, decks) || blackjackBudgetProblem(players, rounds, games)
    : warDealProblem(players, decks);
  if (problem) {
    showError(problem);
    return;
  }
  const button = $("#simulateBtn");
  claimRun();
  button.textContent = "Running batch…";
  // Clear the previous run the moment a new one starts — stale results under
  // a multi-minute batch look exactly like a finished page.
  batchData = null;
  showResults();
  try {
    const seed = takeSeed();
    const payload = { game: gameType, players, decks, games, seed: seed ?? "" };
    if (gameType === "blackjack") {
      if (seed !== null) payload.seed = engineSeed(seed);
      payload.rounds = rounds;
      payload.strategies = selectedStrategies();
    } else {
      payload.max_rounds = roundCap();
    }
    // Blackjack work is hands: every seat plays every round of every game.
    // The note expects the native runner; the stream may say otherwise.
    const hands = players * rounds * games;
    loadingAbort = new AbortController();
    showLoading(
      `Running ${fmt.format(payload.games)} ${gameType} ${payload.games === 1 ? "game" : "games"}…`,
      largeBatchNote(payload.game, games, hands, "v2"));
    // The stream route sends live progress; the buffered route stays as a
    // fallback for anything without ReadableStream response bodies.
    const streaming = typeof ReadableStream === "function";
    const response = await fetch(streaming ? "/api/batch/stream" : "/api/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: loadingAbort.signal,
    });
    let data;
    if (streaming && response.ok && response.body) {
      const unit = gameType === "blackjack" ? "sessions" : "games";
      data = await readBatchStream(response,
        (done, total) => updateLoadingProgress(done, total, unit),
        (engine) => setLoadingNote(largeBatchNote(payload.game, games, hands, engine)));
    } else {
      data = await response.json();
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    }
    batchData = data;
    renderBatch();
    writeRunUrl(batchRunConfig(payload, data));
  } catch (error) {
    showError(error.name === "AbortError"
      ? "Batch canceled. The server drops the batch's queued work; only games already running finish."
      : error.message);
  } finally {
    hideLoading();
    replaceUrlNext = false;
    historyNav = false;
    button.disabled = false;
    button.textContent = mode === "batch" ? "Run batch" : "Simulate";
  }
}

function tileHtml([label, value, exact]) {
  return `<div class="tile"><div class="label">${label}</div><div class="value" title="${exact ?? value}">${value}</div></div>`;
}

// A value that would clip steps down a font size (twice if needed) — the
// tester's "+124 / -1…" tiles were cut off at full size with room below.
function fitTiles(container) {
  for (const value of container.querySelectorAll(".tile .value")) {
    value.classList.remove("fit-small", "fit-tiny");
    if (value.scrollWidth > value.clientWidth) value.classList.add("fit-small");
    if (value.scrollWidth > value.clientWidth) {
      value.classList.replace("fit-small", "fit-tiny");
    }
  }
}

function signed(n) {
  return `${n >= 0 ? "+" : ""}${fmt.format(Math.round(n * 10) / 10)}`;
}

// Outlier table columns, one list per game. The header row and each body
// cell's data-label (the label a phone shows beside the value) both come
// from it; the type and Replay columns have no name.
const OUTLIER_COLUMNS = {
  war: ["", "Seed", "Rounds", "Wars", "Deepest", "Biggest pot", "Winner", ""],
  blackjack: ["", "Seed", "Session net", "Best seat", "Worst seat", ""],
};

function outlierHead(columns) {
  return `<tr role="row">${columns.map((name) => `<th role="columnheader">${name}</th>`).join("")}</tr>`;
}

// cells: one [html, attributes] pair per column, in the list's order.
function outlierRow(columns, cells) {
  const tds = cells.map(([html, attrs], i) => {
    const label = columns[i] ? ` data-label="${columns[i]}"` : "";
    return `<td role="cell"${label}${attrs ? ` ${attrs}` : ""}>${html}</td>`;
  });
  return `<tr role="row">${tds.join("")}</tr>`;
}

let batchNoteText = null;

function renderBatch() {
  showResults();
  if (batchData.game === "blackjack") {
    batchNoteText = null;
    $("#batchNote").hidden = true;
    renderBlackjackBatch();
    return;
  }
  const { config, aggregate: agg, elapsed } = batchData;
  $("#evSection").hidden = true;
  $("#seatSection").hidden = false;
  const unfinished = agg.unfinished || 0;
  batchNoteText = unfinished > 0
    ? `⚠ ${fmt.format(unfinished)} of ${fmt.format(agg.games)} games hit the ` +
      `${fmt.format(config.max_rounds)}-round cap and were stopped unfinished. ` +
      `They're excluded from the distribution and wars-per-game statistics below ` +
      `(which are therefore biased toward shorter games) but still listed under ` +
      `outliers. Raise "Max rounds" to let them finish.`
    : null;
  $("#batchNote").textContent = batchNoteText || "";
  $("#batchNote").hidden = !batchNoteText;
  $("#histTitle").textContent = unfinished > 0
    ? "Game length distribution (completed games only)"
    : "Game length distribution";
  $("#outlierHead").innerHTML = outlierHead(OUTLIER_COLUMNS.war);
  const r = agg.rounds;
  const tiles = [
    ["Games", agg.completed === agg.games ? fmtNum(agg.games) : `${fmtNum(agg.completed)}/${fmtNum(agg.games)}`,
     agg.completed === agg.games ? fmt.format(agg.games) : `${fmt.format(agg.completed)}/${fmt.format(agg.games)}`],
    ["Mean rounds", `${fmtNum(r.mean)} ±${fmtNum(r.stdev)}`,
     `${fmt.format(Math.round(r.mean))} ±${fmt.format(Math.round(r.stdev))}`],
    ["Median rounds", fmtNum(r.median), fmt.format(Math.round(r.median))],
    ["Range", `${fmtNum(r.min)}–${fmtNum(r.max)}`, `${fmt.format(r.min)}–${fmt.format(r.max)}`],
    ["Wars / game", fmtNum(agg.mean_wars), fmt.format(Math.round(agg.mean_wars))],
    ["Deepest war", `×${agg.deepest_war}`],
    ["Biggest pot", `${fmtNum(agg.biggest_pot)} cards`, `${fmt.format(agg.biggest_pot)} cards`],
    [`Games / sec (${elapsed.toFixed(1)}s total)`, `${compact(Math.round(agg.games / elapsed))}/s`],
    ["Base seed", String(config.base_seed)],
  ];
  $("#batchStats").innerHTML = tiles.map(tileHtml).join("");
  fitTiles($("#batchStats"));
  const totalCards = config.total_cards ?? config.decks * 52;
  const caption = seatBiasCaption(config.players, totalCards / 52);
  $("#seatCaption").textContent = caption || "";
  $("#seatCaption").hidden = !caption;
  const finished = batchData.games.filter((g) => g.completed);
  histValues = (finished.length ? finished : batchData.games).map((g) => g.rounds);
  drawHistogram();
  drawSeatChart();
  renderOutliers();
}

function renderBlackjackBatch() {
  const { config, aggregate: agg, elapsed } = batchData;
  $("#evSection").hidden = false;
  $("#seatSection").hidden = true;
  $("#histTitle").textContent = "Session net distribution (units)";
  $("#outlierHead").innerHTML = outlierHead(OUTLIER_COLUMNS.blackjack);
  const s = agg.session_net;
  const tiles = [
    ["Sessions", fmtNum(agg.games), fmt.format(agg.games)],
    ["Hands", fmtNum(agg.hands), fmt.format(agg.hands)],
    ["Overall EV", `${(agg.ev * 100).toFixed(2)}%`],
    ["Net units", `${signed(agg.net)}u`],
    ["Session net (mean ± spread)", `${signed(s.mean)} ±${fmt.format(Math.round(s.stdev))}u`],
    ["Best / worst session", `${signed(s.max)} / ${signed(s.min)}u`],
    [`Hands / sec (${elapsed.toFixed(1)}s total)`, `${compact(Math.round(agg.hands / elapsed))}/s`],
    ["Base seed", String(config.base_seed)],
  ];
  $("#batchStats").innerHTML = tiles.map(tileHtml).join("");
  fitTiles($("#batchStats"));
  drawEVChart();
  histValues = batchData.games.map((g) => g.net);
  drawHistogram();
  renderBlackjackOutliers();
}

let evEntries = null;

function drawEVChart() {
  const [ctx, width, height] = setupCanvas($("#evChart"));
  evEntries = Object.entries(batchData.aggregate.per_strategy)
    .sort((a, b) => b[1].ev - a[1].ev);
  const evs = evEntries.map(([, entry]) => entry.ev);
  const pad = { left: 56, right: 12, top: 16, bottom: 24 };
  const yMax = Math.max(0.002, ...evs.map((v) => v * 1.25));
  const yMin = Math.min(-0.002, ...evs.map((v) => v * 1.25));
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const y = (v) => pad.top + (1 - (v - yMin) / (yMax - yMin)) * plotH;

  ctx.clearRect(0, 0, width, height);
  ctx.font = "11px system-ui, sans-serif";
  ctx.strokeStyle = "#2c2c2a";
  ctx.fillStyle = "#898781";
  ctx.lineWidth = 1;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (const v of valueTicks(yMin * 100, yMax * 100, 4)) {
    ctx.beginPath();
    ctx.moveTo(pad.left, y(v / 100));
    ctx.lineTo(width - pad.right, y(v / 100));
    ctx.stroke();
    ctx.fillText(`${v.toFixed(1)}%`, pad.left - 6, y(v / 100));
  }
  ctx.strokeStyle = "#c3c2b7";  // break-even baseline
  ctx.beginPath();
  ctx.moveTo(pad.left, y(0));
  ctx.lineTo(width - pad.right, y(0));
  ctx.stroke();

  const slot = plotW / evEntries.length;
  const barW = Math.min(90, slot * 0.55);
  evEntries.forEach(([name, entry], i) => {
    const x0 = pad.left + i * slot + (slot - barW) / 2;
    const top = Math.min(y(0), y(entry.ev));
    const h = Math.max(1, Math.abs(y(entry.ev) - y(0)));
    ctx.fillStyle = "#3987e5";
    ctx.beginPath();
    ctx.roundRect(x0, top, barW, h, entry.ev >= 0 ? [4, 4, 0, 0] : [0, 0, 4, 4]);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = entry.ev >= 0 ? "bottom" : "top";
    ctx.fillText(`${(entry.ev * 100).toFixed(2)}%`, x0 + barW / 2,
                 entry.ev >= 0 ? top - 3 : top + h + 3);
    ctx.fillStyle = "#898781";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(STRATEGY_LABELS[name] || name, x0 + barW / 2, height - 7);
  });
}

function renderBlackjackOutliers() {
  const { best, worst } = batchData.aggregate;
  const row = (session, type) => outlierRow(OUTLIER_COLUMNS.blackjack, [
    [type, 'class="otype"'],
    [session.seed, 'class="oseed"'],
    [`${signed(session.net)}u`],
    [`${signed(session.best_seat)}u`],
    [`${signed(session.worst_seat)}u`],
    [`<button class="btn" data-replay="${session.seed}">Replay</button>`, 'class="oreplay"'],
  ]);
  $("#outlierRows").innerHTML =
    best.map((g) => row(g, "best")).join("") +
    worst.map((g) => row(g, "worst")).join("");
}

function valueTicks(min, max, count) {
  const span = Math.max(max - min, 1);
  const step = Math.pow(10, Math.floor(Math.log10(span / count)));
  const nice = [1, 2, 2.5, 5, 10].map((m) => m * step).find((s) => span / s <= count) || step * 10;
  const ticks = [];
  for (let v = Math.ceil(min / nice) * nice; v <= max; v += nice) ticks.push(v);
  return ticks;
}

function drawBarAxes(ctx, width, height, pad, yMax) {
  ctx.font = "11px system-ui, sans-serif";
  ctx.strokeStyle = "#2c2c2a";
  ctx.fillStyle = "#898781";
  ctx.lineWidth = 1;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const y = (v) => pad.top + (1 - v / yMax) * (height - pad.top - pad.bottom);
  for (const v of valueTicks(0, yMax, 4)) {
    ctx.beginPath();
    ctx.moveTo(pad.left, y(v));
    ctx.lineTo(width - pad.right, y(v));
    ctx.stroke();
    ctx.fillText(compact(v), pad.left - 6, y(v));
  }
  return y;
}

function histogramBins(values, maxBins = 40) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (min === max) return [{ lo: min, hi: max + 1, count: values.length }];
  const n = Math.min(maxBins, Math.max(8, Math.ceil(Math.sqrt(values.length))));
  const width = (max - min) / n;
  const bins = Array.from({ length: n }, (_, i) => ({ lo: min + i * width, hi: min + (i + 1) * width, count: 0 }));
  for (const v of values) bins[Math.min(n - 1, Math.floor((v - min) / width))].count += 1;
  return bins;
}

let histBins = null;
let histValues = null;

function drawHistogram() {
  const [ctx, width, height] = setupCanvas($("#hist"));
  const values = histValues;
  histBins = histogramBins(values);
  const pad = { left: 44, right: 12, top: 8, bottom: 22 };
  const yMax = Math.max(...histBins.map((b) => b.count));
  const y = drawBarAxes(ctx, width, height, pad, yMax);
  const plotW = width - pad.left - pad.right;
  const barW = plotW / histBins.length;
  const gap = barW > 5 ? 2 : barW > 2 ? 1 : 0;

  ctx.fillStyle = "#3987e5";
  for (let i = 0; i < histBins.length; i++) {
    const h = ((height - pad.top - pad.bottom) * histBins[i].count) / yMax;
    if (h === 0) continue;
    const x0 = pad.left + i * barW + gap / 2;
    ctx.beginPath();
    ctx.roundRect(x0, y(histBins[i].count), barW - gap, h, [Math.min(4, barW / 2), Math.min(4, barW / 2), 0, 0]);
    ctx.fill();
  }
  // x-axis: round values across the bin range
  ctx.fillStyle = "#898781";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const lo = histBins[0].lo;
  const hi = histBins[histBins.length - 1].hi;
  for (const v of valueTicks(lo, hi, 6)) {
    const px = pad.left + ((v - lo) / (hi - lo)) * plotW;
    ctx.fillText(compact(Math.round(v)), px, height - pad.bottom + 6);
  }
}

function drawSeatChart() {
  const [ctx, width, height] = setupCanvas($("#seatChart"));
  const seats = batchData.config.players;
  const wins = Array.from({ length: seats }, (_, i) => batchData.aggregate.wins_by_seat[i + 1] || 0);
  const expected = batchData.aggregate.completed / seats;
  const pad = { left: 44, right: 12, top: 8, bottom: 22 };
  const yMax = Math.max(Math.max(...wins), expected) * 1.1;
  const y = drawBarAxes(ctx, width, height, pad, yMax);
  const plotW = width - pad.left - pad.right;
  const barW = plotW / seats;
  const gap = barW > 5 ? 2 : barW > 2 ? 1 : 0;

  ctx.fillStyle = "#3987e5";
  for (let i = 0; i < seats; i++) {
    if (wins[i] === 0) continue;
    const h = ((height - pad.top - pad.bottom) * wins[i]) / yMax;
    ctx.beginPath();
    ctx.roundRect(pad.left + i * barW + gap / 2, y(wins[i]), barW - gap, h, [Math.min(4, barW / 2), Math.min(4, barW / 2), 0, 0]);
    ctx.fill();
  }
  // expected-wins reference line
  ctx.strokeStyle = "#898781";
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(pad.left, y(expected));
  ctx.lineTo(width - pad.right, y(expected));
  ctx.stroke();
  ctx.setLineDash([]);
  // x-axis: seat numbers, thinned when crowded
  ctx.fillStyle = "#898781";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const every = Math.ceil(seats / 15);
  for (let i = 0; i < seats; i += every) {
    ctx.fillText(String(i + 1), pad.left + (i + 0.5) * barW, height - pad.bottom + 6);
  }
}

function barHover(event, wrap, tip, barCount, padLeft, padRight, content) {
  const rect = wrap.getBoundingClientRect();
  const px = event.clientX - rect.left;
  const plotW = rect.width - padLeft - padRight;
  const index = Math.floor(((px - padLeft) / plotW) * barCount);
  if (index < 0 || index >= barCount) { tip.hidden = true; return; }
  tip.innerHTML = content(index);
  tip.hidden = false;
  const flip = px > rect.width - 180;
  tip.style.left = flip ? `${px - tip.offsetWidth - 12}px` : `${px + 12}px`;
}

function renderOutliers() {
  const { shortest, longest } = batchData.aggregate;
  const row = (game, type) => outlierRow(OUTLIER_COLUMNS.war, [
    [type, 'class="otype"'],
    [game.seed, 'class="oseed"'],
    [fmtNum(game.rounds), `title="${fmt.format(game.rounds)}"`],
    [fmtNum(game.wars), `title="${fmt.format(game.wars)}"`],
    [`×${game.deepest_war}`],
    [game.biggest_pot],
    [game.completed ? `Seat ${game.winner}` : `<span class="otype">unfinished (hit cap)</span>`],
    [`<button class="btn" data-replay="${game.seed}">Replay</button>`, 'class="oreplay"'],
  ]);
  $("#outlierRows").innerHTML =
    shortest.map((g) => row(g, "shortest")).join("") +
    longest.map((g) => row(g, "longest")).join("");
}

// ----------------------------------------------------------------- presets

function fillPreset(preset) {
  setGameType(preset.game);
  setMode(preset.mode);
  $("#players").value = preset.players;
  $("#decks").value = preset.decks === "showcase" ? showcaseDecks() : preset.decks;
  if (preset.rounds) $("#rounds").value = preset.rounds;
  if (preset.games) $("#games").value = preset.games;
  if (preset.strategies) selectStrategies(preset.strategies);
  setRoundCap(0);
  $("#nameMode").value = "random";
  $("#seed").value = preset.seed ?? "";
  updateEstimateLine();
  updateCardsHint();
}

async function runPreset(name) {
  const preset = PRESETS[name];
  const button = $("#simulateBtn");
  if (!preset || button.disabled) return;  // a run is claimed or in flight
  // Hold the run signal through the grid wait, so the tour and a second
  // click see a run coming. If another run claimed the signal meanwhile
  // (Replay from the outlier table, Back or Forward), this preset gives way
  // and leaves that run's claim alone.
  const claim = claimRun();
  await gridReady;
  if (runClaims !== claim) return;
  button.disabled = false;  // simulate() or runBatch() claims it again at once
  fillPreset(preset);
  playOnLoad = !!preset.play;
  $("#setup").requestSubmit();
}

// "Simulate a game" in the welcome popup plays the showcase game: simulated
// in the browser, then the finished screen offers Play, with no Highlights
// reel. Its URL
// replaces the bare one, so Back never lands on an empty page. Without the
// in-browser engine (the server engine refuses 1,000 players), or if the run
// fails or is canceled, the empty state and its presets stay, no error.
async function playArrival() {
  const button = $("#simulateBtn");
  if (!v2Available() || button.disabled) return;
  // Claim the button before waiting on the grid, so a preset clicked while
  // the grid loads can't start a second run beside this one.
  claimRun();
  try {
    await gridReady;
    fillPreset(PRESETS.war);
    playOnLoad = true;
    replaceUrlNext = true;
    await simulateV2(takeSeed());
  } catch (error) {
    console.warn("[ludicrous] the showcase game did not run:", error);
  } finally {
    playOnLoad = false;
    replaceUrlNext = false;
    button.disabled = false;
  }
}

// The finished screen. A preset or the welcome popup's game used to start
// playing the moment it was simulated; now it stops here first: the
// simulation is done, this many rounds, and Play starts the playback. Closing
// it instead (the close button, Escape, the backdrop) leaves the game at its
// start, paused, as a plain Simulate does.
function openReady() {
  if (!state || state.mode !== "full") return;
  const blackjack = state.game === "blackjack";
  $("#readyGame").textContent = blackjack ? "Blackjack" : "War";
  $("#readyPlayersLabel").textContent = blackjack ? "Seats" : "Players";
  $("#readyPlayers").textContent = fmt.format(Number($("#players").value));
  $("#readyDecks").textContent = fmt.format(Number($("#decks").value));
  $("#readyTimeCell").hidden = state.prepareMs === undefined;
  if (state.prepareMs !== undefined) $("#readyTime").textContent = fmtMs(state.prepareMs);
  $("#ready").showModal();
  $("#readyPlay").focus();
  countUp($("#readyRounds"), state.rounds);
}

// The round count runs up to its value as the screen opens (not with
// reduced motion). Stops if the screen closes first.
function countUp(el, target) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    el.textContent = fmt.format(target);
    return;
  }
  const startedAt = performance.now();
  const duration = 700;
  const step = (now) => {
    const t = Math.min(1, (now - startedAt) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = fmt.format(Math.round(target * eased));
    if (t < 1 && $("#ready").open) requestAnimationFrame(step);
    else el.textContent = fmt.format(target);
  };
  requestAnimationFrame(step);
}

$("#readyPlay").addEventListener("click", () => {
  $("#ready").close();
  togglePlay();
});
$("#readyClose").addEventListener("click", () => $("#ready").close());
$("#ready").addEventListener("click", (event) => {
  if (event.target === $("#ready")) $("#ready").close();
});

function replaySeed(seed) {
  $("#seed").value = seed;
  // A Blackjack row summarised a game of the batch's table, so the replay
  // plays that table, whatever the form has been changed to since.
  if (batchData && batchData.game === "blackjack") {
    const { players, decks, rounds, strategies } = batchData.config;
    $("#players").value = players;
    $("#decks").value = decks;
    $("#rounds").value = rounds;
    // The server plays basic when no strategy is named.
    selectStrategies(strategies && strategies.length ? strategies : ["basic"]);
  }
  const nameModeBefore = $("#nameMode").value;
  $("#nameMode").value = "default";  // batch reports seats, not names — match it
  setMode("single");
  // A seed names a different game in each engine's namespace (v1 = Python
  // MT19937, v2 = Rust xoshiro), so the replay has to use the engine the
  // batch ran on or it won't be the game the table promised.
  urlEngine = batchData && batchData.engine === "v2" ? "v2" : "v1";
  setRoundCap(batchData ? batchData.config.max_rounds : 0);
  submitRun();
  $("#nameMode").value = nameModeBefore;  // payload is read synchronously above
}

// -------------------------------------------------------------- wire-up

$("#setup").addEventListener("submit", simulate);
$("#importBtn").addEventListener("click", () => $("#importFile").click());
$("#importFile").addEventListener("change", (e) => {
  if (e.target.files[0]) importRecording(e.target.files[0]);
  e.target.value = "";
});

$("#playBtn").addEventListener("click", togglePlay);
$("#skipBtn").addEventListener("click", () => {
  pause();
  revealResults();
  seek(state.rounds);
});
$("#reelBtn").addEventListener("click", toggleReel);
$("#highlights").addEventListener("click", (event) => {
  const chip = event.target.closest("button[data-hl]");
  if (!chip) return;
  pause();
  seek(state.highlights[Number(chip.dataset.hl)].round);
});
$("#loadingCancel").addEventListener("click", () => {
  if (loadingAbort) loadingAbort.abort();
});

$("#chartTopChk").addEventListener("change", (event) => {
  layoutPrefs.chartFirst = event.target.checked;
  saveLayoutPrefs();
  applyLayoutPrefs();
});
// The options popovers close on any click outside them.
document.addEventListener("click", (event) => {
  for (const box of document.querySelectorAll("details.opt-box[open]")) {
    if (!box.contains(event.target)) box.open = false;
  }
});
$("#collapseBtn").addEventListener("click", () => {
  layoutPrefs.tableCollapsed = !tableCollapsed();
  saveLayoutPrefs();
  applyLayoutPrefs();
});
$("#highlightN").addEventListener("change", (event) => {
  layoutPrefs.highlightN = Number(event.target.value);
  saveLayoutPrefs();
  if (state) { state.hl = null; renderLegend(); drawChart(); }
});
$("#slowOpening").addEventListener("change", (event) => {
  layoutPrefs.slowOpening = event.target.checked;
  saveLayoutPrefs();
  if (state) { state.plans = null; updateSpeedLabels(); }
});
$("#capRounds").addEventListener("change", (event) => {
  $("#maxRounds").disabled = !event.target.checked;
  updateEstimateLine();
});
$("#maxRounds").addEventListener("input", updateEstimateLine);
$("#players").addEventListener("input", () => { updateEstimateLine(); updateCardsHint(); });
$("#decks").addEventListener("input", () => { updateEstimateLine(); updateCardsHint(); });
$("#elimDisplay").addEventListener("change", (event) => {
  layoutPrefs.elimDisplay = event.target.value;
  saveLayoutPrefs();
  if (state && state.mode === "full" && state.game === "war" && current >= 0) render(current);
});
applyLayoutPrefs();
$("#toStart").addEventListener("click", () => { pause(); seek(0); });
$("#toEnd").addEventListener("click", () => { pause(); seek(state.rounds); });
$("#stepBack").addEventListener("click", () => { pause(); seek(current - 1); });
$("#stepFwd").addEventListener("click", () => { pause(); seek(current + 1); });
$("#scrubber").addEventListener("input", (e) => seek(Number(e.target.value)));

$("#overlay").addEventListener("mousemove", handleChartHover);
$("#overlay").addEventListener("mouseleave", () => {
  hoverX = null;
  $("#tooltip").hidden = true;
  drawOverlay();
});
$("#overlay").addEventListener("click", (event) => {
  if (!state || state.mode !== "full" || !chartScale) return;
  const rect = $("#overlay").getBoundingClientRect();
  seek(chartRoundAt(event.clientX - rect.left));
});

// While a dialog is open (What is this?, the welcome popup, the tour) the page takes
// no keys: Escape belongs to the dialog, and Space can't play behind it.
function dialogOpen() {
  return $("#about").open || $("#intro").open || $("#tour").open || $("#ready").open;
}

document.addEventListener("keydown", (event) => {
  if (dialogOpen()) return;
  if (event.key === "Escape") {
    const open = document.querySelectorAll("details.opt-box[open]");
    for (const box of open) box.open = false;
    if (open.length) {
      event.preventDefault();
      return;
    }
    if (reel) {
      event.preventDefault();
      pause();
      return;
    }
  }
  if (!state || state.mode !== "full") return;
  if (["INPUT", "SELECT", "TEXTAREA"].includes(event.target.tagName)) return;
  if (event.code === "Space") { event.preventDefault(); togglePlay(); }
  if (event.code === "ArrowRight") { pause(); seek(current + 1); }
  if (event.code === "ArrowLeft") { pause(); seek(current - 1); }
});

$("#modeToggle").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-mode]");
  if (button) setMode(button.dataset.mode);
});

$("#outlierRows").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-replay]");
  if (button) replaySeed(Number(button.dataset.replay));
});

$("#histWrap").addEventListener("mousemove", (event) => {
  if (!batchData || !histBins) return;
  const blackjack = batchData.game === "blackjack";
  barHover(event, $("#histWrap"), $("#histTip"), histBins.length, 44, 12, (i) => {
    const bin = histBins[i];
    const pct = ((100 * bin.count) / batchData.aggregate.games).toFixed(1);
    return `<div class="t-label">${fmtNum(bin.lo)}–${fmtNum(bin.hi)} ${blackjack ? "units" : "rounds"}</div>` +
           `<div><span class="t-val">${fmt.format(bin.count)}</span> ${blackjack ? "sessions" : "games"} (${pct}%)</div>`;
  });
});
$("#histWrap").addEventListener("mouseleave", () => { $("#histTip").hidden = true; });

$("#seatWrap").addEventListener("mousemove", (event) => {
  if (!batchData) return;
  const seats = batchData.config.players;
  barHover(event, $("#seatWrap"), $("#seatTip"), seats, 44, 12, (i) => {
    const wins = batchData.aggregate.wins_by_seat[i + 1] || 0;
    const pct = ((100 * wins) / Math.max(batchData.aggregate.completed, 1)).toFixed(1);
    return `<div class="t-label">Seat ${i + 1}</div>` +
           `<div><span class="t-val">${fmt.format(wins)}</span> wins (${pct}%)</div>`;
  });
});
$("#seatWrap").addEventListener("mouseleave", () => { $("#seatTip").hidden = true; });

$("#evWrap").addEventListener("mousemove", (event) => {
  if (!batchData || batchData.game !== "blackjack" || !evEntries) return;
  barHover(event, $("#evWrap"), $("#evTip"), evEntries.length, 56, 12, (i) => {
    const [name, entry] = evEntries[i];
    return `<div class="t-label">${STRATEGY_LABELS[name] || name}</div>` +
           `<div>EV <span class="t-val">${(entry.ev * 100).toFixed(2)}%</span> per hand</div>` +
           `<div><span class="t-val">${fmt.format(entry.hands)}</span> hands · net <span class="t-val">${signed(entry.net)}u</span></div>`;
  });
});
$("#evWrap").addEventListener("mouseleave", () => { $("#evTip").hidden = true; });

$("#gameSel").addEventListener("change", (event) => setGameType(event.target.value));

document.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-preset]");
  if (button && !button.disabled) runPreset(button.dataset.preset);
});
if (!v2Available()) {
  // Both War presets are 1,000-player games, which only the in-browser
  // engine runs.
  for (const button of document.querySelectorAll('[data-preset="war"], [data-preset="huge"]')) {
    button.disabled = true;
    button.title = "Needs a browser with WebAssembly and Web Workers";
  }
}
$("#batchHintBtn").addEventListener("click", () => {
  hideBatchHint();
  setMode("batch");
});

$("#aboutBtn").addEventListener("click", () => $("#about").showModal());
$("#aboutClose").addEventListener("click", () => $("#about").close());
$("#about").addEventListener("click", (event) => {
  // A click on the backdrop lands on the dialog itself.
  if (event.target === $("#about")) $("#about").close();
});

// ---------------------------------------------------------- welcome popup
//
// A bare visit opens it until the visitor clicks "Don't show again", which
// stores a lasting flag in localStorage. Closing it any other way (either
// choice, the close button, Escape, the backdrop, or a Back or Forward)
// closes it only for now: a flag in sessionStorage keeps it shut on a reload
// or a bare visit in the same tab, and a new tab or window opens it again.
// The "seen" value older builds stored on any close is not read as "never".
// A flag that can't be read counts as unset and a write that fails is
// dropped, so blocked storage never stops the page from starting.

const INTRO_KEY = "ludicrous-intro";

function introNever() {
  try { return localStorage.getItem(INTRO_KEY) === "never"; }
  catch { return false; }
}

function introClosedForNow() {
  try { return sessionStorage.getItem(INTRO_KEY) === "closed"; }
  catch { return false; }
}

function markIntroNever() {
  try { localStorage.setItem(INTRO_KEY, "never"); }
  catch { /* the close below still holds for this tab */ }
}

function markIntroClosed() {
  try { sessionStorage.setItem(INTRO_KEY, "closed"); }
  catch { /* the popup just opens again on the next bare load */ }
}

function openIntro() {
  const canPlay = v2Available();
  const simulateBtn = $("#introSimulate");
  simulateBtn.disabled = !canPlay;
  if (!canPlay) simulateBtn.title = "Needs a browser with WebAssembly and Web Workers";
  $("#introNoEngine").hidden = canPlay;
  // showModal() focuses the autofocus control, so point it at the first
  // choice that works here.
  simulateBtn.autofocus = canPlay;
  $("#introTour").autofocus = !canPlay;
  $("#intro").showModal();
}

// Every close sets the session flag, whichever control or key closed it.
// Nothing else happens here: each button closes the popup first and then acts.
$("#intro").addEventListener("close", markIntroClosed);
$("#introClose").addEventListener("click", () => $("#intro").close());
$("#intro").addEventListener("click", (event) => {
  if (event.target === $("#intro")) $("#intro").close();
});
$("#introSimulate").addEventListener("click", () => {
  $("#intro").close();
  playArrival();
});
$("#introTour").addEventListener("click", () => {
  $("#intro").close();
  startTour($("#simulateBtn"));
});
// The lasting flag is written before the close, so the close listener then
// adds the session flag and both are set.
$("#introNever").addEventListener("click", () => {
  markIntroNever();
  $("#intro").close();
});

// ------------------------------------------------------------ guided tour
//
// A step-by-step walk through the page, opened by "Show me around" in the
// welcome popup or by the header's Tour link, over whatever is on screen.
// Each step rings the elements marked with its data-tour key and explains
// them in a small panel. A step with nothing on screen when the tour starts
// is left out, so each step's one text has to hold in every state where the
// step is kept. The tour stores nothing and never opens by itself.

const TOUR_STEPS = [
  { key: "mode", title: "Single game or Batch",
    text: "Single game simulates one game for you to watch. Batch runs up to 10,000 games at once and shows the statistics." },
  { key: "game", title: "Pick a game",
    text: "War or Blackjack. For Blackjack you also choose the strategies the seats play." },
  { key: "size", title: "How big",
    text: "How many players (seats, in Blackjack) and how many decks. War takes up to 1,000 of each, and Blackjack up to 1,000 seats. In War, the hint beside them says how many cards each player gets; in Blackjack, how many decks a big table needs." },
  { key: "options", title: "Options",
    text: "The seed: the same seed replays the same game. Depending on the game, Options can also cap the rounds, name the players, import a saved game, and estimate how long a game will run." },
  { key: "run", title: "Run it",
    text: "This button runs the whole game, or the whole batch: a single game takes seconds, a big batch longer. Every run gets its own link to share or reload." },
  { key: "presets", title: "Or start from a preset",
    text: "A 1,000-player War game, a 1,000 × 1,000 game of over a hundred million rounds, or a Blackjack strategy showdown." },
  { key: "playback", title: "Playback",
    text: "Play, pause, step a round, or drag the scrubber. Space plays and pauses; the arrow keys step one round." },
  // Only over a game played back here: a condensed game has no playback.
  { key: "chart", title: "The chart", needs: "playback",
    text: "Click the chart to jump to that round. When you watch from the start, the outcome stays hidden until playback reaches the end, or until you press Skip to results." },
  { key: "help", title: "More help",
    text: "What is this? has the rules, the Blackjack strategies and how the engines work. Tour, beside it, starts this tour again." },
];
const TOUR_GAP = 10;     // px between a step's element and the panel
const TOUR_MARGIN = 12;  // px the panel keeps inside the viewport
const TOUR_RING_PAD = 4; // px between an element and its ring

let tour = null;  // { steps, index, returnTo } while the tour is open

function tourElements(step) {
  return [...document.querySelectorAll(`[data-tour="${step.key}"]`)];
}

function hasBox(el) {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

// The steps with something on screen now, in order.
function tourSteps() {
  const kept = new Set();
  for (const step of TOUR_STEPS) {
    if (step.needs && !kept.has(step.needs)) continue;
    if (tourElements(step).some(hasBox)) kept.add(step.key);
  }
  return TOUR_STEPS.filter((step) => kept.has(step.key));
}

// Opens the tour at step 1. `returnTo` gets focus back when it ends. Never
// while a run is claimed or in flight: the tour and a run don't overlap.
function startTour(returnTo) {
  if ($("#simulateBtn").disabled || $("#tour").open) return;
  const steps = tourSteps();
  if (!steps.length) return;
  pause();
  tour = { steps, index: 0, returnTo };
  $("#tour").showModal();
  window.addEventListener("scroll", placeTour, { passive: true });
  window.addEventListener("resize", placeTour);
  showTourStep(0);
}

function showTourStep(index) {
  tour.index = index;
  const step = tour.steps[index];
  const last = index === tour.steps.length - 1;
  $("#tourTitle").textContent = step.title;
  $("#tourText").textContent = step.text;
  $("#tourCount").textContent = `${index + 1} of ${tour.steps.length}`;
  $("#tourBack").disabled = index === 0;
  $("#tourNext").textContent = last ? "Done" : "Next";
  placeTour();  // sizes the phone padding before the scroll below needs it
  scrollToTourStep();
  placeTour();
  $("#tourNext").focus();
}

// The bottom of the space the step's element may use: on a phone the panel
// docks at the bottom of the viewport, so the space ends above it.
function tourSpaceBottom() {
  if (!narrowScreen.matches) return window.innerHeight;
  return window.innerHeight - $("#tourPanel").offsetHeight - 2 * TOUR_MARGIN;
}

// Brings the step's first element into view. On a phone it goes above the
// docked panel; one taller than that space shows from its top.
function scrollToTourStep() {
  const first = tourElements(tour.steps[tour.index]).find(hasBox);
  if (!first) return;
  if (!narrowScreen.matches) {
    first.scrollIntoView({ block: "nearest" });
    return;
  }
  const box = first.getBoundingClientRect();
  const top = TOUR_MARGIN;
  const bottom = tourSpaceBottom();
  let dy = 0;
  if (box.top < top || box.height > bottom - top) dy = box.top - top;
  else if (box.bottom > bottom) dy = box.bottom - bottom;
  if (dy) window.scrollBy(0, dy);
}

function endTour() {
  if ($("#tour").open) $("#tour").close();
}

// On a phone the page is padded by the docked panel's height while the tour
// is open. Dropping the padding while scrolled into it would jerk the page
// down at once, so scroll back out of it smoothly first, then drop it.
// A tour opened again meanwhile keeps the padding it set.
function releaseTourPadding() {
  const body = document.body;
  const pad = parseFloat(body.style.paddingBottom) || 0;
  const clear = () => { if (!tour) body.style.paddingBottom = ""; };
  const maxScroll = document.documentElement.scrollHeight - pad - window.innerHeight;
  if (!(pad > 0 && window.scrollY > maxScroll)) {
    clear();
    return;
  }
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    window.removeEventListener("scrollend", finish);
    clear();
  };
  window.addEventListener("scrollend", finish);
  setTimeout(finish, 800);  // browsers without scrollend
  window.scrollTo({ top: Math.max(0, maxScroll), behavior: "smooth" });
}

// The ring around each of the step's elements that has a box, and the
// panel next to the first: below it when it fits, else above, kept inside
// the viewport. With nothing to point at, the panel centres itself.
function placeTour() {
  if (!tour) return;
  const panel = $("#tourPanel");
  const narrow = narrowScreen.matches;
  // On a phone the page gets a bottom margin as tall as the docked panel,
  // so any element, the last one included, can scroll up above it.
  const pad = narrow ? `${panel.offsetHeight + 2 * TOUR_MARGIN}px` : "";
  if (document.body.style.paddingBottom !== pad) document.body.style.paddingBottom = pad;
  const width = document.documentElement.clientWidth || window.innerWidth;
  const height = window.innerHeight;
  const spaceBottom = tourSpaceBottom();
  const boxes = tourElements(tour.steps[tour.index])
    .filter(hasBox)
    .map((el) => el.getBoundingClientRect());
  // Each ring covers the visible part of its element: inside the viewport,
  // and above the docked panel on a phone.
  const rings = [];
  for (const box of boxes) {
    const left = Math.max(2, box.left - TOUR_RING_PAD);
    const right = Math.min(width - 2, box.right + TOUR_RING_PAD);
    const top = Math.max(2, box.top - TOUR_RING_PAD);
    const bottom = Math.min(spaceBottom - 2, box.bottom + TOUR_RING_PAD);
    if (right <= left || bottom <= top) continue;
    const ring = document.createElement("div");
    ring.className = "tour-ring";
    ring.style.left = `${left}px`;
    ring.style.top = `${top}px`;
    ring.style.width = `${right - left}px`;
    ring.style.height = `${bottom - top}px`;
    rings.push(ring);
  }
  $("#tourRings").replaceChildren(...rings);
  if (narrow) {
    // Docked by the stylesheet.
    panel.style.left = "";
    panel.style.top = "";
    return;
  }
  const w = panel.offsetWidth;
  const h = panel.offsetHeight;
  let left = (width - w) / 2;
  let top = (height - h) / 2;
  if (boxes.length) {
    const box = boxes[0];
    left = box.left;
    top = box.bottom + TOUR_GAP + h <= height - TOUR_MARGIN
      ? box.bottom + TOUR_GAP
      : box.top - TOUR_GAP - h;
  }
  left = Math.max(TOUR_MARGIN, Math.min(left, width - TOUR_MARGIN - w));
  top = Math.max(TOUR_MARGIN, Math.min(top, height - TOUR_MARGIN - h));
  panel.style.left = `${left}px`;
  panel.style.top = `${top}px`;
}

$("#tourNext").addEventListener("click", () => {
  if (!tour) return;
  if (tour.index === tour.steps.length - 1) endTour();
  else showTourStep(tour.index + 1);
});
$("#tourBack").addEventListener("click", () => {
  if (tour && tour.index > 0) showTourStep(tour.index - 1);
});
$("#tourEnd").addEventListener("click", endTour);
// Every way the tour ends (End tour, Done, Escape, a new game, Back or
// Forward) comes through here. Playback stays paused.
$("#tour").addEventListener("close", () => {
  if (!tour) return;
  const { returnTo } = tour;
  tour = null;
  window.removeEventListener("scroll", placeTour);
  window.removeEventListener("resize", placeTour);
  releaseTourPadding();
  $("#tourRings").replaceChildren();
  if (returnTo) returnTo.focus({ preventScroll: true });  // the page stays where the tour left it
});
$("#tourBtn").addEventListener("click", () => startTour($("#tourBtn")));
// The tour's backdrop is clear and inert; a click on it would move focus to
// the dialog itself, off the panel's buttons. Keep it on Next.
$("#tour").addEventListener("click", (event) => {
  if (event.target === $("#tour")) $("#tourNext").focus();
});

window.addEventListener("resize", () => {
  if (mode === "single" && state) drawChart();
  if (mode === "batch" && batchData) {
    drawHistogram();
    if (batchData.game === "blackjack") drawEVChart();
    else drawSeatChart();
  }
});

// Strategy picker chips (blackjack).
(function initStrategyChips() {
  const wrap = $("#stratChips");
  for (const [name, label] of STRATEGY_META) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.dataset.name = name;
    chip.textContent = label;
    chip.title = STRATEGY_TIPS[name] || label;
    if (name === "basic" || name === "hit-below-17") chip.classList.add("on");
    chip.addEventListener("click", () => {
      if (chip.classList.contains("on") && selectedStrategies().length === 1) return;
      chip.classList.toggle("on");
    });
    wrap.appendChild(chip);
  }
})();

// ------------------------------------------------------------- run URLs
//
// A run's URL reproduces the run: every input to the simulation is in its
// query, so a reload, a shared link, or Back/Forward runs the same game or
// batch again. Playback preferences (speed, highlight count, slow opening,
// the eliminated-player display) stay per viewer and are never in the URL.
//
//   War single     ?engine=v2&players=6&decks=3&max_rounds=0&names=random&seed=1&run=1
//   Blackjack      ?game=blackjack&engine=v2&players=4&decks=6&rounds=100&strategies=basic,hit-below-17&seed=1&run=1
//   War batch      ?mode=batch&engine=v2&players=4&decks=1&games=1000&max_rounds=0&seed=0&run=1
//   Blackjack batch ?game=blackjack&mode=batch&players=10&decks=6&rounds=100&games=1000&strategies=…&seed=0&run=1
//
// `round=N` on a War single link jumps to that round, revealed. A single
// game writes engine=v2 when it ran on the Rust core, as does a War batch. A
// Blackjack single link with run=1 and no `engine` plays on the server's
// Python engine (v1), as every Blackjack link did before Blackjack ran in the
// browser; one with engine=v2 plays only in the browser. A War single link with
// neither `game` nor `mode` is the shape every link had before Blackjack
// and Batch had URLs; with no `engine` it replays on the server (v1), and
// with no max_rounds under the old 1M cap, exactly as it did when written.
// Those two defaults apply to that shape only.
let historyNav = false;  // the next run came from Back/Forward, not a click

// The query string for a finished run. `config` is what ran: game, mode,
// players, decks, seed, and per kind rounds, games, strategies, maxRounds
// (0 = no cap), names, and engine ("v2" when it ran on the Rust core).
function runQuery(config) {
  const war = config.game !== "blackjack";
  const batch = config.mode === "batch";
  const q = new URLSearchParams();
  if (!war) q.set("game", "blackjack");
  if (batch) q.set("mode", "batch");
  // A Blackjack batch also names the Python engine when the fallback ran it.
  if (config.engine === "v2" || (!war && batch && config.engine === "v1")) {
    q.set("engine", config.engine);
  }
  q.set("players", config.players);
  q.set("decks", config.decks);
  if (!war) q.set("rounds", config.rounds);
  if (batch) q.set("games", config.games);
  if (war) q.set("max_rounds", config.maxRounds ?? 0);
  if (war && !batch) q.set("names", config.names);
  if (!war) q.set("strategies", config.strategies.join(","));
  q.set("seed", config.seed);
  q.set("run", "1");
  return q.toString();
}

// Every key configFromQuery() reads. A URL with none of them is a bare
// visit (tracking keys like utm_source don't count), which may open the
// welcome popup; a URL with any of them fills the form or runs.
const QUERY_KEYS = ["game", "mode", "run", "engine", "players", "decks", "rounds", "games",
  "max_rounds", "names", "strategies", "seed", "round"];

function bareQuery(params) {
  return !QUERY_KEYS.some((key) => params.has(key));
}

// The run config a URL asks for (the inverse of runQuery), plus `run`
// (start it now) and `round` (jump there). Keys the URL doesn't name are
// left out, so the form keeps what it has.
function configFromQuery(params) {
  const config = {
    game: params.get("game") === "blackjack" ? "blackjack" : "war",
    mode: params.get("mode") === "batch" ? "batch" : "single",
  };
  const run = params.get("run") === "1";
  const legacy = !params.has("game") && !params.has("mode");
  const num = (key) => {
    if (!params.has(key)) return undefined;
    const n = Number(params.get(key));
    return Number.isFinite(n) ? n : undefined;
  };
  if (config.game === "war") {
    if (params.has("engine")) config.engine = params.get("engine") === "v2" ? "v2" : "v1";
    else if (legacy && run) config.engine = "v1";
  } else if (config.mode === "single") {
    if (params.has("engine")) config.engine = params.get("engine") === "v2" ? "v2" : "v1";
    else if (run) config.engine = "v1";
  } else if (params.has("engine")) {
    // A Blackjack batch link says which engine ran it, but a batch runs
    // where the server runs it: the engine is never sent.
    config.engine = params.get("engine") === "v2" ? "v2" : "v1";
  }
  for (const [key, field] of [["players", "players"], ["decks", "decks"], ["rounds", "rounds"],
    ["games", "games"], ["max_rounds", "maxRounds"]]) {
    const n = num(key);
    if (n !== undefined) config[field] = n;
  }
  if (config.maxRounds === undefined && legacy && run && !params.has("engine")) {
    config.maxRounds = 1_000_000;
  }
  if (params.has("names")) config.names = params.get("names");
  if (params.has("strategies")) config.strategies = params.get("strategies").split(",").filter(Boolean);
  if (params.has("seed")) {
    const raw = params.get("seed");
    config.seed = /^\d+$/.test(raw) ? Number(raw) : raw;
  }
  if (params.has("round")) config.round = Number(params.get("round"));
  config.run = run;
  return config;
}

// What a single game run on the server was: either game, when the in-browser
// engine is missing or failed, or a link asked for the server. It writes no
// engine, so the link replays on the server, as it ran.
function serverRunConfig(payload, summary) {
  const config = {
    game: payload.game, mode: "single", players: payload.players, decks: payload.decks,
    seed: summary.seed,
  };
  if (payload.game === "blackjack") {
    config.rounds = payload.rounds;
    config.strategies = [...payload.strategies];
  } else {
    config.engine = "v1";
    config.maxRounds = payload.max_rounds;
    config.names = payload.names;
  }
  return config;
}

// What a batch run was, with the base seed the server used.
function batchRunConfig(payload, data) {
  const config = {
    game: payload.game, mode: "batch", players: payload.players, decks: payload.decks,
    games: payload.games, seed: data.config.base_seed,
  };
  if (payload.game === "blackjack") {
    config.rounds = payload.rounds;
    config.strategies = [...payload.strategies];
    if (data.engine === "v2" || data.engine === "v1") config.engine = data.engine;
  } else {
    config.maxRounds = payload.max_rounds;
    if (data.engine === "v2") config.engine = "v2";
  }
  return config;
}

// Each run is a history entry, so Back walks through your runs instead of
// dumping you out of the app. A run replayed BY Back/Forward, or one that
// replaces a URL (the demo game, a link being opened), only corrects the
// URL in place: pushing there would trap the button.
function writeRunUrl(config) {
  const url = new URL(location.href);
  url.search = runQuery(config);
  if (url.search !== location.search) {
    if (historyNav || replaceUrlNext) history.replaceState(null, "", url);
    else history.pushState(null, "", url);
  }
  historyNav = false;
  replaceUrlNext = false;
}

// Fill the form from a run config and start it if it asks to.
function applyRunConfig(config) {
  setGameType(config.game);
  setMode(config.mode);
  // Only a single game chooses its engine; a batch runs where the server
  // runs it.
  urlEngine = config.mode === "single" ? config.engine ?? null : null;
  if (config.players !== undefined) $("#players").value = config.players;
  if (config.decks !== undefined) $("#decks").value = config.decks;
  if (config.rounds !== undefined) $("#rounds").value = config.rounds;
  if (config.games !== undefined) $("#games").value = config.games;
  if (config.maxRounds !== undefined) setRoundCap(config.maxRounds);
  if (config.seed !== undefined) $("#seed").value = config.seed;
  if (config.names !== undefined) $("#nameMode").value = config.names;
  if (config.strategies) selectStrategies(config.strategies);
  if (config.round !== undefined) pendingRound = config.round;
  updateEstimateLine();
  updateCardsHint();
  if (config.run) {
    submitRun();
    return true;
  }
  return false;
}

function applyUrlParams(params) {
  return applyRunConfig(configFromQuery(params));
}

(function initFromUrl() {
  // A link being opened replaces its own URL with the run's: the same run,
  // so no second history entry.
  const params = new URLSearchParams(location.search);
  replaceUrlNext = params.get("run") === "1";
  const ran = applyUrlParams(params);
  if (!ran) replaceUrlNext = false;
  // A bare visit runs nothing. The welcome popup opens and offers the demo
  // game or the tour, unless the visitor chose "Don't show again" or has
  // already closed it in this tab.
  if (bareQuery(params) && !introNever() && !introClosedForNow()) openIntro();
})();

// Back/Forward re-runs the game at that URL (v2 re-simulates in ~100 ms).
window.addEventListener("popstate", () => {
  // The tour and the welcome popup never stay over a history step; closing
  // the popup here counts as closing it (the close event sets the session
  // flag).
  endTour();
  if ($("#intro").open) $("#intro").close();
  if ($("#ready").open) $("#ready").close();
  historyNav = true;
  const params = new URLSearchParams(location.search);
  if (!applyUrlParams(params)) {
    // Back to the blank form: clear the table rather than stranding stale
    // results under an empty URL.
    pause();
    state = null;
    batchData = null;
    showResults();
    historyNav = false;
  }
});
