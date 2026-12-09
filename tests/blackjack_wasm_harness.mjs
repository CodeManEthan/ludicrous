// Plays Blackjack sessions on the committed WebAssembly build of the Rust
// core (web/core/) the way the page's worker does (BlackjackPrepareJob in
// steps of 250,000 hands, then roundView, in and out of order), and holds
// every round to the Python engine. The sessions' v1-shaped event logs come
// from the Python engine run on the v2 random source
// (tests/test_blackjack_wasm.py writes them to the file named by
// LUDICROUS_BJ_CASES); each log is indexed with buildIndexBlackjack and
// downsampleCounts from web/app.js -- exactly what the page does with a
// server response -- and compared with the worker's round views and chart.
// A case with pinRounds also returns the summary and those rounds' views as
// the engine printed them, for the test to hold against the pinned v2 games.
// `typed` seeds come back with the game the browser plays for each.
// Prints a JSON report.
import fs from "node:fs";
import vm from "node:vm";

const root = new URL("../web/", import.meta.url);
const glue = fs.readFileSync(new URL("core/ludicrous_wasm.js", root), "utf8");
const bytes = fs.readFileSync(new URL("core/ludicrous_wasm_bg.wasm", root));
const app = fs.readFileSync(new URL("app.js", root), "utf8");
const input = JSON.parse(fs.readFileSync(process.env.LUDICROUS_BJ_CASES, "utf8"));

const inert = () => new Proxy(function () {}, {
  get: (_, k) => (k === Symbol.toPrimitive ? () => "" : k === "value" ? "" : inert()),
  set: () => true,
  defineProperty: () => true,
  deleteProperty: () => true,
  apply: () => inert(),
  construct: () => inert(),
});
const ctx = vm.createContext({
  window: inert(), document: inert(), localStorage: inert(), navigator: inert(),
  requestAnimationFrame: () => 0, matchMedia: inert(), console, Intl, Math, JSON,
  Number, Object, Array, Map, Set, Symbol, Proxy, Promise, Date, Error, Uint8Array,
  Uint32Array, Int32Array, Float32Array, URLSearchParams, URL,
  location: { search: "", href: "http://x/" }, history: inert(), performance: inert(),
  TextDecoder, TextEncoder, WebAssembly, FinalizationRegistry, WeakRef,
  setTimeout: () => 0, clearTimeout: () => 0, setInterval: () => 0, clearInterval: () => 0,
  AbortController, fetch: () => new Promise(() => {}), Blob: inert(), Worker: inert(),
});
vm.runInContext(glue + "\n;globalThis.__wasm = wasm_bindgen;", ctx, { filename: "ludicrous_wasm.js" });
vm.runInContext(app + `
;globalThis.__t = { buildIndexBlackjack, downsampleCounts, chartSampleRounds,
  blackjackShoeProblem, buildV2BlackjackState, parseSeed, engineSeed };`,
ctx, { filename: "app.js" });
const w = ctx.__wasm;
w.initSync({ module: bytes });
const t = ctx.__t;

// The worker's step, in hands (seats x rounds).
const STEP_HANDS = 250_000;
const plain = (x) => JSON.parse(JSON.stringify(x));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const out = { cases: [] };
for (const c of input.cases) {
  const { seats, decks, rounds, strategies, seed, events, pinRounds } = c;
  const report = { seats, decks, rounds, strategies, seed, mismatches: [] };
  const v1 = t.buildIndexBlackjack(events, rounds);
  const v1Chart = t.downsampleCounts(v1.bankrollSeries, rounds);

  const job = new w.BlackjackPrepareJob(seats, decks, rounds, strategies.join(","), seed,
    Uint32Array.from(t.chartSampleRounds(rounds)));
  while (!job.step(STEP_HANDS)) { /* run */ }
  const prepared = job.finish();
  const chartRounds = prepared.chartRounds();
  const chartSeries = prepared.chartSeries();
  // What the page builds from the worker's reply.
  const summaryJson = prepared.summaryJson();
  const state = t.buildV2BlackjackState({
    summary: JSON.parse(summaryJson), numSeats: prepared.numSeats,
    chartRounds, chartSeries, standings: prepared.standings(),
  });
  // Compared with the Python summary by the test, key order aside.
  report.summary = plain(state.summary);
  report.standings = plain(state.standings);
  report.chartMatchesV1 = same(plain(state.chartData), plain(v1Chart));
  report.namesMatch = same(state.names, v1.namesFromEvents);
  report.strategiesMatch = same(state.strategies, v1.strategiesFromEvents);

  // Every round in order, then a scattering of seeks.
  const order = [];
  for (let r = 1; r <= rounds; r++) order.push(r);
  for (const r of [rounds, 1, Math.ceil(rounds / 2), 2, rounds - 1, Math.ceil(rounds / 3)]) {
    if (r >= 1 && r <= rounds) order.push(r);
  }
  for (const r of order) {
    const view = JSON.parse(prepared.roundView(r));
    delete view.round;
    const want = plain(v1.perRound[r]);
    if (!same(view, want)) {
      report.mismatches.push({ round: r, view, want });
      if (report.mismatches.length >= 2) break;
    }
  }
  report.roundsChecked = order.length;
  if (pinRounds) {
    report.pins = { summary: summaryJson, rounds: {} };
    for (const r of pinRounds) {
      report.pins.rounds[r] = { view: prepared.roundView(r), want: plain(v1.perRound[r]) };
    }
  }
  report.nullAtZero = prepared.roundView(0) === "null";
  prepared.free();
  out.cases.push(report);
}
// Seeds as the page takes them: typed into the seed box (`text`), or a
// batch row's seed (`json`, the number as the server wrote it), which the
// page parses from JSON and a row's Replay puts back in the seed box as
// text. For each, the summary the browser engine plays (the worker passes
// parseSeed's number straight to the core) and the seed a Blackjack batch
// sends for it.
out.typed = (input.typed || []).map(({ text, json, seats, decks, rounds, strategies }) => {
  const shown = json === undefined ? text : String(JSON.parse(json));
  const seed = t.parseSeed(shown);
  const job = new w.BlackjackPrepareJob(seats, decks, rounds, strategies.join(","), seed,
    Uint32Array.from(t.chartSampleRounds(rounds)));
  while (!job.step(STEP_HANDS)) { /* run */ }
  const prepared = job.finish();
  const summary = prepared.summaryJson();
  prepared.free();
  return { shown, sent: JSON.parse(JSON.stringify(t.engineSeed(seed))), summary };
});
out.shoeProblem = {
  fits: t.blackjackShoeProblem(1000, 77),
  short: t.blackjackShoeProblem(1000, 76),
};
for (const [key, args] of [["engineShortShoe", [1000, 76]], ["engineTooManySeats", [1001, 300]]]) {
  try {
    new w.BlackjackPrepareJob(args[0], args[1], 5, "basic", 1, Uint32Array.from([0]));
    out[key] = null;
  } catch (error) {
    out[key] = String(error.message || error);
  }
}
console.log(JSON.stringify(out));
