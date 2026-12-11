import assert from "node:assert/strict";
import test from "node:test";
import { isValidCompletedSet, validateMatchSets } from "../lib/match-scoring.ts";
import { SPORTS, sportLabel } from "../lib/types.ts";
import type { Sport } from "../lib/types.ts";

const FAST4: Sport = "fast4_tennis";
const set = (a: number, b: number) => isValidCompletedSet(a, b, 4, FAST4);

test("Fast4 is a sport you can run a tournament in", () => {
  assert.ok(SPORTS.includes(FAST4));
  assert.equal(sportLabel(FAST4), "Fast4 Tennis");
});

test("the only finished Fast4 set scores are 4-0, 4-1, 4-2 and 4-3", () => {
  // Straight from the PRD: "Possible set scores: 4-0, 4-1, 4-2, 4-3. The
  // engine rejects any other final set score on manual entry."
  for (const loser of [0, 1, 2, 3]) {
    assert.ok(set(4, loser), `4-${loser} should be valid`);
    assert.ok(set(loser, 4), `${loser}-4 should be valid from the other side`);
  }
});

test("4-3 is the 3-3 tiebreak, and 4-4 is not a thing", () => {
  assert.ok(set(4, 3), "the tiebreak set");
  assert.ok(!set(4, 4), "a Fast4 set cannot be drawn");
  assert.ok(!set(5, 4), "there is no advantage set -- the tiebreak settles 3-3");
  assert.ok(!set(5, 3), "nobody reaches 5 games");
});

test("ordinary tennis scores are rejected as Fast4", () => {
  // The reason Fast4 is its own sport: these are perfectly good tennis sets
  // and impossible Fast4 ones.
  assert.ok(!set(6, 4), "6-4");
  assert.ok(!set(7, 5), "7-5");
  assert.ok(!set(7, 6), "7-6 tiebreak");
  assert.ok(!set(6, 0), "6-0");
});

test("an unfinished or nonsense set is rejected", () => {
  assert.ok(!set(3, 2), "nobody reached 4");
  assert.ok(!set(0, 0), "no games played");
  assert.ok(!set(3, 3), "that is the tiebreak score, not a finished set");
  assert.ok(!isValidCompletedSet(Number.NaN, 2, 4, FAST4));
});

test("the target score drives it, so a club could run first-to-5 Fast4", () => {
  // Nothing hardcodes 4: the rule is "winner reaches the target exactly".
  const five = (a: number, b: number) => isValidCompletedSet(a, b, 5, FAST4);
  assert.ok(five(5, 4), "5-4 is the tiebreak at that target");
  assert.ok(five(5, 0));
  assert.ok(!five(4, 2), "4 no longer wins a set");
  assert.ok(!five(6, 4));
});

const match = { entryAId: "a", entryBId: "b", numberOfSets: 3, targetScore: 4, sport: FAST4 };

test("a best-of-three Fast4 match resolves to a winner", () => {
  const result = validateMatchSets(
    [
      { setNumber: 1, entryAScore: 4, entryBScore: 2 },
      { setNumber: 2, entryAScore: 3, entryBScore: 4 },
      { setNumber: 3, entryAScore: 4, entryBScore: 3 }
    ],
    match
  );
  assert.ok(result.ok, result.ok ? "" : result.error);
  assert.equal(result.ok && result.winnerEntryId, "a");
});

test("a straight-sets Fast4 win needs no third set", () => {
  const result = validateMatchSets(
    [
      { setNumber: 1, entryAScore: 1, entryBScore: 4 },
      { setNumber: 2, entryAScore: 0, entryBScore: 4 }
    ],
    match
  );
  assert.ok(result.ok, result.ok ? "" : result.error);
  assert.equal(result.ok && result.winnerEntryId, "b");
});

test("a rejected Fast4 score says what would have been allowed", () => {
  const result = validateMatchSets([{ setNumber: 1, entryAScore: 6, entryBScore: 4 }], match);
  assert.ok(!result.ok);
  if (!result.ok) {
    assert.match(result.error, /Fast4 set is first to 4 games/);
    assert.match(result.error, /4-0, 4-1, 4-2, 4-3/, "the message lists the legal scores");
    assert.match(result.error, /tiebreak/);
  }
});

test("a dead rubber after the match is decided is still refused", () => {
  const result = validateMatchSets(
    [
      { setNumber: 1, entryAScore: 4, entryBScore: 1 },
      { setNumber: 2, entryAScore: 4, entryBScore: 0 },
      { setNumber: 3, entryAScore: 4, entryBScore: 2 }
    ],
    match
  );
  assert.ok(!result.ok, "2-0 up in a best of 3 means there is no third set");
});
