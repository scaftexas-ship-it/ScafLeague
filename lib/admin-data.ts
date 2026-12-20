import type { SupabaseClient } from "@supabase/supabase-js";
import { matchSelect, matchSetSelect } from "./match-queries";
import type { DivisionFormat, MatchStatus, Sport, UserRole } from "./types";

/**
 * Thin, typed data-access layer for the admin workspace. Every function here
 * does exactly one Supabase call (or one obviously-related group of calls)
 * and throws a plain Error with the Postgres/PostgREST message on failure --
 * callers show `error.message` to the admin and stop, instead of the old
 * pattern of hand-rolling a `{data, error}` destructure at every call site.
 *
 * This file intentionally has zero React in it, so it's easy to test and easy
 * to read independent of any component.
 */

export type ClubRow = {
  id: string;
  name: string;
  logo_url: string | null;
  points_per_win: number;
  points_per_played_loss: number;
  bonus_point_per_set_won_when_lost: number;
};

export type TournamentRow = {
  id: string;
  club_id: string;
  name: string;
  sport: Sport;
  start_date: string;
  end_date: string;
  logo_url: string | null;
};

export type DivisionRow = {
  id: string;
  tournament_id: string;
  name: string;
  skill_level: string;
  format: DivisionFormat;
};

export type PlayerProfileRow = {
  id: string;
  club_id: string;
  user_id: string | null;
  display_name: string;
  email: string | null;
  mobile_number: string | null;
  rating: string | null;
  dupr_rating: string | null;
  /** Absent until add-weekly-email-preference.sql has been run; treated as opted in. */
  weekly_email_enabled?: boolean;
};

export type AppUserRow = {
  id: string;
  club_id: string;
  role: UserRole;
  full_name: string;
  email: string;
  access_disabled: boolean;
};

export type TeamRow = {
  id: string;
  club_id: string;
  name: string;
};

export type TeamMemberRow = {
  team_id: string;
  player_id: string;
};

export type DivisionEntryRow = {
  id: string;
  division_id: string;
  label: string;
  player_id: string | null;
  team_id: string | null;
};

export type MatchRow = {
  id: string;
  division_id: string;
  round: number;
  round_label: string | null;
  entry_a_id: string;
  entry_b_id: string;
  target_score: number;
  number_of_sets: number;
  restrict_score_updates: boolean;
  score_update_before_days: number;
  score_update_after_days: number;
  allow_forfeit: boolean;
  forfeit_before_days: number;
  forfeit_after_days: number;
  schedule_week_start: string;
  schedule_week_end: string;
  extension_week_start: string;
  extension_week_end: string;
  status: MatchStatus;
  winner_entry_id: string | null;
  forfeit_by_entry_id: string | null;
};

export type MatchSetRow = {
  id: string;
  match_id: string;
  set_number: number;
  entry_a_score: number;
  entry_b_score: number;
};

function fail(error: { message?: string } | null, fallback: string): never {
  throw new Error(error?.message || fallback);
}

/**
 * Supabase answers any query with at most 1000 rows and no error -- the reply
 * simply stops. A league that outgrows that gets a page which is quietly
 * missing data, which is exactly what happened: at 1067 matches, ordered
 * oldest first, the newest season fell off the end and players opened "My
 * Games" to find their current fixtures gone while old ones showed fine.
 *
 * So anything that grows with the league is read in pages until a short page
 * says there are no more.
 *
 * Every paged query must end in a UNIQUE column. Paging walks a sorted list
 * by offset, so if two rows can tie on the whole sort key their order is not
 * fixed between requests, and a row can be served twice or skipped entirely.
 * Ordering by id last makes the sort total.
 */
const PAGE_SIZE = 1000;

/**
 * How many ids to put in one "in" filter. These go in the URL, so a long list
 * is a long request line, and past roughly a thousand uuids the server
 * rejects it outright rather than truncating.
 */
const ID_BATCH = 200;

async function fetchAllPages<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message?: string } | null }>,
  whenItFails: string
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error) fail(error, whenItFails);
    const batch = data || [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) return rows;
  }
}

export async function getCurrentAppUser(supabase: SupabaseClient) {
  const { data: authData, error: authError } = await supabase.auth.getUser();
  if (authError || !authData.user) return null;

  const { data, error } = await supabase
    .from("users")
    .select("id, club_id, role, full_name, email, access_disabled")
    .eq("id", authData.user.id)
    .maybeSingle();
  if (error) fail(error, "Could not load your account.");
  return data as AppUserRow | null;
}

/**
 * Auto-activates a self-signed-up login: if the signed-in user's email
 * matches a player_profiles row an admin already added (unclaimed, or one
 * they're re-claiming after a partial failure), attaches it and creates
 * their public.users row -- no admin "Link Existing Login" step needed.
 * Entirely gated by RLS ("players claim own profile by email" and "players
 * self-provision after claiming a profile"): this can't grant access to
 * anyone the admin hasn't already pre-added by email, it's just doing from
 * the client what the database would allow anyway. Returns the resulting
 * account, or null if there's no matching profile to claim.
 */
export async function claimPlayerProfileIfEligible(supabase: SupabaseClient): Promise<AppUserRow | null> {
  const { data: authData } = await supabase.auth.getUser();
  const authUser = authData.user;
  if (!authUser?.email) return null;

  const { data: profile } = await supabase
    .from("player_profiles")
    .select("id, club_id, display_name, user_id")
    .eq("email", authUser.email)
    .or(`user_id.is.null,user_id.eq.${authUser.id}`)
    .maybeSingle();
  if (!profile) return null;

  // The users row must exist before player_profiles.user_id (a foreign key into
  // it) can be set, so create it first.
  let appUser = await getCurrentAppUser(supabase);
  if (!appUser) {
    const { data: created, error: insertError } = await supabase
      .from("users")
      .insert({
        id: authUser.id,
        club_id: profile.club_id,
        role: "player",
        full_name: profile.display_name,
        email: authUser.email,
        access_disabled: false
      })
      .select("id, club_id, role, full_name, email, access_disabled")
      .single();
    if (insertError) return null;
    appUser = created as AppUserRow;
  }

  if (!profile.user_id) {
    await supabase.from("player_profiles").update({ user_id: authUser.id }).eq("id", profile.id);
  }

  return appUser;
}

export async function getClub(supabase: SupabaseClient, clubId: string) {
  const { data, error } = await supabase
    .from("clubs")
    .select("id, name, logo_url, points_per_win, points_per_played_loss, bonus_point_per_set_won_when_lost")
    .eq("id", clubId)
    .maybeSingle();
  if (error) fail(error, "Could not load the club.");
  return data as ClubRow | null;
}

/** Updates a club's standings scoring rules -- see add-scoring-rules.sql for how the public.standings view reads these. */
export async function updateClubScoringRules(
  supabase: SupabaseClient,
  clubId: string,
  rules: { pointsPerWin: number; pointsPerPlayedLoss: number; bonusPointPerSetWonWhenLost: number }
) {
  const { error } = await supabase
    .from("clubs")
    .update({
      points_per_win: rules.pointsPerWin,
      points_per_played_loss: rules.pointsPerPlayedLoss,
      bonus_point_per_set_won_when_lost: rules.bonusPointPerSetWonWhenLost
    })
    .eq("id", clubId);
  if (error) fail(error, "Could not save the scoring rules.");
}

const LOGO_BUCKET = "club-logos";
const MAX_LOGO_BYTES = 2 * 1024 * 1024;

/** Uploads a logo image to the public club-logos bucket and points clubs.logo_url at it, cache-busted so the header picks up the change immediately. */
export async function uploadClubLogo(supabase: SupabaseClient, clubId: string, file: File) {
  if (!file.type.startsWith("image/")) throw new Error("Choose an image file (PNG, JPG, SVG, or WebP).");
  if (file.size > MAX_LOGO_BYTES) throw new Error("Logo must be under 2 MB.");

  const extension = file.name.split(".").pop() || "png";
  const path = `${clubId}/logo.${extension}`;

  const upload = await supabase.storage.from(LOGO_BUCKET).upload(path, file, { upsert: true, cacheControl: "3600" });
  if (upload.error) fail(upload.error, "Could not upload the logo.");

  const { data: publicUrlData } = supabase.storage.from(LOGO_BUCKET).getPublicUrl(path);
  const logoUrl = `${publicUrlData.publicUrl}?v=${Date.now()}`;

  const { error } = await supabase.from("clubs").update({ logo_url: logoUrl }).eq("id", clubId);
  if (error) fail(error, "Could not save the logo.");

  return logoUrl;
}

export async function listTournaments(supabase: SupabaseClient, clubId: string) {
  const { data, error } = await supabase
    .from("tournaments")
    .select("id, club_id, name, sport, start_date, end_date, logo_url")
    .eq("club_id", clubId)
    .order("created_at", { ascending: false });
  if (error) fail(error, "Could not load tournaments.");
  return (data || []) as TournamentRow[];
}

/** Single tournament by id, not scoped to a club -- used by the public leaderboard page, which only has a tournament id from the URL. */
export async function getTournament(supabase: SupabaseClient, tournamentId: string) {
  const { data, error } = await supabase
    .from("tournaments")
    .select("id, club_id, name, sport, start_date, end_date, logo_url")
    .eq("id", tournamentId)
    .maybeSingle();
  if (error) fail(error, "Could not load the tournament.");
  return data as TournamentRow | null;
}

export async function createTournament(
  supabase: SupabaseClient,
  input: { clubId: string; name: string; sport: Sport; startDate: string; endDate: string; createdBy: string }
) {
  const { data, error } = await supabase
    .from("tournaments")
    .insert({
      club_id: input.clubId,
      name: input.name,
      sport: input.sport,
      start_date: input.startDate,
      end_date: input.endDate,
      created_by: input.createdBy
    })
    .select("id, club_id, name, sport, start_date, end_date, logo_url")
    .single();
  if (error) fail(error, "Could not create the tournament.");
  return data as TournamentRow;
}

/** Deletes a tournament and everything under it (divisions, entries, matches, sets, forfeit claims cascade via the schema's FKs). */
export async function deleteTournament(supabase: SupabaseClient, tournamentId: string) {
  const { error } = await supabase.from("tournaments").delete().eq("id", tournamentId);
  if (error) fail(error, "Could not delete the tournament.");
}

/** Edits an existing tournament in place. Note this does not move matches that were already generated -- their week dates are stored per match, so rescheduling those is a separate step. */
export async function updateTournament(
  supabase: SupabaseClient,
  tournamentId: string,
  patch: { name: string; sport: Sport; startDate: string; endDate: string }
) {
  const { data, error } = await supabase
    .from("tournaments")
    .update({ name: patch.name, sport: patch.sport, start_date: patch.startDate, end_date: patch.endDate })
    .eq("id", tournamentId)
    .select("id, club_id, name, sport, start_date, end_date, logo_url")
    .single();
  if (error) fail(error, "Could not update the tournament.");
  return data as TournamentRow;
}

/**
 * Uploads a tournament-specific logo, shown on that tournament's public
 * leaderboard page -- for clubs running leagues for multiple different
 * sports clubs that each want their own branding rather than the single
 * club-wide logo. Reuses the club-logos bucket under a tournaments/{id}/
 * path -- see add-tournament-logo.sql for why no new bucket/policy is
 * needed.
 */
export async function uploadTournamentLogo(supabase: SupabaseClient, tournamentId: string, file: File) {
  if (!file.type.startsWith("image/")) throw new Error("Choose an image file (PNG, JPG, SVG, or WebP).");
  if (file.size > MAX_LOGO_BYTES) throw new Error("Logo must be under 2 MB.");

  const extension = file.name.split(".").pop() || "png";
  const path = `tournaments/${tournamentId}/logo.${extension}`;

  const upload = await supabase.storage.from(LOGO_BUCKET).upload(path, file, { upsert: true, cacheControl: "3600" });
  if (upload.error) fail(upload.error, "Could not upload the logo.");

  const { data: publicUrlData } = supabase.storage.from(LOGO_BUCKET).getPublicUrl(path);
  const logoUrl = `${publicUrlData.publicUrl}?v=${Date.now()}`;

  const { error } = await supabase.from("tournaments").update({ logo_url: logoUrl }).eq("id", tournamentId);
  if (error) fail(error, "Could not save the logo.");

  return logoUrl;
}

export async function listDivisions(supabase: SupabaseClient, tournamentId: string) {
  const { data, error } = await supabase
    .from("divisions")
    .select("id, tournament_id, name, skill_level, format")
    .eq("tournament_id", tournamentId)
    .order("created_at", { ascending: true });
  if (error) fail(error, "Could not load divisions.");
  return (data || []) as DivisionRow[];
}

/** Same as listDivisions but across every tournament given -- used by the player workspace, since a player can be entered in divisions across multiple tournaments (different sports) at once. */
export async function listDivisionsForTournaments(supabase: SupabaseClient, tournamentIds: string[]) {
  if (tournamentIds.length === 0) return [] as DivisionRow[];
  const { data, error } = await supabase
    .from("divisions")
    .select("id, tournament_id, name, skill_level, format")
    .in("tournament_id", tournamentIds)
    .order("created_at", { ascending: true });
  if (error) fail(error, "Could not load divisions.");
  return (data || []) as DivisionRow[];
}

export async function createDivision(
  supabase: SupabaseClient,
  input: { tournamentId: string; name: string; skillLevel: string; format: DivisionFormat }
) {
  const { data, error } = await supabase
    .from("divisions")
    .insert({ tournament_id: input.tournamentId, name: input.name, skill_level: input.skillLevel, format: input.format })
    .select("id, tournament_id, name, skill_level, format")
    .single();
  if (error) fail(error, "Could not create the division.");
  return data as DivisionRow;
}

/** Deletes a division and everything under it (entries, matches, sets, forfeit claims cascade via the schema's FKs). */
export async function deleteDivision(supabase: SupabaseClient, divisionId: string) {
  const { error } = await supabase.from("divisions").delete().eq("id", divisionId);
  if (error) fail(error, "Could not delete the division.");
}

export async function renameDivision(supabase: SupabaseClient, divisionId: string, name: string) {
  const { error } = await supabase.from("divisions").update({ name }).eq("id", divisionId);
  if (error) fail(error, "Could not rename the division.");
}

export async function listPlayers(supabase: SupabaseClient, clubId: string) {
  const { data, error } = await supabase
    .from("player_profiles")
    .select("id, club_id, user_id, display_name, email, mobile_number, rating, dupr_rating")
    .eq("club_id", clubId)
    .order("display_name", { ascending: true });
  if (error) fail(error, "Could not load players.");
  return (data || []) as PlayerProfileRow[];
}

export async function addPlayer(
  supabase: SupabaseClient,
  input: { clubId: string; displayName: string; email?: string; mobileNumber: string; rating: string; duprRating?: string }
) {
  const { data, error } = await supabase
    .from("player_profiles")
    .insert({
      club_id: input.clubId,
      display_name: input.displayName,
      email: input.email?.trim() || null,
      mobile_number: input.mobileNumber.trim() || null,
      rating: input.rating.trim() || null,
      dupr_rating: input.duprRating?.trim() || null
    })
    .select("id, club_id, user_id, display_name, email, mobile_number, rating, dupr_rating")
    .single();
  if (error) fail(error, "Could not add the player.");
  return data as PlayerProfileRow;
}

export async function updatePlayer(
  supabase: SupabaseClient,
  playerId: string,
  patch: { displayName: string; email?: string; mobileNumber: string; rating: string; duprRating?: string }
) {
  const { data, error } = await supabase
    .from("player_profiles")
    .update({
      display_name: patch.displayName,
      email: patch.email?.trim() || null,
      mobile_number: patch.mobileNumber.trim() || null,
      rating: patch.rating.trim() || null,
      dupr_rating: patch.duprRating?.trim() || null
    })
    .eq("id", playerId)
    .select("id, club_id, user_id, display_name, email, mobile_number, rating, dupr_rating")
    .single();
  if (error) fail(error, "Could not update the player.");
  return data as PlayerProfileRow;
}

/** True if the player currently holds a singles division entry or a doubles team seat anywhere in the club (not just the currently-loaded tournament), since deleting them would cascade-delete those entries and their matches. */
export async function isPlayerInUse(supabase: SupabaseClient, playerId: string) {
  const [entries, members] = await Promise.all([
    supabase.from("division_entries").select("id", { count: "exact", head: true }).eq("player_id", playerId),
    supabase.from("team_members").select("team_id", { count: "exact", head: true }).eq("player_id", playerId)
  ]);
  if (entries.error) fail(entries.error, "Could not check the player's division entries.");
  if (members.error) fail(members.error, "Could not check the player's team membership.");
  return (entries.count || 0) > 0 || (members.count || 0) > 0;
}

/** Deletes a player profile. Blocked by isPlayerInUse in the UI first -- division_entries.player_id and team_members.player_id both cascade-delete, which would silently wipe matches if the player is still on an active roster. */
export async function deletePlayer(supabase: SupabaseClient, playerId: string) {
  const { error } = await supabase.from("player_profiles").delete().eq("id", playerId);
  if (error) fail(error, "Could not delete the player.");
}

/**
 * Deletes a login (auth user), leaving any linked player profile in place but
 * unlinked. Goes through the delete_user_login Postgres function rather than a
 * server route: this app is a static export with no runtime to hold a
 * service_role key (POST handlers 405 in production), so the privileged work
 * lives in the database. It enforces admin-only, same-club, and
 * not-your-own-login itself -- see supabase/add-delete-user-login.sql.
 */
export async function deleteUserLogin(supabase: SupabaseClient, userId: string) {
  const { error } = await supabase.rpc("delete_user_login", { target_user_id: userId });
  if (error) fail(error, "Could not delete the login.");
}

export async function listAppUsers(supabase: SupabaseClient, clubId: string) {
  const { data, error } = await supabase
    .from("users")
    .select("id, club_id, role, full_name, email, access_disabled")
    .eq("club_id", clubId)
    .order("full_name", { ascending: true });
  if (error) fail(error, "Could not load user accounts.");
  return (data || []) as AppUserRow[];
}

export async function updateUserRole(supabase: SupabaseClient, userId: string, role: UserRole) {
  const { error } = await supabase.from("users").update({ role }).eq("id", userId);
  if (error) fail(error, "Could not update the role.");
}

export async function toggleUserAccess(supabase: SupabaseClient, userId: string, accessDisabled: boolean) {
  const { error } = await supabase.from("users").update({ access_disabled: accessDisabled }).eq("id", userId);
  if (error) fail(error, "Could not update account access.");
}

export async function linkUserToPlayer(supabase: SupabaseClient, input: { userId: string; playerProfileId: string; clubId: string }) {
  // Enforce a 1:1 user<->player-profile link by clearing any existing link first.
  const unlink = await supabase.from("player_profiles").update({ user_id: null }).eq("user_id", input.userId);
  if (unlink.error) fail(unlink.error, "Could not update the existing profile link.");

  const relink = await supabase
    .from("player_profiles")
    .update({ user_id: input.userId })
    .eq("id", input.playerProfileId)
    .eq("club_id", input.clubId);
  if (relink.error) fail(relink.error, "Could not link the profile.");
}

export async function listTeams(supabase: SupabaseClient, clubId: string) {
  const { data, error } = await supabase.from("teams").select("id, club_id, name").eq("club_id", clubId).order("name", { ascending: true });
  if (error) fail(error, "Could not load teams.");
  return (data || []) as TeamRow[];
}

/**
 * Creates a doubles team and its two members as one logical operation. If the
 * member insert fails after the team row was created, we best-effort delete
 * the orphaned team row instead of leaving it dangling (the old app left
 * these orphans on partial failure).
 */
export async function createTeam(supabase: SupabaseClient, input: { clubId: string; name: string; playerAId: string; playerBId: string }) {
  const team = await supabase.from("teams").insert({ club_id: input.clubId, name: input.name }).select("id, club_id, name").single();
  if (team.error) fail(team.error, "Could not create the team.");

  const teamRow = team.data as TeamRow;
  const members = await supabase.from("team_members").insert([
    { team_id: teamRow.id, player_id: input.playerAId },
    { team_id: teamRow.id, player_id: input.playerBId }
  ]);

  if (members.error) {
    await supabase.from("teams").delete().eq("id", teamRow.id);
    fail(members.error, "Could not add players to the team.");
  }

  return teamRow;
}

/**
 * Bulk-creates name-only teams with no roster -- for sports like volleyball
 * where teams aren't built from a pair of individually-registered players.
 * Scores for these are entered by an admin (team_members stays empty, so
 * there's no player login to satisfy is_entry_member's self-service RLS
 * check, but admins bypass that check entirely).
 */
export async function createTeams(supabase: SupabaseClient, input: { clubId: string; names: string[] }) {
  if (input.names.length === 0) return [] as TeamRow[];
  const rows = input.names.map((name) => ({ club_id: input.clubId, name }));
  const { data, error } = await supabase.from("teams").insert(rows).select("id, club_id, name");
  if (error) fail(error, "Could not create the teams.");
  return (data || []) as TeamRow[];
}

export async function listTeamMembers(supabase: SupabaseClient, teamIds: string[]) {
  if (teamIds.length === 0) return [] as TeamMemberRow[];
  const { data, error } = await supabase.from("team_members").select("team_id, player_id").in("team_id", teamIds);
  if (error) fail(error, "Could not load team rosters.");
  return (data || []) as TeamMemberRow[];
}

/** Swaps one player out of a doubles team for another (e.g. an injury replacement mid-tournament). The team id -- and every division entry / match that references it -- stays the same. */
/**
 * Swap one member of a team.
 *
 * A doubles team's name and entry labels are generated from the pair
 * ("Asha / Ben"), so a swap that only touched team_members left the roster
 * naming someone who no longer plays -- the team card, every division entry,
 * and every fixture kept the old pair forever. Passing `names` rewrites the
 * outgoing name wherever it appears.
 *
 * A name that never mentions the outgoing player is treated as deliberate
 * (volleyball clubs name their teams outright) and left alone.
 */
export async function replaceTeamMember(
  supabase: SupabaseClient,
  teamId: string,
  oldPlayerId: string,
  newPlayerId: string,
  names?: { oldName: string; newName: string }
) {
  const insert = await supabase.from("team_members").insert({ team_id: teamId, player_id: newPlayerId });
  if (insert.error) fail(insert.error, "Could not add the replacement player to the team.");

  const remove = await supabase.from("team_members").delete().eq("team_id", teamId).eq("player_id", oldPlayerId);
  if (remove.error) fail(remove.error, "Could not remove the outgoing player from the team.");

  if (!names?.oldName.trim() || !names.newName.trim()) return;

  // Case-insensitive: labels are hand-typed as often as generated, so the same
  // player shows up as "amit gupta" in one and "Amit Gupta" in the next.
  const pattern = new RegExp(names.oldName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");

  const team = await supabase.from("teams").select("name").eq("id", teamId).maybeSingle();
  const nextTeamName = team.data?.name?.replace(pattern, names.newName);
  if (nextTeamName && nextTeamName !== team.data?.name) {
    const renamed = await supabase.from("teams").update({ name: nextTeamName }).eq("id", teamId);
    if (renamed.error) fail(renamed.error, "The player was swapped, but the team name could not be updated.");
  }

  const entries = await supabase.from("division_entries").select("id, label").eq("team_id", teamId);
  if (entries.error) fail(entries.error, "The player was swapped, but the entry labels could not be updated.");
  for (const entry of entries.data || []) {
    const nextLabel = entry.label.replace(pattern, names.newName);
    if (nextLabel === entry.label) continue;
    const relabelled = await supabase.from("division_entries").update({ label: nextLabel }).eq("id", entry.id);
    if (relabelled.error) fail(relabelled.error, "The player was swapped, but the entry labels could not be updated.");
  }
}

/**
 * Swaps one partner on a doubles entry for ONE division only. replaceTeamMember
 * rewrites the team itself, which every division the team is entered in shares --
 * and a knockout bracket reuses the very team that played the group stage, so
 * changing a partner there would also rewrite the group-stage results.
 *
 * Instead the entry gets a copy of the team with the one player changed. The
 * entry keeps its id, so its matches, scores and bracket slot stay exactly as
 * they were.
 */
export async function replaceTeamMemberInEntry(
  supabase: SupabaseClient,
  entryId: string,
  oldPlayerId: string,
  newPlayerId: string,
  names: { oldName: string; newName: string }
) {
  const entry = await supabase.from("division_entries").select("id, label, team_id").eq("id", entryId).single();
  if (entry.error || !entry.data?.team_id) fail(entry.error, "This entry has no team to change.");
  const teamId = entry.data.team_id as string;

  const [team, members] = await Promise.all([
    supabase.from("teams").select("club_id, name").eq("id", teamId).single(),
    supabase.from("team_members").select("player_id").eq("team_id", teamId)
  ]);
  if (team.error || !team.data) fail(team.error, "Could not load the team.");
  if (members.error) fail(members.error, "Could not load the team's players.");

  // Case-insensitive, as in replaceTeamMember: names are typed by hand as often as generated.
  const pattern = new RegExp(names.oldName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  const teamName = team.data.name.replace(pattern, names.newName);
  // A hand-named team ("The Rockets") has no player name to swap; keep the two
  // teams distinguishable rather than creating a second one with the same name.
  const nextTeamName = names.oldName.trim() && teamName !== team.data.name ? teamName : `${team.data.name} (with ${names.newName})`;
  const nextLabel = entry.data.label.replace(pattern, names.newName);

  const created = await supabase.from("teams").insert({ club_id: team.data.club_id, name: nextTeamName }).select("id").single();
  if (created.error || !created.data) fail(created.error, "Could not create the replacement team.");
  const newTeamId = created.data.id as string;

  const keep = (members.data || []).map((member) => member.player_id as string).filter((playerId) => playerId !== oldPlayerId);
  try {
    const added = await supabase.from("team_members").insert([...keep, newPlayerId].map((playerId) => ({ team_id: newTeamId, player_id: playerId })));
    if (added.error) fail(added.error, "Could not add the players to the replacement team.");
    const moved = await supabase
      .from("division_entries")
      .update({ team_id: newTeamId, label: nextLabel === entry.data.label ? nextTeamName : nextLabel })
      .eq("id", entryId);
    if (moved.error) fail(moved.error, "Could not move this entry to the replacement team.");
  } catch (error) {
    // Nothing points at the new team yet, so removing it leaves things as they were.
    await supabase.from("teams").delete().eq("id", newTeamId);
    throw error;
  }
}

export async function listDivisionEntries(supabase: SupabaseClient, divisionIds: string[]) {
  if (divisionIds.length === 0) return [] as DivisionEntryRow[];
  const rows = await fetchAllPages(
    (from, to) =>
      supabase
        .from("division_entries")
        .select("id, division_id, label, player_id, team_id")
        .in("division_id", divisionIds)
        .order("label", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to),
    "Could not load division entries."
  );
  return rows as DivisionEntryRow[];
}

export async function insertDivisionEntries(
  supabase: SupabaseClient,
  rows: Array<{ division_id: string; label: string; player_id?: string; team_id?: string; created_at?: string }>
) {
  if (rows.length === 0) return [] as DivisionEntryRow[];
  const { data, error } = await supabase.from("division_entries").insert(rows).select("id, division_id, label, player_id, team_id");
  if (error) fail(error, "Could not save division entries.");
  return (data || []) as DivisionEntryRow[];
}

/** Swaps the player behind a singles division entry (e.g. an injury replacement mid-tournament). Existing and future matches for this entry carry over unchanged since they reference the entry id, not the player id. */
/** Every division entry a team holds, across every division and tournament -- replaceTeamMember swaps the member on the team itself, so a doubles substitution reaches all of these, not just the one being looked at. */
export async function listEntriesForTeam(supabase: SupabaseClient, teamId: string) {
  const { data, error } = await supabase.from("division_entries").select("id, division_id, label, player_id, team_id").eq("team_id", teamId);
  if (error) fail(error, "Could not check where this team is entered.");
  return (data || []) as DivisionEntryRow[];
}

export async function replaceDivisionEntryPlayer(supabase: SupabaseClient, entryId: string, newPlayerId: string, newLabel: string) {
  const { error } = await supabase.from("division_entries").update({ player_id: newPlayerId, label: newLabel }).eq("id", entryId);
  if (error) fail(error, "Could not replace the player.");
}

export async function listMatches(supabase: SupabaseClient, divisionIds: string[]) {
  if (divisionIds.length === 0) return [] as MatchRow[];
  const rows = await fetchAllPages(
    (from, to) =>
      supabase
        .from("matches")
        .select(matchSelect)
        .in("division_id", divisionIds)
        .order("schedule_week_start", { ascending: true })
        .order("round", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to),
    "Could not load matches."
  );
  return rows as unknown as MatchRow[];
}

/**
 * Auto-cancels matches that were never played once their extension week has
 * ended, using each match's own admin-configured schedule dates. This app
 * has no server-side cron, so this runs opportunistically whenever matches
 * are loaded (admin workspace, player schedule) instead. A bulk update with
 * RLS is safe to call from either context: rows the caller isn't allowed to
 * touch are silently excluded rather than erroring, so a player triggers it
 * only for their own matches while an admin covers everything loaded.
 */
export async function reconcileExpiredMatches(supabase: SupabaseClient, matches: MatchRow[], today: string) {
  const expiredIds = matches
    .filter((match) => (match.status === "scheduled" || match.status === "score_submitted") && match.extension_week_end < today)
    .map((match) => match.id);
  if (expiredIds.length === 0) return matches;

  const { data, error } = await supabase.from("matches").update({ status: "cancelled" }).in("id", expiredIds).select(matchSelect);
  if (error || !data) return matches;

  const updatedById = new Map((data as unknown as MatchRow[]).map((match) => [match.id, match]));
  return matches.map((match) => updatedById.get(match.id) || match);
}

export async function listMatchSets(supabase: SupabaseClient, matchIds: string[]) {
  if (matchIds.length === 0) return [] as MatchSetRow[];
  // Asked for in batches of ids, because an "in" filter travels in the URL:
  // a thousand match ids is a ~39 KB request line and the server answers Bad
  // Request. Paging the matches query made that reachable -- it used to be
  // capped at 1000 ids by the very truncation this change removes.
  const rows: MatchSetRow[] = [];
  for (let start = 0; start < matchIds.length; start += ID_BATCH) {
    const batch = matchIds.slice(start, start + ID_BATCH);
    const page = await fetchAllPages(
      (from, to) =>
        supabase
          .from("match_sets")
          .select(matchSetSelect)
          .in("match_id", batch)
          .order("set_number", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to),
      "Could not load match scores."
    );
    rows.push(...(page as unknown as MatchSetRow[]));
  }
  return rows;
}

export type NewMatchRow = {
  division_id: string;
  round: number;
  round_label?: string;
  entry_a_id: string;
  entry_b_id: string;
  target_score: number;
  number_of_sets: number;
  restrict_score_updates: boolean;
  score_update_before_days: number;
  score_update_after_days: number;
  allow_forfeit: boolean;
  forfeit_before_days: number;
  forfeit_after_days: number;
  schedule_week_start: string;
  schedule_week_end: string;
  extension_week_start: string;
  extension_week_end: string;
  status: "scheduled";
  /** Set only for knockout draws, where the order rows are created in is the order they sit in the bracket (see drawOrderTimestamps in lib/knockout.ts). */
  created_at?: string;
};

export async function insertMatches(supabase: SupabaseClient, rows: NewMatchRow[]) {
  const { data, error } = await supabase.from("matches").insert(rows).select(matchSelect);
  if (error) fail(error, "Could not save the generated schedule.");
  return (data || []) as unknown as MatchRow[];
}

export async function deleteMatches(supabase: SupabaseClient, matchIds: string[]) {
  if (matchIds.length === 0) return;
  const { error } = await supabase.from("matches").delete().in("id", matchIds);
  if (error) fail(error, "Schedule was saved, but the previous matches could not be removed.");
}

/** Bulk-corrects target score / number of sets across every match already generated for a division, e.g. fixing a typo made while setting up the schedule -- without touching entries, dates, status, or any already-recorded scores. */
export async function updateDivisionMatchSettings(
  supabase: SupabaseClient,
  divisionId: string,
  patch: Partial<{ target_score: number; number_of_sets: number }>
) {
  const { error } = await supabase.from("matches").update(patch).eq("division_id", divisionId);
  if (error) fail(error, "Could not update the match settings.");
}

export async function replaceMatchSets(supabase: SupabaseClient, matchId: string, sets: Array<{ setNumber: number; entryAScore: number; entryBScore: number }>) {
  const cleared = await supabase.from("match_sets").delete().eq("match_id", matchId);
  if (cleared.error) fail(cleared.error, "Could not clear the previous score.");

  if (sets.length === 0) return;
  const inserted = await supabase.from("match_sets").insert(
    sets.map((set) => ({ match_id: matchId, set_number: set.setNumber, entry_a_score: set.entryAScore, entry_b_score: set.entryBScore }))
  );
  if (inserted.error) fail(inserted.error, "Could not save the score.");
}

export async function updateMatch(
  supabase: SupabaseClient,
  matchId: string,
  patch: Partial<{
    round_label: string | null;
    target_score: number;
    schedule_week_start: string;
    schedule_week_end: string;
    extension_week_start: string;
    extension_week_end: string;
    status: MatchStatus;
    winner_entry_id: string | null;
    forfeit_by_entry_id: string | null;
  }>
) {
  const { data, error } = await supabase.from("matches").update(patch).eq("id", matchId).select(matchSelect).single();
  if (error) fail(error, "Could not save the match.");
  return data as unknown as MatchRow;
}

/** Swaps which side of a match is home (entry_a is home by convention). Goes through the swap_match_home_away function so the match row and its positionally-stored set scores move together in one transaction -- see supabase/add-swap-home-away.sql. */
export async function swapMatchHomeAway(supabase: SupabaseClient, matchId: string) {
  const { error } = await supabase.rpc("swap_match_home_away", { target_match_id: matchId });
  if (error) fail(error, "Could not swap home and away.");
}

export async function insertForfeitClaim(
  supabase: SupabaseClient,
  input: { matchId: string; claimedByEntryId: string; opponentEntryId: string; createdBy: string }
) {
  const { error } = await supabase.from("forfeit_claims").insert({
    match_id: input.matchId,
    claimed_by_entry_id: input.claimedByEntryId,
    opponent_entry_id: input.opponentEntryId,
    created_by: input.createdBy
  });
  if (error) fail(error, "Could not record the forfeit.");
}

export type StandingRow = {
  division_id: string;
  entry_id: string;
  played: number;
  wins: number;
  losses: number;
  forfeits_won: number;
  forfeits_lost: number;
  cancelled: number;
  games_won: number;
  games_lost: number;
  points: number;
};

/**
 * Selects * rather than naming columns so the app works either side of
 * add-games-rating.sql: naming games_won/games_lost would make every
 * leaderboard fail outright until that migration is run. Missing columns just
 * default to zero, which shows the rating as "-" instead of breaking the page.
 */
/**
 * Turns the weekly points email on or off for one player.
 *
 * Allowed by the existing "players update own profile" policy, which is keyed
 * on user_id = auth.uid() -- so a player can only ever change their own, and
 * there is nothing extra to enforce here.
 */
export async function setWeeklyEmailEnabled(supabase: SupabaseClient, playerId: string, enabled: boolean) {
  const { error } = await supabase.from("player_profiles").update({ weekly_email_enabled: enabled }).eq("id", playerId);
  if (error) fail(error, "Could not save your email preference.");
}

export async function listStandings(supabase: SupabaseClient, divisionIds: string[]) {
  if (divisionIds.length === 0) return [] as StandingRow[];
  const rows = await fetchAllPages<Record<string, unknown>>(
    (from, to) =>
      supabase
        .from("standings")
        .select("*")
        .in("division_id", divisionIds)
        .order("division_id", { ascending: true })
        .order("entry_id", { ascending: true })
        .range(from, to),
    "Could not load standings."
  );
  return rows.map((row) => ({ ...row, games_won: row.games_won ?? 0, games_lost: row.games_lost ?? 0 })) as unknown as StandingRow[];
}
