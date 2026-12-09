// Plays Blackjack sessions on the committed WebAssembly build of the Rust
// core (web/core/) and checks the browser playback path against the page's
// own v1 reader. For each session it asks the engine for the v1-shaped event
// log (blackjackSimulateWithEvents), indexes it with buildIndexBlackjack and
// downsampleCounts from web/app.js -- exactly what the page does with a
// server response -- and compares that, round by round, with what the worker
// path returns (BlackjackPrepareJob + roundView, seeking in and out of
// order). Prints a JSON report; driven by tests/test_blackjack_wasm.py.
import fs from "node:fs";
import vm from "node:vm";

const root = new URL("../web/", import.meta.url);
const glue = fs.readFileSync(new URL("core/ludicrous_wasm.js", root), "utf8");
const bytes = fs.readFileSync(new URL("core/ludicrous_wasm_bg.wasm", root));
const app = fs.readFileSync(new URL("app.js", root), "utf8");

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
  Uint32Array, Int32Array, Float32Array, URLSearchParams, location: { search: "", href: "http://x/" },
  history: inert(), performance: inert(), TextDecoder, TextEncoder, WebAssembly, URL,
  FinalizationRegistry, WeakRef,
  setTimeout: () => 0, clearTimeout: () => 0, setInterval: () => 0, clearInterval: () => 0,
  AbortController, fetch: () => new Promise(() => {}), Blob: inert(), Worker: inert(),
});
vm.runInContext(glue + "\n;globalThis.__wasm = wasm_bindgen;", ctx, { filename: "ludicrous_wasm.js" });
vm.runInContext(app + `
;globalThis.__t = { buildIndexBlackjack, downsampleCounts, chartSampleRounds, blackjackShoeProblem };`,
ctx, { filename: "app.js" });
const w = ctx.__wasm;
w.initSync({ module: bytes });
const t = ctx.__t;

const ALL = "basic,never-bust,hit-below-15,hit-below-16,hit-below-17";
const cases = [
  [1, 1, 300, "basic", 1],
  [3, 1, 30, ALL, 4],
  [7, 6, 250, ALL, 7],
  [12, 1, 40, "basic,hit-below-17", 10],
  [50, 8, 60, "never-bust,basic", 3],
  [200, 16, 25, ALL, 2],
  [1000, 77, 6, "hit-below-17,basic,basic", 5],
  [1000, 1000, 4, ALL, 6],
];

const plain = (x) => JSON.parse(JSON.stringify(x));
const out = { cases: [] };
for (const [seats, decks, rounds, strategies, seed] of cases) {
  const report = { seats, decks, rounds, strategies, seed, mismatches: [] };
  const ndjson = w.blackjackSimulateWithEvents(seats, decks, rounds, strategies, seed);
  const events = ndjson.trim().split("\n").map((line) => JSON.parse(line));
  const v1 = t.buildIndexBlackjack(events, rounds);
  const v1Chart = t.downsampleCounts(v1.bankrollSeries, rounds);

  const job = new w.BlackjackPrepareJob(seats, decks, rounds, strategies, seed,
    Uint32Array.from(t.chartSampleRounds(rounds)));
  while (!job.step(Math.max(1, Math.floor(200_000 / seats)))) { /* run */ }
  const prepared = job.finish();
  const summary = JSON.parse(prepared.summaryJson());
  const xs = Array.from(prepared.chartRounds());
  const raw = prepared.chartSeries();
  report.summaryMatchesSimulate =
    JSON.stringify(summary) === JSON.stringify(JSON.parse(w.blackjackSimulate(seats, decks, rounds, strategies, seed)));
  report.chartRoundsMatch = JSON.stringify(xs) === JSON.stringify(v1Chart.rounds);
  let chartOk = true;
  for (let s = 0; s < seats; s++) {
    for (let k = 0; k < xs.length; k++) {
      if (raw[k * seats + s] / 2 !== v1Chart.series[s + 1][k]) chartOk = false;
    }
  }
  report.chartSeriesMatch = chartOk;
  const lastSettled = events.filter((e) => e.type === "RoundSettled").at(-1);
  report.finalBankrollsMatch = Object.entries(summary.seats)
    .every(([sid, seat]) => seat.bankroll === lastSettled.bankrolls[sid]);
  report.namesMatch = JSON.stringify(Object.fromEntries(
    Object.entries(summary.seats).map(([sid, seat]) => [sid, seat.name]))) ===
    JSON.stringify(v1.namesFromEvents);
  report.strategiesMatch = JSON.stringify(Object.fromEntries(
    Object.entries(summary.seats).map(([sid, seat]) => [sid, seat.strategy]))) ===
    JSON.stringify(v1.strategiesFromEvents);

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
    if (JSON.stringify(view) !== JSON.stringify(want)) {
      report.mismatches.push({ round: r, view, want });
      if (report.mismatches.length >= 2) break;
    }
  }
  report.roundsChecked = order.length;
  report.nullAtZero = prepared.roundView(0) === "null";
  prepared.free();
  out.cases.push(report);
}
out.shoeProblem = {
  fits: t.blackjackShoeProblem(1000, 77),
  short: t.blackjackShoeProblem(1000, 76),
};
try {
  new w.BlackjackPrepareJob(1000, 76, 5, "basic", 1, Uint32Array.from([0]));
  out.engineShortShoe = null;
} catch (error) {
  out.engineShortShoe = String(error.message || error);
}
try {
  new w.BlackjackPrepareJob(1001, 100, 5, "basic", 1, Uint32Array.from([0]));
  out.engineTooManySeats = null;
} catch (error) {
  out.engineTooManySeats = String(error.message || error);
}
console.log(JSON.stringify(out));
