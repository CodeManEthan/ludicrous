// Loads web/app.js in node with a small fake DOM and prints what the first-
// visit helpers decide: the showcase deck count on the committed rounds
// grid, the cards-per-player hint, the seat-bias caption, the Blackjack
// budget message, and whether a War run with fewer cards than players, or a
// Blackjack run on too small a shoe, is refused before anything is sent. A
// v2 Blackjack link in a browser without WebAssembly is refused too, and
// leaves the seed box empty. Blackjack batches: the "Large batch" note per
// engine, and its switch on the stream's engine line; old batch links run as
// fresh batches against the native budget; a row's Replay plays on the
// engine its batch ran on.
// Driven by tests/test_first_visit.py.
import fs from "node:fs";
import vm from "node:vm";

const root = new URL("../web/", import.meta.url);
const src = fs.readFileSync(process.env.LUDICROUS_APP_JS ?? new URL("app.js", root), "utf8");
const grid = JSON.parse(fs.readFileSync(new URL("rounds-grid.json", root), "utf8"));

const inert = () => new Proxy(function () {}, {
  get: (_, k) => (k === Symbol.toPrimitive ? () => "" : k === "value" ? "" : inert()),
  set: () => true,
  defineProperty: () => true,
  deleteProperty: () => true,
  apply: () => inert(),
  construct: () => inert(),
});

// An element remembers what is assigned to it (value, textContent, hidden)
// and is inert otherwise, so the test can fill in the form and read back
// what the page showed.
const element = () => new Proxy({}, {
  get: (t, k) => (k in t ? t[k] : k === Symbol.toPrimitive ? () => "" : inert()),
  set: (t, k, v) => { t[k] = k === "value" ? String(v) : v; return true; },
});
const elements = new Map();
const $el = (sel) => {
  if (!elements.has(sel)) elements.set(sel, element());
  return elements.get(sel);
};
const document = new Proxy({}, {
  get: (_, k) => (k === "querySelector" ? $el : inert()),
});

// Anything that would reach an engine is counted: a request to the server,
// or a worker for the in-browser engine.
// A test may set `reply` to answer the next requests; otherwise a request
// never settles.
const sent = { fetch: [], bodies: [], workers: 0, posts: [], messages: [] };
let reply = null;
const urls = [];  // every URL the page wrote
const fetch = (url, init) => {
  sent.fetch.push(String(url));
  sent.bodies.push(init && init.body ? JSON.parse(init.body) : null);
  return reply ? Promise.resolve(reply()) : inert();
};
function Worker() {
  sent.workers += 1;
  return { postMessage: (m) => {
    sent.posts.push(`${m.type}:${m.game ?? ""}`);
    sent.messages.push(m);
  }, terminate() {} };
}

const ctx = vm.createContext({
  window: inert(), document, localStorage: inert(), navigator: inert(),
  requestAnimationFrame: () => 0, matchMedia: inert(), console, Intl, Math, JSON,
  Number, Object, Array, Map, Set, Symbol, Proxy, Promise, Date, Error, Uint8Array,
  Float32Array, URLSearchParams, location: { search: "?players=6", href: "http://x/" },
  history: { pushState: (_s, _t, url) => urls.push(String(url)),
    replaceState: (_s, _t, url) => urls.push(String(url)) },
  URL, performance: inert(),
  setTimeout: () => 0, clearTimeout: () => 0, setInterval: () => 0, clearInterval: () => 0,
  AbortController, fetch, Blob: inert(), Worker, TextDecoder,
});
vm.runInContext(src + `
;globalThis.__t = {
  setGrid: (g) => { roundsGrid = g; },
  showcaseDecks, estimateRounds, cardsHintText, seatBiasCaption, blackjackBudgetProblem,
  presets: PRESETS, budget: BJ_NATIVE_HAND_BUDGET, pyBudget: BJ_PY_HAND_BUDGET,
  notEnough: NOT_ENOUGH_CARDS, largeBatchNote,
  setForm: (g, m) => { gameType = g; mode = m; },
  runBatch, replaySeed, applyRunConfig, configFromQuery,
  setBatchData: (d) => { batchData = d; },
  simulate: () => { simulate({ preventDefault() {} }); },
  submitRun, setUrlEngine: (e) => { urlEngine = e; }, linkRefusal: V2_LINK_UNAVAILABLE,
};`, ctx, { filename: "app.js" });
const t = ctx.__t;
const out = {};

// The showcase deck count, without and with the committed grid.
out.showcaseNoGrid = t.showcaseDecks();
t.setGrid(grid);
out.showcaseDecks = t.showcaseDecks();
out.gridDecks = grid.decks;
out.estimates = Object.fromEntries(grid.decks.map((d) => {
  const est = t.estimateRounds(1000, d);
  return [d, est ? { seconds: est.seconds, median: est.median, p10: est.p10, p90: est.p90 } : null];
}));
out.showcaseSeed = t.presets.war.seed;
out.showcasePlayers = t.presets.war.players;

out.hints = Object.fromEntries([[6, 3], [1000, 20], [1000, 256], [4, 1], [1000, 19], [53, 1], [52, 1]]
  .map(([p, d]) => [`${p}:${d}`, t.cardsHintText(p, d)]));
out.notEnough = t.notEnough;
out.captions = Object.fromEntries([[1000, 20], [1000, 256], [4, 1], [6, 3], [51, 1]]
  .map(([p, d]) => [`${p}:${d}`, t.seatBiasCaption(p, d)]));

out.budget = t.budget;
out.pyBudget = t.pyBudget;
const cases = [[200, 100, 1000], [200, 100, 500], [200, 100, 501], [10, 100, 10000], [41, 250, 1000],
  [67, 150, 1000], [1, 10000, 1001], [200, 10000, 10000], [7, 333, 4291], [1000, 10000, 50],
  [1000, 10000, 51], [1000, 10000, 10000], [999, 9999, 51], [1000, 2009, 250], [1000, 2011, 250],
  [1000, 1000, 1000], [123, 4567, 891], [1000, 1250, 1000], [1000, 9999, 100], [5, 10000, 19999],
  [1, 9999, 100005], [1000, 10000, 175]];
out.budgetMessages = cases.map(([s, r, g]) => ({ seats: s, rounds: r, games: g, msg: t.blackjackBudgetProblem(s, r, g) }));
const sd = t.presets.showdown;
out.showdown = { ...sd, strategies: [...sd.strategies], msg: t.blackjackBudgetProblem(sd.players, sd.rounds, sd.games) };

// A run that can't deal every player a card is refused before anything is
// sent; one card each is allowed (and does send).
const attempt = (game, runMode, fields) => {
  t.setForm(game, runMode);
  for (const [sel, value] of Object.entries(fields)) $el(sel).value = String(value);
  $el("#simulateBtn").disabled = false;
  $el("#error").textContent = "";
  const before = { fetch: sent.fetch.length, workers: sent.workers, posts: sent.posts.length };
  t.simulate();
  return {
    error: $el("#error").textContent,
    sent: sent.fetch.slice(before.fetch),
    workers: sent.workers - before.workers,
    posts: sent.posts.slice(before.posts),
  };
};
out.runs = {
  warSingleShort: attempt("war", "single", { "#players": 521, "#decks": 10 }),
  warSingleExact: attempt("war", "single", { "#players": 520, "#decks": 10 }),
  warBatchShort: attempt("war", "batch", { "#players": 1000, "#decks": 19, "#games": 10 }),
  bjBatchOver: attempt("blackjack", "batch", { "#players": 1000, "#decks": 77, "#rounds": 10000, "#games": 51 }),
  bjBatchFits: attempt("blackjack", "batch", { "#players": 1000, "#decks": 77, "#rounds": 10000, "#games": 50 }),
  // A Blackjack shoe short of four cards per place is refused before
  // anything is sent, in single games and batches alike.
  bjSingleShort: attempt("blackjack", "single", { "#players": 1000, "#decks": 76, "#rounds": 10 }),
  bjSingleShortSmall: attempt("blackjack", "single", { "#players": 13, "#decks": 1, "#rounds": 10 }),
  bjSingleExact: attempt("blackjack", "single", { "#players": 12, "#decks": 1, "#rounds": 10 }),
  bjBatchShort: attempt("blackjack", "batch", { "#players": 1000, "#decks": 76, "#rounds": 10, "#games": 1 }),
  bjBatchShortOverBudget: attempt("blackjack", "batch", { "#players": 1000, "#decks": 76, "#rounds": 10000, "#games": 10000 }),
};

// The "Large batch" note, per game and engine, at its thresholds.
out.notes = Object.fromEntries([
  ["bjNativeUnder", ["blackjack", 1, 99_999_999, "v2"]],
  ["bjNativeAt", ["blackjack", 1, 100_000_000, "v2"]],
  ["bjPythonUnder", ["blackjack", 1, 1_999_999, "v1"]],
  ["bjPythonAt", ["blackjack", 1, 2_000_000, "v1"]],
  ["warUnder", ["war", 1999, 0, "v2"]],
  ["warAt", ["war", 2000, 0, "v2"]],
].map(([name, args]) => [name, t.largeBatchNote(...args)]));

// A Blackjack batch run to the end on a stand-in server. `lines` is the
// stream's body, one line per read; the note is read before each read, so
// notes[0] is what was shown when the batch was sent and notes[k] what
// showed after line k. Without ReadableStream the page takes the buffered
// route and gets the result alone.
const loadingNote = () => ($el("#loadingNote").hidden ? "" : $el("#loadingNote").textContent);
const result = (engine) => ({
  game: "blackjack", engine, config: { base_seed: 1 }, elapsed: 0,
  aggregate: { games: 1, hands: 1, net: 0, ev: 0, per_strategy: {},
    session_net: { min: 0, max: 0, mean: 0, stdev: 0 }, worst: [], best: [] },
  games: [],
});
const batchRun = async (game, fields, lines, streaming) => {
  t.setForm(game, "batch");
  for (const [sel, value] of Object.entries(fields)) $el(sel).value = String(value);
  $el("#error").textContent = "";
  ctx.ReadableStream = streaming ? function ReadableStream() {} : undefined;
  const notes = [];
  const enc = new TextEncoder();
  let i = 0;
  reply = () => ({
    ok: true, status: 200,
    body: { getReader: () => ({ read: async () => {
      notes.push(loadingNote());
      if (i < lines.length) return { value: enc.encode(`${JSON.stringify(lines[i++])}\n`), done: false };
      return { value: undefined, done: true };
    } }) },
    json: async () => { notes.push(loadingNote()); return lines[lines.length - 1].result; },
  });
  const before = sent.fetch.length;
  const urlsBefore = urls.length;
  try {
    await t.runBatch();
  } finally {
    reply = null;
    ctx.ReadableStream = undefined;
  }
  return { notes, sent: sent.fetch.slice(before), bodies: sent.bodies.slice(before),
    error: $el("#error").textContent, urls: urls.slice(urlsBefore) };
};
const big = { "#players": 1000, "#decks": 77, "#rounds": 10000, "#games": 10 };  // 100M hands
const mid = { "#players": 100, "#decks": 16, "#rounds": 3000, "#games": 10 };  // 3M hands
const small = { "#players": 10, "#decks": 6, "#rounds": 100, "#games": 1000 };  // 1M hands
const progress = { progress: { done: 1, total: 10 } };
out.batchNotes = {
  bigNative: await batchRun("blackjack", big, [{ engine: "v2" }, progress, { result: result("v2") }], true),
  bigPython: await batchRun("blackjack", big, [{ engine: "v1" }, progress, { result: result("v1") }], true),
  midPython: await batchRun("blackjack", mid, [{ engine: "v1" }, progress, { result: result("v1") }], true),
  midNative: await batchRun("blackjack", mid, [{ engine: "v2" }, progress, { result: result("v2") }], true),
  smallPython: await batchRun("blackjack", small, [{ engine: "v1" }, progress, { result: result("v1") }], true),
  bigBuffered: await batchRun("blackjack", big, [{ result: result("v1") }], false),
  war: await batchRun("war", { "#players": 4, "#decks": 1, "#games": 2000 },
    [progress, { result: { ...result("v2"), game: "war" } }], true),
};

// The seed a batch sends for a typed seed: for Blackjack, the integer the
// browser engine plays for it (as an exact decimal string past 2^53); War's
// is sent as parsed.
const seedSent = async (game, text) => {
  const fields = game === "blackjack" ? small : { "#players": 4, "#decks": 1, "#games": 10 };
  const run = await batchRun(game, { ...fields, "#seed": text },
    [{ result: { ...result("v2"), game } }], false);
  return run.bodies[0].seed;
};
out.seedTexts = ["-5", "18446744073709551616", "18446744073709551615", "12345678901234567891",
  "9007199254740993", "42", "-0x10", "0x10", "9".repeat(400), "lucky", ""];
out.seedsSent = {};
for (const text of out.seedTexts) {
  out.seedsSent[text] = { blackjack: await seedSent("blackjack", text), war: await seedSent("war", text) };
}

// Batch links: an old one (no engine), one the Python fallback wrote
// (engine=v1), and one the native runner wrote. Each is sent as a fresh
// batch with no engine, checked against the native budget.
const linkRun = (query) => {
  const before = sent.fetch.length;
  $el("#error").textContent = "";
  t.applyRunConfig(t.configFromQuery(new URLSearchParams(query)));
  return { sent: sent.fetch.slice(before), bodies: sent.bodies.slice(before),
    error: $el("#error").textContent };
};
$el("#setup").requestSubmit = () => t.simulate();
const bjBatchLink = "game=blackjack&mode=batch&players=200&decks=16&rounds=100&games=1000" +
  "&strategies=basic,hit-below-17&seed=42&run=1";
out.batchLinks = {
  old: linkRun(bjBatchLink),
  python: linkRun(`${bjBatchLink}&engine=v1`),
  native: linkRun(`${bjBatchLink}&engine=v2`),
  overNative: linkRun("game=blackjack&mode=batch&players=1000&decks=77&rounds=10000&games=51" +
    "&strategies=basic&seed=42&run=1"),
};

// A batch row's Replay plays on the engine its batch ran on.
const replay = (engine, seats) => {
  t.setForm("blackjack", "batch");
  for (const [sel, value] of Object.entries({ "#players": seats, "#decks": 30, "#rounds": 50 })) {
    $el(sel).value = String(value);
  }
  $el("#error").textContent = "";
  t.setBatchData({ ...result(engine), config: { players: seats, decks: 30, rounds: 50, base_seed: 7 } });
  const before = { fetch: sent.fetch.length, workers: sent.workers, posts: sent.posts.length };
  t.replaySeed("9");
  return { sent: sent.fetch.slice(before.fetch), bodies: sent.bodies.slice(before.fetch),
    posts: sent.posts.slice(before.posts), workers: sent.workers - before.workers,
    error: $el("#error").textContent };
};
out.replays = { v2: replay("v2", 300), v1: replay("v1", 150) };

// A row's Replay plays the batch's table even when the form has changed
// since the batch ran (typed over, or left by a refused try): seats, decks,
// rounds and strategies all come from the batch.
const STRATEGIES = ["basic", "never-bust", "hit-below-15", "hit-below-16", "hit-below-17"];
const chip = (name) => {
  const on = new Set();
  return { dataset: { name }, classList: {
    contains: (c) => on.has(c),
    toggle: (c, force) => {
      const want = force === undefined ? !on.has(c) : Boolean(force);
      if (want) on.add(c); else on.delete(c);
      return want;
    },
  } };
};
$el("#stratChips").children = STRATEGIES.map(chip);
const formChosen = () => $el("#stratChips").children
  .filter((c) => c.classList.contains("on")).map((c) => c.dataset.name);
const replayAfterChange = (engine) => {
  t.setForm("blackjack", "batch");
  t.setBatchData({ ...result(engine), config: { players: 120, decks: 30, rounds: 50, games: 40,
    strategies: ["never-bust", "hit-below-16"], base_seed: 7 } });
  // The form after the batch: other seats, decks, rounds and strategies.
  for (const [sel, value] of Object.entries({ "#players": 12, "#decks": 2, "#rounds": 10000 })) {
    $el(sel).value = String(value);
  }
  for (const c of $el("#stratChips").children) c.classList.toggle("on", c.dataset.name === "basic");
  $el("#error").textContent = "";
  const before = { fetch: sent.fetch.length, messages: sent.messages.length };
  t.replaySeed("9");
  const prepare = sent.messages.slice(before.messages).filter((m) => m.type === "prepare")
    .map(({ game, seats, decks, rounds, strategies, seed }) =>
      ({ game, seats, decks, rounds, strategies, seed }));
  return { prepare, sent: sent.fetch.slice(before.fetch), bodies: sent.bodies.slice(before.fetch),
    form: { players: $el("#players").value, decks: $el("#decks").value,
      rounds: $el("#rounds").value, strategies: formChosen() },
    error: $el("#error").textContent };
};
out.replaysAfterChange = { v2: replayAfterChange("v2"), v1: replayAfterChange("v1") };
delete $el("#stratChips").children;

// A v2 Blackjack link in a browser without WebAssembly: refused whether it
// arrives as a link (submitRun) or as a submitted form (simulate). Either way
// the seed box is emptied, so the next plain Simulate sends no seed and the
// server draws a new one.
vm.runInContext("delete globalThis.WebAssembly", ctx);
const linkSeed = "994481711";
const linkAttempt = (via) => {
  t.setForm("blackjack", "single");
  for (const [sel, value] of Object.entries({ "#players": 200, "#decks": 16, "#rounds": 100 })) {
    $el(sel).value = String(value);
  }
  $el("#seed").value = linkSeed;
  $el("#simulateBtn").disabled = false;
  $el("#error").textContent = "";
  t.setUrlEngine("v2");
  const before = { fetch: sent.fetch.length, workers: sent.workers, posts: sent.posts.length };
  if (via === "submitRun") t.submitRun(); else t.simulate();
  const refused = {
    error: $el("#error").textContent,
    seedBox: $el("#seed").value,
    sent: sent.fetch.slice(before.fetch),
    workers: sent.workers - before.workers,
    posts: sent.posts.slice(before.posts),
  };
  // The next plain Simulate, with nothing changed.
  $el("#error").textContent = "";
  const next = sent.fetch.length;
  t.simulate();
  refused.nextSent = sent.fetch.slice(next);
  refused.nextSeed = sent.bodies.slice(next).map((b) => b && b.seed);
  return refused;
};
out.v2LinkNoWasm = {
  linkSeed,
  refusal: t.linkRefusal,
  viaSubmitRun: linkAttempt("submitRun"),
  viaSimulate: linkAttempt("simulate"),
};
out.replays.v2NoWasm = replay("v2", 300);
process.stdout.write(JSON.stringify(out));
