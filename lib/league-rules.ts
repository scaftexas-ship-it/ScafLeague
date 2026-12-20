import { SCORING_RULES } from "./types.ts";
import type { DivisionEntry, Match, MatchSet, MatchStatus, ScoringRules, Standing } from "./types.ts";

export function addDays(date: string, days: number) {
  const next = new Date(`${date}T00:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + days);
  return next.toISOString().slice(0, 10);
}

export function isWithinInclusive(date: string, start: string, end: string) {
  const current = new Date(`${date}T00:00:00.000Z`).getTime();
  return current >= new Date(`${start}T00:00:00.000Z`).getTime() && current <= new Date(`${end}T00:00:00.000Z`).getTime();
}

export function canClaimForfeit(match: Match, entryId: string, today = new Date().toISOString().slice(0, 10)) {
  if (match.allowForfeit === false) return false;
  if (match.status !== "scheduled" && match.status !== "score_submitted") return false;
  if (match.entryAId !== entryId && match.entryBId !== entryId) return false;
  const forfeitStart = addDays(match.scheduleWeekStart, -(match.forfeitBeforeDays || 0));
  const forfeitEnd = addDays(match.scheduleWeekEnd, match.forfeitAfterDays || 0);
  return isWithinInclusive(today, forfeitStart, forfeitEnd);
}

export function expireUnplayedMatches(matches: Match[], today = new Date().toISOString().slice(0, 10)) {
  return matches.map((match) => {
    if (match.status !== "scheduled" && match.status !== "score_submitted") return match;
    if (new Date(`${today}T00:00:00.000Z`).getTime() <= new Date(`${match.extensionWeekEnd}T00:00:00.000Z`).getTime()) return match;
    return { ...match, status: "cancelled" as const };
  });
}

export function getSetWinner(set: MatchSet) {
  if (set.entryAScore === set.entryBScore) return undefined;
  return set.entryAScore > set.entryBScore ? "A" : "B";
}

export function getMatchWinner(match: Pick<Match, "entryAId" | "entryBId" | "sets" | "winnerEntryId" | "status">) {
  if (match.winnerEntryId) return match.winnerEntryId;
  if (match.status === "forfeit" || match.status === "cancelled") return undefined;
  const wins = match.sets.reduce(
    (acc, set) => {
      const winner = getSetWinner(set);
      if (winner === "A") acc.a += 1;
      if (winner === "B") acc.b += 1;
      return acc;
    },
    { a: 0, b: 0 }
  );
  if (wins.a === wins.b) return undefined;
  return wins.a > wins.b ? match.entryAId : match.entryBId;
}

/**
 * Standings math lives here, and nowhere else. The old app duplicated a
 * hard-coded "4 / 1 / 1" summary as static copy in the admin UI, which could
 * silently drift from this function. UI components should import
 * SCORING_RULES from lib/types instead of hard-coding numbers.
 *
 * `rules` defaults to SCORING_RULES but a club can override the actual
 * values (clubs.points_per_win etc.) -- pass those through when known so
 * this preview math (used for bracket seeding) matches what the real
 * standings view computes. The standings view itself has its own copy of
 * this logic in SQL, kept in sync manually -- see add-scoring-rules.sql.
 */
export function calculateStandings(entries: DivisionEntry[], matches: Match[], rules: ScoringRules = SCORING_RULES): Standing[] {
  const standings = new Map<string, Standing>();
  for (const entry of entries) {
    standings.set(entry.id, {
      entryId: entry.id,
      played: 0,
      wins: 0,
      losses: 0,
      forfeitsWon: 0,
      forfeitsLost: 0,
      cancelled: 0,
      points: 0,
      setsWon: 0,
      setsLost: 0,
      gamesWon: 0,
      gamesLost: 0
    });
  }

  for (const match of matches) {
    const a = standings.get(match.entryAId);
    const b = standings.get(match.entryBId);
    if (!a || !b) continue;

    if (match.status === "cancelled") {
      a.cancelled += 1;
      b.cancelled += 1;
      continue;
    }

    if (match.status === "forfeit" && match.winnerEntryId) {
      const winner = match.winnerEntryId === match.entryAId ? a : b;
      const loser = match.winnerEntryId === match.entryAId ? b : a;
      winner.wins += 1;
      winner.forfeitsWon += 1;
      winner.points += rules.pointsPerWin;
      loser.losses += 1;
      loser.forfeitsLost += 1;
      continue;
    }

    if (match.status !== "completed" && match.status !== "score_submitted") continue;

    const winnerEntryId = getMatchWinner(match);
    if (!winnerEntryId) continue;
    const winner = winnerEntryId === match.entryAId ? a : b;
    const loser = winnerEntryId === match.entryAId ? b : a;

    a.played += 1;
    b.played += 1;
    winner.wins += 1;
    loser.losses += 1;
    winner.points += rules.pointsPerWin;
    loser.points += rules.pointsPerPlayedLoss;

    let loserSetWins = 0;
    for (const set of match.sets) {
      // The raw numbers are games in tennis and rally points elsewhere, but
      // the rating built from them is a ratio, so it stays comparable.
      a.gamesWon += set.entryAScore;
      a.gamesLost += set.entryBScore;
      b.gamesWon += set.entryBScore;
      b.gamesLost += set.entryAScore;

      const setWinner = getSetWinner(set);
      if (setWinner === "A") {
        a.setsWon += 1;
        b.setsLost += 1;
        if (loser.entryId === match.entryAId) loserSetWins += 1;
      }
      if (setWinner === "B") {
        b.setsWon += 1;
        a.setsLost += 1;
        if (loser.entryId === match.entryBId) loserSetWins += 1;
      }
    }
    if (loserSetWins > 0) loser.points += rules.bonusPointPerSetWonWhenLost;
  }

  return Array.from(standings.values()).sort(
    (a, b) =>
      b.points - a.points ||
      gamesRating(b.gamesWon, b.gamesLost) - gamesRating(a.gamesWon, a.gamesLost) ||
      b.wins - a.wins ||
      b.setsWon - a.setsWon
  );
}

/**
 * A competitor's rating: the share of games they won out of the games they
 * played, counting every game of every match rather than just who took the
 * match. Two straight-set 6-4 wins is 12 games won of 20 played -- .600.
 *
 * Ratio rather than a raw count on purpose: a tennis set runs to 6 and a
 * badminton game to 21, so totals are not comparable across sports but shares
 * are. Forfeits record no game scores and so do not move it either way.
 *
 * Returns 0 for someone who has not played, which sorts them below anyone who
 * has. Use formatGamesRating for display, which shows those as "-" instead.
 */
export function gamesRating(gamesWon: number, gamesLost: number) {
  const played = gamesWon + gamesLost;
  return played === 0 ? 0 : gamesWon / played;
}

/** gamesRating as a 3-decimal string, or "-" when no games have been played. */
export function formatGamesRating(gamesWon: number, gamesLost: number) {
  return gamesWon + gamesLost === 0 ? "-" : gamesRating(gamesWon, gamesLost).toFixed(3);
}

/** Reorders entries best-to-worst by current standings, for seeding a playoff bracket off group results (top-4 to semifinals, top-N from two divisions combined into cross-group quarterfinals, etc). Entries with no standings row yet (haven't played) sort last, in their original order. */
export function rankEntriesByStandings(entries: DivisionEntry[], matches: Match[], rules: ScoringRules = SCORING_RULES): DivisionEntry[] {
  const standings = calculateStandings(entries, matches, rules);
  const rank = new Map(standings.map((standing, index) => [standing.entryId, index]));
  return [...entries].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
}

/**
 * Whether a match is still waiting to be played: not yet decided, and its
 * window has not closed.
 *
 * "My Games" listed everything a player had ever been entered in, oldest
 * first, so a current fixture sat below months of finished ones and the only
 * way to find it was to filter by tournament. This is what the default view
 * keeps.
 *
 * Judged on the extension week's end, which is the last day the match can
 * actually be played -- the same date the nightly expiry job uses to decide a
 * match has run out of time, so the list and that job never disagree.
 */
export function isStillToPlay(status: MatchStatus, extensionWeekEnd: string, todayIso: string) {
  if (status !== "scheduled") return false;
  return extensionWeekEnd >= todayIso;
}

/**
 * Whether a match carries a real extension week.
 *
 * The matches table has no column for this, and it does not need one: the
 * dates already say it. A match with no extension is written with the
 * narrowest window the schema permits -- the single day after its schedule
 * week, because matches_check2 forbids anything shorter -- so anything
 * reaching past that day is a genuine extension.
 */
export function hasExtensionWeek(scheduleWeekEnd: string, extensionWeekEnd: string) {
  return extensionWeekEnd > addDays(scheduleWeekEnd, 1);
}

/** The narrowest extension the matches table allows, used to mean "none". */
export function noExtensionWindow(scheduleWeekEnd: string) {
  const day = addDays(scheduleWeekEnd, 1);
  return { extensionWeekStart: day, extensionWeekEnd: day };
}

export function generateRoundRobinSchedule(params: {
  divisionId: string;
  entries: DivisionEntry[];
  startDate: string;
  endDate: string;
  /** Defaults to true: a league round has always had a week to catch up in. */
  extensionWeek?: boolean;
}): Match[] {
  const entries = [...params.entries].sort((a, b) => a.label.localeCompare(b.label));
  if (entries.length < 2) return [];

  const hasBye = entries.length % 2 === 1;
  const competitors: Array<DivisionEntry | null> = hasBye ? [...entries, null] : entries;
  const rounds = competitors.length - 1;
  const half = competitors.length / 2;
  const rotating = competitors.slice(1);
  const matches: Match[] = [];

  // Rounds are normally spaced a week apart, matching this app's weekly
  // league format. A short tournament (a single day or weekend event, e.g.
  // volleyball pool play) doesn't have room for that -- compress the
  // spacing so every round still lands within [startDate, endDate] instead
  // of silently dropping whichever rounds would have fallen past endDate at
  // a fixed 7-day cadence.
  const totalSpanDays = Math.round(
    (new Date(`${params.endDate}T00:00:00.000Z`).getTime() - new Date(`${params.startDate}T00:00:00.000Z`).getTime()) / (24 * 60 * 60 * 1000)
  );
  const spacingDays = rounds <= 1 ? 0 : Math.max(0, Math.min(7, Math.floor(totalSpanDays / (rounds - 1))));

  for (let round = 0; round < rounds; round += 1) {
    const current = [competitors[0], ...rotating];
    const scheduleWeekStart = addDays(params.startDate, round * spacingDays);
    const scheduleWeekEnd = addDays(scheduleWeekStart, 6);
    const { extensionWeekStart, extensionWeekEnd } =
      params.extensionWeek === false
        ? noExtensionWindow(scheduleWeekEnd)
        : { extensionWeekStart: addDays(scheduleWeekStart, 7), extensionWeekEnd: addDays(scheduleWeekStart, 13) };

    for (let index = 0; index < half; index += 1) {
      const left = current[index];
      const right = current[current.length - 1 - index];
      if (!left || !right) continue;
      const homeFirst = round % 2 === 0;
      const entryA = homeFirst ? left : right;
      const entryB = homeFirst ? right : left;
      matches.push({
        id: `${params.divisionId}-r${round + 1}-${entryA.id}-${entryB.id}`,
        divisionId: params.divisionId,
        round: round + 1,
        entryAId: entryA.id,
        entryBId: entryB.id,
        scheduleWeekStart,
        scheduleWeekEnd,
        extensionWeekStart,
        extensionWeekEnd,
        status: "scheduled",
        sets: []
      });
    }

    rotating.unshift(rotating.pop()!);
  }

  return matches;
}

function nextPowerOfTwo(value: number) {
  let power = 1;
  while (power < value) power *= 2;
  return power;
}

function getEliminatorRoundLabel(bracketSize: number) {
  if (bracketSize >= 16) return "Pre Quarterfinal";
  if (bracketSize === 8) return "Quarterfinal";
  if (bracketSize === 4) return "Semifinal";
  return "Final";
}

export function generateEliminatorSchedule(params: {
  divisionId: string;
  entries: DivisionEntry[];
  startDate: string;
  endDate: string;
  /** Defaults to false: the next round is waiting on this one. */
  extensionWeek?: boolean;
}): Match[] {
  // Seed order matters: entries[0] pairs with entries[n-1], entries[1] with
  // entries[n-2], and so on (standard bracket seeding), and whoever's first
  // gets any bye when the field isn't a power of two. Callers control this
  // order deliberately (e.g. rankEntriesByStandings for a playoff bracket,
  // or manual pick order) -- it's no longer forced alphabetical here.
  const entries = params.entries;
  if (entries.length < 2) return [];

  const scheduleWeekStart = params.startDate;
  if (new Date(`${scheduleWeekStart}T00:00:00.000Z`).getTime() > new Date(`${params.endDate}T00:00:00.000Z`).getTime()) return [];

  const bracketSize = nextPowerOfTwo(entries.length);
  const firstRoundEntrantCount = entries.length === bracketSize ? entries.length : (entries.length - bracketSize / 2) * 2;
  const entrants = entries.length === bracketSize ? entries : entries.slice(entries.length - firstRoundEntrantCount);
  const roundLabel = getEliminatorRoundLabel(bracketSize);
  const scheduleWeekEnd = addDays(scheduleWeekStart, 6);

  // A knockout round gets no extension week. Round robin can afford a second
  // week to catch up in; a bracket cannot, because the next round is waiting
  // on this result and every round that slips pushes the final back with it.
  //
  // Not literally zero: the matches table requires the extension window to
  // begin after the schedule week ends (matches_check2), so the closest the
  // schema allows is the single day straight after. That is a day of slack
  // rather than a week -- the round still expires with its own week.
  const { extensionWeekStart, extensionWeekEnd } =
    params.extensionWeek === true
      ? { extensionWeekStart: addDays(scheduleWeekEnd, 1), extensionWeekEnd: addDays(scheduleWeekEnd, 7) }
      : noExtensionWindow(scheduleWeekEnd);
  const matches: Match[] = [];

  for (let index = 0; index < entrants.length / 2; index += 1) {
    const entryA = entrants[index];
    const entryB = entrants[entrants.length - 1 - index];
    matches.push({
      id: `${params.divisionId}-elim-r1-${entryA.id}-${entryB.id}`,
      divisionId: params.divisionId,
      round: 1,
      roundLabel,
      entryAId: entryA.id,
      entryBId: entryB.id,
      scheduleWeekStart,
      scheduleWeekEnd,
      extensionWeekStart,
      extensionWeekEnd,
      status: "scheduled",
      sets: []
    });
  }

  return matches;
}
