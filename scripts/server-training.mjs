import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
    const file = files[name];
    if (!file) throw new Error("Unexpected worker import: " + url);
    vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context, { filename: file });
  }
};
self.importScripts = context.importScripts;
vm.runInContext(fs.readFileSync(path.join(root, files["training-worker-20261107a.js"]), "utf8"), context, {
  filename: "training-worker-20261107a.js"
});

const FEATURES = ["material","hand","position","activity","mobility","threats","exposure","kingSafety","mateNet"];
const BASELINE = Object.fromEntries(FEATURES.map(key => [key, 1]));
const stateDir = process.env.TRAINING_STATE_DIR || path.join(root, ".training-state");
const checkpointPath = path.join(stateDir, "checkpoint.json");
const outputDir = path.join(root, "artifacts");
const gamesRequested = Math.max(1, Math.min(100, Number(process.env.GAME_COUNT) || 10));
const maxPlies = Math.max(20, Math.min(108, Number(process.env.MAX_PLIES) || 108));
const checkpointEvery = Math.max(1, Math.min(10, Number(process.env.CHECKPOINT_EVERY) || 1));
const searchProfile = ["five-second", "five-second-efficient", "deep"].includes(process.env.SEARCH_PROFILE) ? process.env.SEARCH_PROFILE : "standard";
const searchOptions = searchProfile === "five-second"
  ? { maxDepth: 8, timeMs: 5200, maxNodes: 60000, maxDeployCandidates: 12, maxTTEntries: 60000 }
  : searchProfile === "five-second-efficient"
    ? { maxDepth: 8, minimumDepth: 1, timeMs: 5200, maxNodes: 60000, maxDeployCandidates: 8, maxTTEntries: 60000 }
    : searchProfile === "deep"
      ? { maxDepth: 8, minimumDepth: 4, timeMs: 1800, maxNodes: 5000, maxDeployCandidates: 8, maxTTEntries: 30000 }
      : {};

function normalizePolicyWeights(input) {
  const weights = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return weights;
  for (const [key, raw] of Object.entries(input)) {
    const value = Number(raw);
    if (key.length > 160 || !Number.isFinite(value)) continue;
    weights[key] = Math.max(-180, Math.min(180, value));
  }
  return weights;
}
function normalizePolicyWeightsBySide(input) {
  if (input && typeof input === "object" && !Array.isArray(input) &&
      (input["先手"] || input["後手"])) {
    return { "先手": normalizePolicyWeights(input["先手"]), "後手": normalizePolicyWeights(input["後手"]) };
  }
  const legacy = normalizePolicyWeights(input);
  return { "先手": { ...legacy }, "後手": { ...legacy } };
}
function trainPolicySamples(samples, outcome, initial) {
  const weights = { ...initial };
  const reward = outcome > 0 ? 1 : outcome < 0 ? -1 : 0;
  const legacy = new Set();
  let updates = 0, pairwiseUpdates = 0;
  for (const sample of samples || []) {
    // Backward compatibility with checkpoints/runs that stored only the chosen key.
    if (typeof sample === "string") {
      if (sample.length > 0 && sample.length <= 160) legacy.add(sample);
      continue;
    }
    if (!sample || typeof sample.chosen !== "string" || sample.chosen.length > 160) continue;
    const alternatives = Array.isArray(sample.alternatives) ? sample.alternatives
      .filter(item => item && typeof item.key === "string" && item.key.length > 0 &&
        item.key.length <= 160 && item.key !== sample.chosen && Number.isFinite(Number(item.score))) : [];
    if (!alternatives.length || reward === 0) continue;
    const unique = [...new Map(alternatives.map(item => [item.key, item])).values()];
    const chosenScore = Number(sample.chosenScore) || 0;
    const previousChosen = Number(weights[sample.chosen]) || 0;
    const step = 2.4;
    weights[sample.chosen] = Math.max(-180, Math.min(180, previousChosen * 0.999 + reward * step));
    for (const alternative of unique) {
      const gap = Math.max(-1, Math.min(1, (chosenScore - Number(alternative.score)) / 600));
      const confidence = 0.5 + Math.abs(gap) * 0.5;
      const previous = Number(weights[alternative.key]) || 0;
      weights[alternative.key] = Math.max(-180, Math.min(180,
        previous * 0.999 - reward * step * confidence / unique.length));
      pairwiseUpdates++;
    }
    updates++;
  }
  // Legacy samples continue to receive a small outcome signal; new samples use pairwise credit assignment.
  for (const key of legacy) {
    const previous = Number(weights[key]) || 0;
    weights[key] = Math.max(-180, Math.min(180, previous * 0.995 + reward * 4));
    updates++;
  }
  return { weights, updates, pairwiseUpdates, distinctKeys: Object.keys(weights).length };
}
function normalizeWeights(input) {
  const weights = {};
  for (const key of FEATURES) {
    const value = Number(input && input[key]);
    if (!Number.isFinite(value) || value < 0.25 || value > 2.5) {
      throw new Error("Invalid checkpoint weight: " + key);
    }
    weights[key] = value;
  }
  return weights;
}
function trimOpponentPool(pool) {
  const valid = (Array.isArray(pool) ? pool : []).filter(item =>
    item && item.weights && typeof item.weights === "object"
  ).map(item => ({
    label: String(item.label || "historical"),
    weights: normalizeWeights(item.weights),
    policyWeightsBySide: normalizePolicyWeightsBySide(item.policyWeightsBySide || {})
  }));
  const baseline = valid.find(item => item.label === "initial-baseline");
  const history = valid.filter(item => item.label !== "initial-baseline").slice(-3);
  return baseline ? [baseline, ...history] : history.slice(-4);
}
function readCheckpoint() {
  try {
    const saved = JSON.parse(fs.readFileSync(checkpointPath, "utf8"));
    if (saved.format !== "gungi-server-training-checkpoint" || ![1,2].includes(saved.version)) return null;
    return {
      format: saved.format, version: 2,
      games: Math.max(0, Number(saved.games) || 0),
      weights: normalizeWeights(saved.weights),
      policyWeightsBySide: normalizePolicyWeightsBySide(saved.policyWeightsBySide || saved.policyWeights),
      opponentPool: trimOpponentPool(saved.opponentPool),
      totals: saved.totals && typeof saved.totals === "object" ? saved.totals : {},
      updatedAt: saved.updatedAt || null
    };
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Checkpoint could not be loaded; starting from baseline:", error.message);
    return null;
  }
}
function valueOf(features, weights) {
  const raw = FEATURES.reduce((sum, key) => sum + weights[key] * (features[key] || 0), 0) / 1800;
  return Math.tanh(Math.max(-8, Math.min(8, raw)));
}
function trainTrajectory(trajectory, finalTarget, initial) {
  const weights = { ...initial };
  const trace = Object.fromEntries(FEATURES.map(key => [key, 0]));
  const updateDiagnostics = Object.fromEntries(FEATURES.map(key => [key, { tdDelta: 0, regularization: 0, net: 0, absolute: 0 }]));
  const alpha = 0.0025, gamma = 0.985, lambda = 0.72, regularization = 0.06;
  let absoluteError = 0, updates = 0;
  for (let i = 0; i < trajectory.length; i++) {
    const current = trajectory[i];
    const currentValue = valueOf(current, weights);
    const terminal = i === trajectory.length - 1;
    const nextValue = terminal ? finalTarget : valueOf(trajectory[i + 1], weights);
    const delta = (terminal ? finalTarget : gamma * nextValue) - currentValue;
    for (const key of FEATURES) {
      trace[key] = gamma * lambda * trace[key] + (current[key] || 0) / 1800;
      const gradient = 1 - currentValue * currentValue;
      const tdUpdate = delta * gradient * trace[key];
      const regularizationUpdate = -regularization * (weights[key] - 1);
      const update = tdUpdate + regularizationUpdate;
      updateDiagnostics[key].tdDelta += alpha * tdUpdate;
      updateDiagnostics[key].regularization += alpha * regularizationUpdate;
      updateDiagnostics[key].net += alpha * update;
      updateDiagnostics[key].absolute += Math.abs(alpha * update);
      weights[key] = Math.max(0.25, Math.min(2.5, weights[key] + alpha * update));
    }
    absoluteError += Math.abs(delta);
    updates++;
  }
  return { weights, meanTdError: updates ? absoluteError / updates : 0, updates, updateDiagnostics };
}
function trainMateSamples(samples, initial) {
  const weights = { ...initial };
  let updates = 0;
  for (const sample of samples || []) {
    const x = ((sample.features && sample.features.mateNet) || 0) / 600;
    if (!x) continue;
    const prediction = Math.tanh(weights.mateNet * x);
    const delta = sample.target - prediction;
    weights.mateNet = Math.max(0.25, Math.min(2.5,
      weights.mateNet + 0.06 * delta * (1 - prediction * prediction) * x));
    updates++;
  }
  return { weights, updates };
}
function saveCheckpoint(checkpoint) {
  fs.mkdirSync(stateDir, { recursive: true });
  const temporary = checkpointPath + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify({
    format: "gungi-server-training-checkpoint", version: 2,
    games: checkpoint.games, weights: checkpoint.weights,
    policyWeightsBySide: checkpoint.policyWeightsBySide || { "先手": {}, "後手": {} },
    opponentPool: trimOpponentPool(checkpoint.opponentPool),
    totals: checkpoint.totals,
    updatedAt: new Date().toISOString()
  }, null, 2));
  fs.renameSync(temporary, checkpointPath);
}
function playGame(id, candidateWeights, championWeights, candidatePolicyWeights, championPolicyWeights, candidateSide, seed, searchOptions) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Self-play game timed out after 15 minutes; incomplete games are not used for learning.")), 15 * 60 * 1000);
    self.postMessage = message => {
      clearTimeout(timeout);
      if (message && message.ok) resolve(message.result);
      else reject(new Error(message && message.error || "Training worker returned no result."));
    };
    self.onmessage({ data: { id, candidateWeights, championWeights, candidatePolicyWeights, championPolicyWeights, candidateSide, maxPlies, seed, searchOptions, championSearchOptions: searchOptions } });
  });
}

const previous = readCheckpoint();
let checkpoint = previous || {
  format: "gungi-server-training-checkpoint", version: 2, games: 0,
  weights: { ...BASELINE }, policyWeightsBySide: { "先手": {}, "後手": {} },
  opponentPool: [],
  totals: { candidateWins: 0, championWins: 0, draws: 0, nodes: 0, plies: 0, tdUpdates: 0, mateUpdates: 0, tdErrorSum: 0, tdErrorGames: 0 }
};
// The unchanged initial AI is always retained as a reference opponent. Historical
// snapshots are added every 10 completed games and rotated with the baseline.
if (!Array.isArray(checkpoint.opponentPool)) checkpoint.opponentPool = [];
if (!checkpoint.opponentPool.some(item => item.label === "initial-baseline")) {
  checkpoint.opponentPool.unshift({
    label: "initial-baseline", weights: { ...BASELINE },
    policyWeightsBySide: { "先手": {}, "後手": {} }
  });
}
checkpoint.opponentPool = trimOpponentPool(checkpoint.opponentPool);
const runResults = [];
const runStartedAt = new Date().toISOString();
console.log(JSON.stringify({
  event: "training-start", resumed: !!previous, startingGames: checkpoint.games,
  gamesRequested, maxPlies, searchProfile, searchOptions, startingWeights: checkpoint.weights
}));
fs.mkdirSync(outputDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

const startingGames = checkpoint.games;
let pairedOpponent = null;
for (let index = 0; index < gamesRequested; index++) {
  const candidateSide = (checkpoint.games % 2 === 0) ? "先手" : "後手";
  const beforeWeights = { ...checkpoint.weights };
  const gameNumber = checkpoint.games + 1;
  const beforePolicyWeightsBySide = { "先手": { ...(checkpoint.policyWeightsBySide["先手"] || {}) }, "後手": { ...(checkpoint.policyWeightsBySide["後手"] || {}) } };
  // Pair adjacent games within this run, even when a resumed checkpoint starts
  // with the opposite side. Hold the selected opponent across both games because
  // the historical pool may gain a snapshot between them.
  const trainingPairId = Math.floor(startingGames / 2) + Math.floor(index / 2);
  if (index % 2 === 0) {
    pairedOpponent = checkpoint.opponentPool[trainingPairId % checkpoint.opponentPool.length];
  }
  const opponent = pairedOpponent;
  const result = await playGame("server-training-" + gameNumber, beforeWeights, opponent.weights,
    beforePolicyWeightsBySide, opponent.policyWeightsBySide, candidateSide, gameNumber * 7919 + 104729, searchOptions);
  let learned = { weights: beforeWeights, updates: 0, meanTdError: 0 };
  const policyOutcome = result.winner === candidateSide ? 1 : result.winner ? -1 : 0;
  const learnedPolicyBySide = {};
  for (const side of ["先手", "後手"]) {
    learnedPolicyBySide[side] = trainPolicySamples((result.policySamples || []).filter(sample => sample && sample.side === side), policyOutcome, beforePolicyWeightsBySide[side]);
    checkpoint.policyWeightsBySide[side] = learnedPolicyBySide[side].weights;
  }
  const learnedPolicy = { updates: learnedPolicyBySide["先手"].updates + learnedPolicyBySide["後手"].updates,
    pairwiseUpdates: learnedPolicyBySide["先手"].pairwiseUpdates + learnedPolicyBySide["後手"].pairwiseUpdates };
  if (result.trajectory && result.trajectory.length) {
    learned = trainTrajectory(result.trajectory, result.finalTarget, beforeWeights);
  }
  const mate = trainMateSamples(result.mateSamples, learned.weights);
  checkpoint.weights = mate.weights;
  checkpoint.games++;
  // Keep a small, diverse archive of previous learned opponents. Snapshots are
  // taken only at fixed intervals, so the pool does not fill with near-identical
  // adjacent checkpoints. The initial baseline remains one of the opponents.
  let snapshotAdded = false;
  if (checkpoint.games % 10 === 0) {
    const label = "checkpoint-game-" + checkpoint.games;
    checkpoint.opponentPool = checkpoint.opponentPool.filter(item => item.label !== label);
    checkpoint.opponentPool.push({
      label, weights: { ...checkpoint.weights },
      policyWeightsBySide: {
        "先手": { ...(checkpoint.policyWeightsBySide["先手"] || {}) },
        "後手": { ...(checkpoint.policyWeightsBySide["後手"] || {}) }
      }
    });
    checkpoint.opponentPool = trimOpponentPool(checkpoint.opponentPool);
    snapshotAdded = true;
  }
  const totals = checkpoint.totals;
  totals.candidateWins = (totals.candidateWins || 0) + (result.winner === candidateSide ? 1 : 0);
  totals.championWins = (totals.championWins || 0) + (result.winner && result.winner !== candidateSide ? 1 : 0);
  totals.drawEvaluationSum = (totals.drawEvaluationSum || 0) + (result.draw ? (result.candidateFinalScore || 0) : 0);
  totals.drawEvaluationCount = (totals.drawEvaluationCount || 0) + (result.draw ? 1 : 0);
  totals.draws = (totals.draws || 0) + (result.draw ? 1 : 0);
  totals.nodes = (totals.nodes || 0) + (result.nodes || 0);
  totals.plies = (totals.plies || 0) + (result.plies || 0);
  totals.tdUpdates = (totals.tdUpdates || 0) + (learned.updates || 0);
  totals.mateUpdates = (totals.mateUpdates || 0) + (mate.updates || 0);
  totals.policyUpdates = (totals.policyUpdates || 0) + learnedPolicy.updates;
  totals.tdErrorSum = (totals.tdErrorSum || 0) + (learned.meanTdError || 0);
  totals.tdErrorGames = (totals.tdErrorGames || 0) + (learned.updates ? 1 : 0);
  const gameSummary = {
    game: checkpoint.games, trainingPairId, candidateSide, opponent: opponent.label, opponentPoolSize: checkpoint.opponentPool.length,
    snapshotAdded, winner: result.winner || null, draw: !!result.draw,
    startKey: result.startKey, setupDiagnostics: result.setupDiagnostics || {},
    legalMoveDiagnostics: result.legalMoveDiagnostics || null,
    searchDepth: result.searchDepth || 0,
    searchTelemetry: result.searchTelemetry || [],
    endReason: result.endReason || (result.winner ? "marshal-captured" : "max-plies"),
    marshalCount: ["先手","後手"].reduce((counts, side) => {
      counts[side] = result.finalState.board.flat().flat().filter(piece => piece.side === side && piece.name === "帥").length;
      return counts;
    }, {}),
    lastMoves: (result.history || []).slice(-8),
    fullHistory: result.history || [],
    // 1局分の各手直前の盤面を保存し、終了後に局面再生できるようにする。
    startState: result.startState || null,
    positionSamples: result.positionSamples || [],
    repetitionEvents: result.repetitionEvents || [],
    tdUpdateDiagnostics: learned.updateDiagnostics || {},
    weightsBefore: beforeWeights,
    weightsAfterTd: learned.weights,
    weightsAfterMate: mate.weights,
    plies: result.plies, nodes: result.nodes, captures: result.captures || 0,
    deployments: result.deployments || 0, uniquePositions: result.uniquePositions || 0,
    repeatedPositionVisits: result.repeatedPositionVisits || 0,
    threefoldPositionCount: result.threefoldPositionCount || 0,
    maxPositionVisits: result.maxPositionVisits || 1, finalTarget: result.finalTarget,
    candidateFinalScore: result.candidateFinalScore, trajectorySamples: result.trajectory.length,
    mateSamples: (result.mateSamples || []).length, tdUpdates: learned.updates, mateUpdates: mate.updates,
    policySamples: (result.policySamples || []).length, policyUpdates: learnedPolicy.updates,
    policyPairwiseUpdates: learnedPolicy.pairwiseUpdates || 0,
    finalState: result.finalState
  };
  runResults.push(gameSummary);
  if (checkpoint.games % checkpointEvery === 0 || index === gamesRequested - 1) {
    saveCheckpoint(checkpoint);
  }
  console.log(JSON.stringify({ event: "game-complete", ...gameSummary, totalGames: checkpoint.games }));
}

const sideResults = Object.fromEntries(["先手", "後手"].map(side => {
  const games = runResults;
  const wins = games.filter(game => game.winner === side).length;
  const draws = games.filter(game => game.draw).length;
  return [side, {
    games: games.length,
    wins,
    losses: games.length - wins - draws,
    draws,
    scoreRate: games.length ? Number(((wins + draws * 0.5) / games.length).toFixed(4)) : 0
  }];
}));
const candidateSideResults = Object.fromEntries(["先手", "後手"].map(side => {
  const games = runResults.filter(game => game.candidateSide === side);
  const candidateWins = games.filter(game => game.winner === side).length;
  const draws = games.filter(game => game.draw).length;
  return [side, {
    games: games.length,
    candidateWins,
    championWins: games.length - candidateWins - draws,
    draws,
    candidateScoreRate: games.length ? Number(((candidateWins + draws * 0.5) / games.length).toFixed(4)) : 0
  }];
}));

const summary = {
  success: true, mode: "multi-game-server-self-play-training",
  runStartedAt, completedAt: new Date().toISOString(),
  resumed: !!previous, gamesThisRun: runResults.length, totalGames: checkpoint.games,
  sideResults, candidateSideResults,
  trainingPairDiagnostics: (() => {
    const pairs = new Map();
    for (const game of runResults) {
      const key = String(game.trainingPairId);
      if (!pairs.has(key)) pairs.set(key, []);
      pairs.get(key).push(game);
    }
    const groups = [...pairs.values()];
    const complete = groups.filter(group => group.length === 2);
    const valid = complete.filter(group =>
      new Set(group.map(game => game.opponent)).size === 1 &&
      new Set(group.map(game => game.candidateSide)).size === 2
    );
    return {
      pairCount: groups.length,
      completePairs: complete.length,
      incompletePairs: groups.length - complete.length,
      validPairs: valid.length,
      invalidPairs: complete.length - valid.length,
      allCompletePairsBalanced: complete.length > 0 && valid.length === complete.length
    };
  })(),
  opponentSideBalance: Object.fromEntries([...new Set(runResults.map(game => game.opponent))].map(label => {
    const games = runResults.filter(game => game.opponent === label);
    const first = games.filter(game => game.candidateSide === "先手").length;
    const second = games.filter(game => game.candidateSide === "後手").length;
    return [label, { games: games.length, candidateFirst: first, candidateSecond: second, sideDifference: Math.abs(first - second) }];
  })),
  maxPlies, searchProfile, searchOptions, results: runResults, uniqueStartPositions: new Set(runResults.map(x => x.startKey)).size,
  uniqueFinalPositions: new Set(runResults.map(x => JSON.stringify(x.finalState.board))).size,
  progress: {
    capturesThisRun: runResults.reduce((sum, x) => sum + x.captures, 0),
    deploymentsThisRun: runResults.reduce((sum, x) => sum + x.deployments, 0),
    uniquePositionsThisRun: runResults.reduce((sum, x) => sum + x.uniquePositions, 0),
    repeatedPositionVisitsThisRun: runResults.reduce((sum, x) => sum + x.repeatedPositionVisits, 0),
    threefoldPositionCountThisRun: runResults.reduce((sum, x) => sum + (x.threefoldPositionCount || 0), 0),
    maxPositionVisitsThisRun: Math.max(1, ...runResults.map(x => x.maxPositionVisits || 1)),
    repetitionEventCountThisRun: runResults.reduce((sum, x) => sum + (x.repetitionEvents || []).length, 0),
    medianCycleLengthThisRun: (() => { const a=runResults.flatMap(x=>(x.repetitionEvents||[]).map(e=>e.cycleLength)).sort((x,y)=>x-y); return a.length?a[Math.floor(a.length/2)]:0; })(),
    legalMoveGeneration: (() => {
      const keys=["targetGenerationCalls","targetsGenerated","validationCalls","legalMovesAccepted","validationRejected","generationCalls","generationElapsedMs","captureGenerationCalls","captureTargetsSkipped","captureGenerationElapsedMs"];
      const totals=Object.fromEntries(keys.map(key=>[key,runResults.reduce((sum,game)=>sum+(Number(game.legalMoveDiagnostics&&game.legalMoveDiagnostics[key])||0),0)]));
      totals.meanGenerationElapsedMs=totals.generationCalls?Number((totals.generationElapsedMs/totals.generationCalls).toFixed(3)):0;
      totals.gamesMeasured=runResults.filter(game=>game.legalMoveDiagnostics).length;
      return totals;
    })(),
    searchDiagnostics: (() => {
      const all=runResults.flatMap(x=>x.searchTelemetry||[]);
      const depths={};
      for(const item of all) depths[item.completedDepth]=(depths[item.completedDepth]||0)+1;
      const average=key=>all.length?all.reduce((sum,item)=>sum+(Number(item[key])||0),0)/all.length:0;
      return {
        totalSearches:all.length,
        depthHistogram:depths,
        meanCompletedDepth:Number(average("completedDepth").toFixed(2)),
        meanNodes:Math.round(average("nodes")),
        maxNodes:Math.max(0,...all.map(item=>item.nodes||0)),
        meanElapsedMs:Math.round(average("elapsedMs")),
        maxElapsedMs:Math.max(0,...all.map(item=>item.elapsedMs||0)),
        meanQuiescenceNodes:Math.round(average("quiescenceNodes")),
        quiescenceBreakdown: (() => {
          const keys=["inCheckNodes","quietNodes","standPatEvaluations","standPatCutoffs","qplyLimitStops","repetitionStops","terminalNodes","evasionActions","captureActions","checkingActions","noTacticalActions","appliedActions","evasionLimitNodes","timingSamples","generationMs","orderingMs","evaluationMs","checkMs","applyMs"];
          const totals=Object.fromEntries(keys.map(key=>[key,all.reduce((sum,item)=>sum+(Number(item.quiescenceDiagnostics&&item.quiescenceDiagnostics[key])||0),0)]));
          const qnodes=all.reduce((sum,item)=>sum+(Number(item.quiescenceNodes)||0),0);
          const sampled=totals.timingSamples||0;
          for(const key of ["generationMs","orderingMs","evaluationMs","checkMs","applyMs"]) {
            totals["estimatedTotal"+key[0].toUpperCase()+key.slice(1)]=sampled?Math.round(totals[key]/sampled*32*qnodes/32):0;
            totals["sampleMean"+key[0].toUpperCase()+key.slice(1)]=sampled?Number((totals[key]/sampled).toFixed(3)):0;
          }
          totals.qnodes=qnodes;
          return totals;
        })(),
        meanTranspositionHits:Math.round(average("transpositionHits")),
        totalCheckCacheHits:all.reduce((sum,item)=>sum+(Number(item.checkCacheHits)||0),0),
        meanCheckCacheHits:Number(average("checkCacheHits").toFixed(2)),
        totalEvaluationCacheHits:all.reduce((sum,item)=>sum+(Number(item.evaluationCacheHits)||0),0),
        meanEvaluationCacheHits:Number(average("evaluationCacheHits").toFixed(2)),
        totalPositionEvaluationCacheHits:all.reduce((sum,item)=>sum+(Number(item.positionEvaluationCacheHits)||0),0),
        meanPositionEvaluationCacheHits:Number(average("positionEvaluationCacheHits").toFixed(2)),
        totalLegalMoveCacheHits:all.reduce((sum,item)=>sum+(Number(item.legalMoveCacheHits)||0),0),
        meanLegalMoveCacheHits:Number(average("legalMoveCacheHits").toFixed(2)),
        totalCaptureMoveCacheHits:all.reduce((sum,item)=>sum+(Number(item.captureMoveCacheHits)||0),0),
        totalCaptureMoveCacheMisses:all.reduce((sum,item)=>sum+(Number(item.captureMoveCacheMisses)||0),0),
        captureMoveCacheReuseRate:(()=>{const hits=all.reduce((sum,item)=>sum+(Number(item.captureMoveCacheHits)||0),0);const misses=all.reduce((sum,item)=>sum+(Number(item.captureMoveCacheMisses)||0),0);return hits+misses?Number((hits/(hits+misses)).toFixed(4)):0;})(),
        cacheHitSearches:all.filter(item=>(Number(item.checkCacheHits)||0)+(Number(item.evaluationCacheHits)||0)+(Number(item.positionEvaluationCacheHits)||0)>0).length,
        bySide:["先手","後手"].reduce((out,side)=>{
          const subset=all.filter(item=>item.side===side);
          out[side]={
            searches:subset.length,
            meanDepth:subset.length?Number((subset.reduce((sum,item)=>sum+(item.completedDepth||0),0)/subset.length).toFixed(2)):0,
            meanNodes:subset.length?Math.round(subset.reduce((sum,item)=>sum+(item.nodes||0),0)/subset.length):0,
            meanElapsedMs:subset.length?Math.round(subset.reduce((sum,item)=>sum+(item.elapsedMs||0),0)/subset.length):0,
            meanCheckCacheHits:subset.length?Number((subset.reduce((sum,item)=>sum+(Number(item.checkCacheHits)||0),0)/subset.length).toFixed(2)):0,
            meanEvaluationCacheHits:subset.length?Number((subset.reduce((sum,item)=>sum+(Number(item.evaluationCacheHits)||0),0)/subset.length).toFixed(2)):0,
            meanPositionEvaluationCacheHits:subset.length?Number((subset.reduce((sum,item)=>sum+(Number(item.positionEvaluationCacheHits)||0),0)/subset.length).toFixed(2)):0
          };
          return out;
        },{})
      };
    })()
  },
  weightDiagnostics: {
    min: Math.min(...Object.values(checkpoint.weights)),
    max: Math.max(...Object.values(checkpoint.weights)),
    mean: Object.values(checkpoint.weights).reduce((sum, value) => sum + value, 0) / Object.keys(checkpoint.weights).length,
    distanceFromBaselineL1: Object.values(checkpoint.weights).reduce((sum, value) => sum + Math.abs(value - 1), 0)
  },
  drawMeanCandidateFinalScore: checkpoint.totals.drawEvaluationCount
    ? checkpoint.totals.drawEvaluationSum / checkpoint.totals.drawEvaluationCount : 0,
  totals: checkpoint.totals, weights: checkpoint.weights, policyWeightsBySide: checkpoint.policyWeightsBySide,
  opponentPoolDiagnostics: {
    size: checkpoint.opponentPool.length,
    opponents: checkpoint.opponentPool.map(item => ({ label: item.label, weights: item.weights }))
  },
  policyDiagnosticsBySide: Object.fromEntries(["先手", "後手"].map(side => {
    const values = Object.values(checkpoint.policyWeightsBySide[side] || {});
    return [side, { distinctActionPatterns: values.length, nonZeroActionPatterns: values.filter(value => Math.abs(value) >= 0.5).length,
      meanAbsolutePreference: values.length ? values.reduce((sum, value) => sum + Math.abs(value), 0) / values.length : 0 }];
  })),
  policyDiagnostics: { distinctActionPatterns: ["先手", "後手"].reduce((sum, side) => sum + Object.keys(checkpoint.policyWeightsBySide[side] || {}).length, 0),
    nonZeroActionPatterns: ["先手", "後手"].reduce((sum, side) => sum + Object.values(checkpoint.policyWeightsBySide[side] || {}).filter(value => Math.abs(value) >= 0.5).length, 0) },
  meanTdError: checkpoint.totals.tdErrorGames
    ? checkpoint.totals.tdErrorSum / checkpoint.totals.tdErrorGames : 0
};
fs.writeFileSync(path.join(outputDir, "server-training-report.json"), JSON.stringify(summary, null, 2));
saveCheckpoint(checkpoint);
fs.copyFileSync(checkpointPath, path.join(outputDir, "server-training-checkpoint.json"));
console.log(JSON.stringify({ event: "training-complete", ...summary }, null, 2));
