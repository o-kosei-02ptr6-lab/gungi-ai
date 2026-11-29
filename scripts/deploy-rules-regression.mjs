import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const self = {};
const context = vm.createContext({
  self, window: self, console, Date, Math, Map, Set, Object, Array, Number,
  String, Boolean, JSON, Promise, Error, TypeError, Uint8Array
});
vm.runInContext(
  fs.readFileSync(path.join(root, "engine-20261107bb.js"), "utf8"),
  context,
  { filename: "engine-20261107bb.js" }
);

const E = self.GungiEngine;
assert.ok(E, "rules engine should load");

function stateFor(side) {
  const state = E.createGameState();
  state.phase = "move";
  state.turn = side;
  return state;
}

function putStack(state, row, col, pieces) {
  state.board[row][col] = pieces.map(([name, side, id]) =>
    E.createPiece(name, side, id)
  );
}

function handPawn(state, side) {
  const piece = state.hands[side].find(item => item.name === "兵");
  assert.ok(piece, side + " should have a pawn in hand");
  return piece;
}

// Official HUNTER×HUNTER Gungi Q&A:
// - "新" uses the topmost piece when determining the frontmost friendly row
//   (Q&A: 「新」をする場合...最上段の駒が「新」の基準, 2026-11-29 checked).
// - A covered friendly piece is not counted.
// - New-on-stack is allowed only when the topmost piece is friendly;
//   a stack topped by an enemy piece cannot receive "新".
// https://www.universal-music.co.jp/other/hunter-gungi__qa/

let checks = 0;
function check(condition, message) {
  assert.ok(condition, message);
  checks += 1;
}

// First player: an own piece covered by an enemy piece must not define the
// frontmost row. The visible own piece at row 7 leaves row 6 as the boundary.
{
  const state = stateFor("先手");
  putStack(state, 2, 0, [
    ["兵", "先手", "first-hidden-own"],
    ["兵", "後手", "first-covering-enemy"]
  ]);
  putStack(state, 7, 1, [["兵", "先手", "first-visible-own"]]);
  const pawn = handPawn(state, "先手");
  check(E.getFrontmostFriendlyRow(state, "先手") === 7,
    "first player's covered own piece must not count as frontmost");
  check(!E.canDeployPiece(state, 5, 0, "先手", pawn),
    "first player must not deploy beyond the line of a covered own piece");
  check(E.canDeployPiece(state, 6, 0, "先手", pawn),
    "first player's normal home boundary remains deployable");
}

// Second player: verify the mirrored row direction as well.
{
  const state = stateFor("後手");
  putStack(state, 6, 0, [
    ["兵", "後手", "second-hidden-own"],
    ["兵", "先手", "second-covering-enemy"]
  ]);
  putStack(state, 1, 1, [["兵", "後手", "second-visible-own"]]);
  const pawn = handPawn(state, "後手");
  check(E.getFrontmostFriendlyRow(state, "後手") === 1,
    "second player's covered own piece must not count as frontmost");
  check(!E.canDeployPiece(state, 3, 0, "後手", pawn),
    "second player must not deploy beyond the line of a covered own piece");
  check(E.canDeployPiece(state, 2, 0, "後手", pawn),
    "second player's normal home boundary remains deployable");
}

// Official Q&A permits "新" to stack onto a mixed square only when the
// visible top is friendly. The deployment must preserve lower layers.
{
  const state = stateFor("先手");
  const pawn = handPawn(state, "先手");
  putStack(state, 6, 0, [
    ["兵", "後手", "mixed-lower-enemy"],
    ["侍", "先手", "mixed-top-own"]
  ]);
  check(E.canDeployPiece(state, 6, 0, "先手", pawn),
    "new-on-stack must be allowed when the top piece is friendly");
  const result = E.deployPiece(state, 6, 0, "先手", pawn.id, true);
  check(result.ok, "deployment onto a friendly-topped mixed stack must succeed");
  check(state.board[6][0].length === 3 &&
    state.board[6][0][0].id === "mixed-lower-enemy" &&
    state.board[6][0][1].id === "mixed-top-own" &&
    state.board[6][0][2].id === pawn.id,
  "deployment must preserve the existing mixed stack and add the new piece on top");
  check(!state.hands["先手"].some(item => item.id === pawn.id),
    "deployed piece must be removed from the hand");
}

// A friendly piece hidden under an enemy top piece is not a valid "新" target.
{
  const state = stateFor("先手");
  const pawn = handPawn(state, "先手");
  putStack(state, 6, 0, [
    ["兵", "先手", "hidden-friendly"],
    ["侍", "後手", "visible-enemy"]
  ]);
  check(!E.canDeployPiece(state, 6, 0, "先手", pawn),
    "new-on-stack must be rejected when the top piece is an enemy");
}

// Existing limits remain in force.
{
  const state = stateFor("先手");
  const pawn = handPawn(state, "先手");
  putStack(state, 6, 0, [
    ["兵", "後手", "full-lower"],
    ["侍", "先手", "full-middle"],
    ["槍", "先手", "full-top"]
  ]);
  putStack(state, 6, 1, [["帥", "先手", "marshal-top"]]);
  check(!E.canDeployPiece(state, 6, 0, "先手", pawn),
    "a fourth layer must remain forbidden");
  check(!E.canDeployPiece(state, 6, 1, "先手", pawn),
    "a Marshal must not receive a piece on top");
}

console.log(JSON.stringify({
  success: true,
  checks,
  rules: [
    "frontmost deployment line uses only the topmost visible friendly piece",
    "covered friendly pieces do not extend the deployment line",
    "new-on-stack is allowed only when the topmost piece is friendly",
    "new deployment preserves lower mixed-stack layers",
    "fourth-layer and Marshal stacking remain forbidden"
  ]
}, null, 2));
