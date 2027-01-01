import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import vm from "node:vm";

const root = process.cwd();
const cycles = Math.max(1, Math.min(2, Number(process.env.AUTO_CYCLES) || 2));
const games = Math.max(1, Math.min(20, Number(process.env.GAME_COUNT) || 10));
const maxPlies = Math.max(20, Math.min(108, Number(process.env.MAX_PLIES) || 108));
const outDir = path.join(root, "artifacts", "autonomous");
fs.mkdirSync(outDir, { recursive: true });
const log = [];

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options
  });
}
function regression() {
  run("node", ["scripts/search-context-regression.mjs"]);
  run("node", ["scripts/movegen-regression.mjs"]);
  run("node", ["scripts/deploy-rules-regression.mjs"]);
}
function readReport() {
  return JSON.parse(fs.readFileSync(path.join(root, "artifacts", "server-training-report.json"), "utf8"));
}
function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}
function summarize(report) {
  const results = report.results || [];
  const wins = results.filter(game => game.winner && game.winner === game.candidateSide).length;
  const losses = results.filter(game => game.winner && game.winner !== game.candidateSide).length;
  const draws = results.filter(game => game.draw).length;
  const diagnostics = report.progress?.searchDiagnostics || {};
  return {
    gamesThisRun: report.gamesThisRun,
    totalGames: report.totalGames,
    candidateWins: wins,
    opponentWins: losses,
    championWins: losses,
    draws,
    candidateScoreRate: results.length ? Number(((wins + draws * 0.5) / results.length).toFixed(3)) : 0,
    opponentBreakdown: Object.fromEntries([...new Set(results.map(game => game.opponent || "initial-baseline"))].map(label => {
      const subset = results.filter(game => (game.opponent || "initial-baseline") === label);
      const opponentWins = subset.filter(game => game.winner && game.winner !== game.candidateSide).length;
      const opponentDraws = subset.filter(game => game.draw).length;
      return [label, { games: subset.length, candidateWins: subset.length - opponentWins - opponentDraws,
        opponentWins, draws: opponentDraws,
        candidateScoreRate: subset.length ? Number(((subset.length - opponentWins - opponentDraws + opponentDraws * 0.5) / subset.length).toFixed(3)) : 0 }];
    })),
    meanCompletedDepth: diagnostics.meanCompletedDepth || 0,
    meanElapsedMs: diagnostics.meanElapsedMs || 0,
    meanNodes: diagnostics.meanNodes || 0,
    repeatedPositionVisits: report.progress?.repeatedPositionVisitsThisRun || 0,
    threefoldPositionCount: report.progress?.threefoldPositionCountThisRun || 0,
    medianCycleLength: report.progress?.medianCycleLengthThisRun || 0,
    tdUpdates: report.totals?.tdUpdates || 0,
    mateUpdates: report.totals?.mateUpdates || 0,
    meanTdError: report.meanTdError || 0,
    weights: report.weights || {}
  };
}
function weightDelta(before, after) {
  const keys = Object.keys(after || {});
  return Object.fromEntries(keys.map(key => [key, Number(((Number(after[key]) || 0) - (Number(before?.[key]) || 0)).toFixed(6))]));
}
function summarizeGameDiagnostics(result) {
  const telemetry = Array.isArray(result.searchTelemetry) ? result.searchTelemetry : [];
  const history = Array.isArray(result.history) ? result.history : [];
  const sideSearch = Object.fromEntries(["先手", "後手"].map(side => {
    const rows = telemetry.filter(item => item.side === side);
    const counts = key => rows.filter(item => item.stopReason === key).length;
    return [side, {
      searches: rows.length,
      meanCompletedDepth: Number(mean(rows.map(item => item.completedDepth || 0)).toFixed(3)),
      meanNodes: Math.round(mean(rows.map(item => item.nodes || 0))),
      meanElapsedMs: Math.round(mean(rows.map(item => item.elapsedMs || 0))),
      checkSearches: rows.filter(item => item.inCheck).length,
      timeoutStops: counts("time-limit"),
      nodeLimitStops: counts("node-limit"),
      stopReasons: Object.fromEntries([...new Set(rows.map(item => item.stopReason || "unknown"))]
        .map(reason => [reason, rows.filter(item => (item.stopReason || "unknown") === reason).length]))
    }];
  }));
  const historyBySide = Object.fromEntries(["先手", "後手"].map(side => {
    const rows = history.filter(item => item.side === side);
    return [side, {
      placements: rows.filter(item => item.type === "place" || item.type === "deploy").length,
      moves: rows.filter(item => item.type === "move").length,
      captures: rows.reduce((sum, item) => sum + (Array.isArray(item.captured) ? item.captured.length : 0), 0)
    }];
  }));
  const kingsPresent = Object.fromEntries(["先手", "後手"].map(side => {
    const board = result.finalState?.board || [];
    return [side, board.some(row => Array.isArray(row) && row.some(stack =>
      Array.isArray(stack) && stack.some(piece => piece && piece.side === side && piece.name === "帥")))];
  }));
  return {
    endReason: result.endReason || "unknown",
    plies: result.plies || 0,
    totalNodes: result.nodes || 0,
    captures: result.captures || 0,
    deployments: result.deployments || 0,
    setup: result.setupDiagnostics || null,
    historyBySide,
    searchBySide: sideSearch,
    marshalPresentBySide: kingsPresent
  };
}
function writeLog() {
  fs.writeFileSync(path.join(outDir, "cycle-log.json"), JSON.stringify(log, null, 2));
}

async function runPairedValidation(candidateWeights, candidatePolicyWeightsBySide, pairs = 2, opponent = null) {
  const files = {
    "engine-20261107bb.js": "engine-20261107bb.js",
    "evaluation-20261107be.js": "evaluation-20261107be.js",
    "search-20261108cycle3.js": "search-20261108cycle3.js",
    "training-worker-20261107a.js": "training-worker-20261107a.js"
  };
  const self = {};
  const context = vm.createContext({
    self, window: self, console, Date, Math, Map, Set, Object, Array, Number,
    String, Boolean, JSON, Promise, Error, TypeError, performance, setTimeout, clearTimeout
  });
  context.importScripts = (...urls) => {
    for (const url of urls) {
      const name = path.basename(String(url).split("?")[0]);
      if (!files[name]) throw new Error("Unexpected worker import: " + url);
      vm.runInContext(fs.readFileSync(path.join(root, files[name]), "utf8"), context, { filename: files[name] });
    }
  };
  self.importScripts = context.importScripts;
  vm.runInContext(fs.readFileSync(path.join(root, files["training-worker-20261107a.js"]), "utf8"), context);
  const baseline = opponent?.weights || Object.fromEntries(["material","hand","position","activity","mobility","threats","exposure","kingSafety","mateNet"].map(key => [key, 1]));
  const baselinePolicyWeights = opponent?.policyWeightsBySide || { "先手": {}, "後手": {} };
  const searchOptions = { maxDepth: 8, timeMs: 5200, maxNodes: 60000, maxDeployCandidates: 8, maxTTEntries: 60000 };
  const play = (id, candidateSide, seed) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Paired validation timed out.")), 30 * 60 * 1000);
    self.postMessage = message => {
      clearTimeout(timeout);
      if (message && message.ok) resolve(message.result);
      else reject(new Error(message && message.error || "Validation worker returned no result."));
    };
    self.onmessage({ data: {
      id, candidateWeights, championWeights: baseline,
      candidatePolicyWeights: candidatePolicyWeightsBySide || { "先手": {}, "後手": {} },
      championPolicyWeights: baselinePolicyWeights, candidateSide, maxPlies,
      searchOptions, championSearchOptions: searchOptions, seed
    }});
  });
  const results = [];
  for (let pair = 0; pair < pairs; pair++) {
    const seedBase = Math.max(1, Number(process.env.VALIDATION_SEED_BASE) || 900001);
    const seed = seedBase + pair * 104729;
    for (const candidateSide of ["先手", "後手"]) {
      const result = await play("paired-validation-" + pair + "-" + candidateSide, candidateSide, seed);
      results.push({
        pair, seed, candidateSide, winner: result.winner || null, draw: !!result.draw,
        score: result.winner === candidateSide ? 1 : result.winner ? 0 : 0.5,
        plies: result.plies, nodes: result.nodes, startKey: result.startKey,
        diagnostics: summarizeGameDiagnostics(result),
        // Preserve enough ground-truth data to replay and diagnose side-specific
        // failures (especially early checkmates) instead of relying on aggregates.
        startState: result.startState || null,
        finalState: result.finalState || null,
        history: Array.isArray(result.history) ? result.history : [],
        searchTrace: (result.searchTelemetry || []).map(item => ({
          ply: item.ply, side: item.side, inCheck: !!item.inCheck,
          completedDepth: item.completedDepth, stopReason: item.stopReason,
          score: item.score, selectedMove: item.selectedMove,
          nodes: item.nodes, quiescenceNodes: item.quiescenceNodes,
          rootActionCount: item.rootActionCount, cutoffs: item.cutoffs,
          transpositionHits: item.transpositionHits,
          checkCacheHits: item.checkCacheHits,
          evaluationCacheHits: item.evaluationCacheHits,
          positionEvaluationCacheHits: item.positionEvaluationCacheHits,
          positionEvaluationCacheMisses: item.positionEvaluationCacheMisses,
          legalMoveCacheHits: item.legalMoveCacheHits,
          captureMoveCacheHits: item.captureMoveCacheHits,
          captureMoveCacheMisses: item.captureMoveCacheMisses,
          elapsedMs: item.elapsedMs,
          quiescenceDiagnostics: item.quiescenceDiagnostics || {},
          iterations: item.iterations || [],
          rootCandidates: (item.rootCandidates || []).slice(0, 5)
        }))
      });
    }
  }
  const bySide = Object.fromEntries(["先手","後手"].map(side => {
    const subset = results.filter(item => item.candidateSide === side);
    return [side, { games: subset.length, wins: subset.filter(x=>x.score===1).length,
      losses: subset.filter(x=>x.score===0).length, draws: subset.filter(x=>x.score===0.5).length,
      scoreRate: subset.length ? Number((subset.reduce((sum,x)=>sum+x.score,0)/subset.length).toFixed(3)) : 0 }];
  }));
  // Every paired game contains both actual sides. Count draws once per side,
  // not by adding each draw to a filtered subset that inflates the denominator.
  const actualSideResults = Object.fromEntries(["先手", "後手"].map(side => {
    const wins = results.filter(item => item.winner === side).length;
    const draws = results.filter(item => item.draw).length;
    const games = results.length;
    return [side, {
      games, wins, losses: games - wins - draws, draws,
      scoreRate: games ? Number(((wins + draws * 0.5) / games).toFixed(3)) : 0
    }];
  }));
  const matchedStartPositions = Array.from({ length: pairs }, (_, pair) => {
    const pairResults = results.filter(item => item.pair === pair);
    return pairResults.length === 2 &&
      pairResults.every(item => typeof item.startKey === "string" && item.startKey.length > 0) &&
      pairResults[0].startKey === pairResults[1].startKey;
  }).every(Boolean);
  if (!matchedStartPositions) {
    throw new Error("Paired validation did not produce identical, non-empty start-position keys for every pair.");
  }
  return {
    games: results.length, pairs, results, bySide, actualSideResults,
    scoreRate: Number((results.reduce((sum,x)=>sum+x.score,0)/results.length).toFixed(3)),
    matchedStartPositions,
    opponentLabel: opponent?.label || "initial-baseline"
  };
}

if (process.env.VALIDATION_ONLY === "1") {
  const checkpointPath = process.env.VALIDATION_CHECKPOINT_PATH;
  if (!checkpointPath) throw new Error("VALIDATION_CHECKPOINT_PATH is required.");
  const checkpoint = JSON.parse(fs.readFileSync(path.resolve(root, checkpointPath), "utf8"));
  if (checkpoint.format !== "gungi-server-training-checkpoint" ||
      ![1, 2].includes(checkpoint.version) ||
      !Number.isFinite(Number(checkpoint.games)) || Number(checkpoint.games) < 1) {
    throw new Error("The supplied training checkpoint is invalid or incomplete.");
  }
  const featureKeys = ["material","hand","position","activity","mobility","threats","exposure","kingSafety","mateNet"];
  const candidateWeights = {};
  for (const key of featureKeys) {
    const value = Number(checkpoint.weights && checkpoint.weights[key]);
    if (!Number.isFinite(value) || value < 0.25 || value > 2.5) {
      throw new Error("Invalid learned weight in checkpoint: " + key);
    }
    candidateWeights[key] = value;
  }
  const pairs = Math.max(1, Math.min(25, Number(process.env.VALIDATION_PAIRS) || 25));
  regression();
  const candidatePolicy = checkpoint.policyWeightsBySide || { "先手": {}, "後手": {} };
  const pairedValidation = await runPairedValidation(candidateWeights, candidatePolicy, pairs);
  // Keep this bounded validation focused on the unchanged initial baseline.
  // Historical-opponent round robins are intentionally excluded here because
  // they multiplied runtime and caused the six-hour job limit to be reached.
  const historicalOpponentValidations = [];
  const summary = {
    success: true,
    mode: "validation-only-no-training",
    candidateCheckpointGames: Number(checkpoint.games),
    checkpointUpdatedAt: checkpoint.updatedAt || null,
    pairs,
    seedBase: Math.max(1, Number(process.env.VALIDATION_SEED_BASE) || 900001),
    ...pairedValidation,
    historicalOpponentValidations,
    baselineWeights: Object.fromEntries(featureKeys.map(key => [key, 1])),
    promotionDecision: "not-automatic; retain champion pending a larger statistically meaningful validation",
    note: "Candidate checkpoint weights were evaluated against the unchanged baseline. No training or checkpoint mutation was performed."
  };
  fs.writeFileSync(path.join(outDir, "paired-validation-only.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({
    event: "paired-validation-only-complete",
    success: summary.success,
    candidateCheckpointGames: summary.candidateCheckpointGames,
    games: summary.games,
    pairs: summary.pairs,
    scoreRate: summary.scoreRate,
    bySide: summary.bySide,
    actualSideResults: summary.actualSideResults,
    matchedStartPositions: summary.matchedStartPositions
  }, null, 2));
  process.exit(0);
}

console.log(JSON.stringify({
  event: "free-autonomous-training-start",
  mode: "deterministic-self-play-and-TD-weight-learning",
  cycles,
  gamesPerCycle: games,
  maxPlies
}));
regression();

let previousWeights = null;
for (let cycle = 1; cycle <= cycles; cycle++) {
  console.log(JSON.stringify({ event: "cycle-start", cycle, cycles, games }));
  try {
    run("node", ["scripts/server-training.mjs"], {
      // Discard per-move stdout to avoid buffer exhaustion; retain stderr for diagnosis.
      stdio: ["ignore", "ignore", "pipe"],
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        GAME_COUNT: String(games),
        MAX_PLIES: String(maxPlies),
        CHECKPOINT_EVERY: "1",
        SEARCH_PROFILE: process.env.AUTO_SEARCH_PROFILE === "five-second" || process.env.AUTO_SEARCH_PROFILE === "five-second-efficient" ? "five-second-efficient" : process.env.AUTO_SEARCH_PROFILE === "deep" ? "deep" : "standard",
        TRAINING_STATE_DIR: ".training-state"
      }
    });
  } catch (error) {
    const failed = {
      cycle,
      status: "incomplete",
      failedAt: new Date().toISOString(),
      error: String(error?.stderr || error?.message || error).slice(-12000),
      checkpointPolicy: "Only fully completed games are retained; incomplete games are excluded."
    };
    log.push(failed);
    writeLog();
    console.log(JSON.stringify({ event: "cycle-incomplete", ...failed }));
    break;
  }
  const report = readReport();
  const metrics = summarize(report);
  const initialWeights = previousWeights || report.results?.[0]?.weightsBefore || {};
  const delta = weightDelta(initialWeights, metrics.weights);
  const entry = {
    cycle,
    status: "completed",
    metrics,
    weightDeltaFromPreviousCycle: delta,
    learningUpdatedWeights: Object.values(delta).some(value => value !== 0)
  };
  log.push(entry);
  fs.writeFileSync(path.join(outDir, "cycle-" + cycle + "-training-report.json"), JSON.stringify(report, null, 2));
  writeLog();
  console.log(JSON.stringify({ event: "cycle-analysis", ...entry }));

  if (!report.success || !report.gamesThisRun) {
    entry.status = "stopped-no-valid-training-result";
    writeLog();
    throw new Error("Training report did not confirm a successful non-empty training run.");
  }
  regression();
  previousWeights = metrics.weights;
  if (cycle < cycles && !entry.learningUpdatedWeights) {
    entry.status = "stopped-no-weight-change";
    writeLog();
    console.log(JSON.stringify({ event: "cycle-stop", reason: "no-learned-weight-change", cycle }));
    break;
  }
}
const latest = log[log.length - 1];
if (!latest || latest.status !== "completed") {
  const summary = {
    success: false,
    incomplete: true,
    mode: "no-paid-model-api",
    cyclesCompleted: log.filter(item => item.status === "completed").length,
    cyclesAttempted: log.length,
    cycleLog: log,
    promotionDecision: "not evaluated; incomplete cycles are never used to promote a candidate",
    note: "A partial diagnostic artifact is emitted; only fully completed games are retained in the checkpoint."
  };
  fs.writeFileSync(path.join(outDir, "final-summary.json"), JSON.stringify(summary, null, 2));
  writeLog();
  console.log(JSON.stringify({ event: "free-autonomous-training-incomplete", ...summary }, null, 2));
} else {
const finalReport = readReport();
const pairedValidation = await runPairedValidation(
  latest?.metrics?.weights || finalReport.weights || {},
  finalReport.policyWeightsBySide || { "先手": {}, "後手": {} }, 2
);
const historicalOpponentValidations = [];
let savedCheckpoint = {};
try { savedCheckpoint = JSON.parse(fs.readFileSync(path.join(root, ".training-state", "checkpoint.json"), "utf8")); } catch {}
for (const opponent of (savedCheckpoint.opponentPool || []).filter(item => item.label !== "initial-baseline").slice(-3)) {
  historicalOpponentValidations.push(await runPairedValidation(
    latest?.metrics?.weights || finalReport.weights || {},
    finalReport.policyWeightsBySide || { "先手": {}, "後手": {} }, 2, opponent
  ));
}
fs.writeFileSync(path.join(outDir, "paired-validation.json"), JSON.stringify(pairedValidation, null, 2));
fs.writeFileSync(path.join(outDir, "final-summary.json"), JSON.stringify({
  success: true,
  mode: "no-paid-model-api",
  cyclesCompleted: log.length,
  latestMetrics: latest?.metrics || null,
  pairedValidation,
  historicalOpponentValidations,
  promotionDecision: "not-automatic; retain champion until a larger statistically meaningful paired test confirms improvement",
  note: "Engine source code was not rewritten. TD(lambda), mate-sample and side-specific policy learning were followed by matched-start validation against the unchanged baseline champion."
}, null, 2));
writeLog();
console.log(JSON.stringify({
  event: "free-autonomous-training-complete",
  cyclesCompleted: log.length,
  latestMetrics: latest?.metrics || null
}, null, 2));
}
