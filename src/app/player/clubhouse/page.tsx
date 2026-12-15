import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { computeBattingLines, computePitchingLines } from "@/lib/stats";
import { computeZoneBattingLines, zoneIndexFromCoords, resultCategory } from "@/lib/heat-map";
import { finalCountForAtBat, computePressureSplits } from "@/lib/count-stats";
import { daysUntil } from "@/lib/dates";
import type { AtBatResult, Database, FieldCalibrationPoints, GameType, PitchType } from "@/lib/supabase/types";
import { fetchInChunks, fetchAllRows } from "@/lib/supabase/safe-fetch";
import { getPlayerZoneInsights, buildZoneInsightInput } from "@/app/coach/players/[id]/insights";
import { getPregameMessage } from "./insights";
import { getOrCreateInitialAssessment } from "./kairos-actions";
import { computeSituationalStats } from "@/lib/situational-stats";
import { recentGamesAvg, currentHitStreak, streakStatus } from "@/lib/streaks";
import { computeHeadToHead } from "@/lib/head-to-head";
import { computeMilestones } from "@/lib/milestones";
import { computeEpsForPlayer } from "@/lib/eps";
import { isFreePreviewActive } from "@/lib/free-preview";
import { ClubhouseHeader } from "./header";
import { ClubhouseNavBar } from "./clubhouse-nav-bar";
import { PregameCard } from "./pregame-card";
import { GameHistory } from "./game-history";
import { SeasonStatsCard } from "./season-stats-card";
import { TeamSection } from "./team-section";
import { ProSection } from "./pro-section";
import { UnlockingBanner } from "./pro/unlocking-banner";
import { isViewSwitchEligible } from "@/lib/view-switch";
import { disableViewAsPlayer } from "@/lib/view-switch-actions";
import type { GameHistoryRow } from "./types";

export default async function ClubhousePage({ searchParams }: { searchParams: { unlocked?: string } }) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: profile } = await supabase.from("profiles").select("role, team_id, player_id").eq("id", user.id).single();
  if (!profile?.team_id || !profile?.player_id) redirect("/player");

  // "View as player" batch: reaching this page at all with a real
  // profiles.role of "coach" is only possible via the toggle (a real
  // player's role is already "player", and middleware would otherwise
  // never let a coach-role user reach /player/*) -- so this check alone
  // is enough to know it's the one eligible coach currently viewing as
  // a player, no second cookie read needed here.
  const viewingAsPlayer = isViewSwitchEligible(user.id, profile.role ?? null);

  const [{ data: player }, { data: team }] = await Promise.all([
    supabase.from("players").select("*").eq("id", profile.player_id).single(),
    supabase.from("teams").select("name").eq("id", profile.team_id).single(),
  ]);
  if (!player) redirect("/player");

  const { data: games } = await supabase.from("games").select("*").eq("team_id", profile.team_id);
  const allGames = games ?? [];
  // Part 5: best-season-AVG milestone needs games grouped by season.
  const { data: seasons } = await supabase.from("seasons").select("id, name").eq("team_id", profile.team_id);
  const gameById = new Map(allGames.map((g) => [g.id, g]));
  const gameIds = allGames.map((g) => g.id);

  const { data: battingAtBats } = gameIds.length
    ? await supabase.from("at_bats").select("*").eq("player_id", player.id).in("game_id", gameIds).not("confirmed_at", "is", null)
    : { data: [] };
  const confirmedAtBats = battingAtBats ?? [];
  const atBatIds = confirmedAtBats.map((ab) => ab.id);

  const { data: stolenBases } = gameIds.length
    ? await supabase.from("stolen_bases").select("*").eq("player_id", player.id).in("game_id", gameIds)
    : { data: [] };

  // Player team-view batch: this player's own pitching line (if they've
  // pitched at all) for the season-stats card, plus the team-wide roster
  // and team-wide at_bats/stolen_bases/caught-stealing for the new
  // read-only Team section (Team Leaders board, same computations the
  // coach dashboard uses). The team-wide fetches rely on the new
  // "...: player selects team" RLS policies (see the migration this
  // batch adds) -- until that migration is applied, RLS still narrows
  // these to just this player's own rows, same as before.
  const { data: pitchingAtBats } = gameIds.length
    ? await supabase.from("at_bats").select("*").eq("pitcher_id", player.id).in("game_id", gameIds).not("confirmed_at", "is", null)
    : { data: [] };
  const pitchingLine = computePitchingLines(pitchingAtBats ?? [], allGames).get(player.id);

  const { data: teamPlayers } = await supabase.from("players").select("*").eq("team_id", profile.team_id);
  // Data-reliability batch: same unpaginated-`select("*")` shape as the
  // coach dashboard's own team-wide at_bats fetch, which was confirmed
  // silently truncating at PostgREST's 1000-row default once this team's
  // confirmed at_bats passed that count -- this is the exact same query
  // (team-wide, not just this player's own), so it had the exact same bug
  // for the Team section a player sees on their own Clubhouse page.
  const teamAtBats = gameIds.length
    ? await fetchAllRows<Database["public"]["Tables"]["at_bats"]["Row"]>(supabase, "at_bats", "*", (q) =>
        q.in("game_id", gameIds).not("confirmed_at", "is", null)
      )
    : [];
  const { data: teamStolenBases } = gameIds.length ? await supabase.from("stolen_bases").select("*").in("game_id", gameIds) : { data: [] };
  // Hitting-table batch: widened from "caught_stealing only" to every
  // event row, carrying scorer_player_id/runs_scored too -- TeamSection's
  // Runs card/column and the new Team Hitting table's R column both need
  // runs that score outside any at-bat (wild pitch/passed ball/balk/a
  // bare "Scored" tap). computeBattingLines/caughtStealingFor each filter
  // the rows they care about out of this same set, so one broader query
  // serves both instead of two narrower ones -- same change as the coach
  // dashboard's own game_events query.
  const { data: teamCaughtStealing } = gameIds.length
    ? await supabase.from("game_events").select("event_type, player_id, game_id, scorer_player_id, runs_scored").in("game_id", gameIds)
    : { data: [] };

  // EPS batch: SB_success_rate needs caught-stealing counts, only in
  // game_events -- Clubhouse Pro only (gated below), so skip the query
  // entirely for a free-tier player.
  const { data: caughtStealingEvents } = player.clubhouse_unlocked && gameIds.length
    ? await supabase.from("game_events").select("event_type, player_id, game_id").eq("player_id", player.id).in("game_id", gameIds).eq("event_type", "caught_stealing")
    : { data: [] };

  type PitchRow = Pick<Database["public"]["Tables"]["pitches"]["Row"], "at_bat_id" | "pitch_number" | "pitch_type" | "zone_x" | "zone_y" | "outcome" | "swing">;
  let batterPitches: PitchRow[] = [];
  let pitchesLoadError = false;
  try {
    batterPitches = await fetchInChunks<PitchRow>(
      supabase,
      "pitches",
      "at_bat_id",
      atBatIds,
      "at_bat_id, pitch_number, pitch_type, zone_x, zone_y, outcome, swing"
    );
  } catch (err) {
    console.error(`[player/clubhouse] pitches fetch failed for player ${player.id}`, err);
    pitchesLoadError = true;
  }

  // Spray-chart 3D alignment fix: see the same-named comment in
  // coach/players/[id]/page.tsx -- fetched here too since this page has
  // its own independent field_calibration query for the player's own
  // Clubhouse spray chart.
  const [{ data: fieldCalibrationRow }, { data: fieldCalibration3dRow }] = await Promise.all([
    supabase.from("field_calibration").select("calibration_points").eq("team_id", profile.team_id).eq("field_type", "2d").maybeSingle(),
    supabase.from("field_calibration").select("calibration_points").eq("team_id", profile.team_id).eq("field_type", "3d").maybeSingle(),
  ]);
  const fieldCalibration = (fieldCalibrationRow?.calibration_points as FieldCalibrationPoints | undefined) ?? null;
  const fieldCalibration3d = (fieldCalibration3dRow?.calibration_points as FieldCalibrationPoints | undefined) ?? null;

  const seasonLine = computeBattingLines(confirmedAtBats, stolenBases ?? []).get(player.id);
  // Feature 3 (EPS): Clubhouse Pro only, per the request's own scoping.
  const eps = player.clubhouse_unlocked ? computeEpsForPlayer(player.id, confirmedAtBats, caughtStealingEvents ?? []) : null;
  // Free preview batch: only meaningful for a still-locked player -- a
  // Pro player's view never changes because of it.
  const freePreviewActive = !player.clubhouse_unlocked && isFreePreviewActive();

  // Zone data for the mini Map 1 panel + ZoneAnalyticsRow, mirroring the
  // same "last pitch of the at-bat is the zone" derivation the coach's
  // player-breakdown-client.tsx does client-side (see its own comment) --
  // done here server-side since this page isn't a client component
  // re-deriving on every filter change.
  const lastPitchZoneByAtBat = new Map<string, number | null>();
  const lastPitchTypeByAtBat = new Map<string, PitchType | null>();
  const finalCountByAtBat = new Map<string, ReturnType<typeof finalCountForAtBat>>();
  for (const ab of confirmedAtBats) {
    const forThis = batterPitches.filter((p) => p.at_bat_id === ab.id);
    const sorted = [...forThis].sort((a, b) => b.pitch_number - a.pitch_number);
    const last = sorted[0];
    lastPitchZoneByAtBat.set(ab.id, last && last.zone_x !== null && last.zone_y !== null ? zoneIndexFromCoords(last.zone_x, last.zone_y) : null);
    lastPitchTypeByAtBat.set(ab.id, last?.pitch_type ?? null);
    finalCountByAtBat.set(ab.id, finalCountForAtBat(forThis));
  }

  const decidedAtBats = confirmedAtBats.filter((ab): ab is typeof ab & { result: AtBatResult } => ab.result !== null);

  const battingZoneAtBats = decidedAtBats.map((ab) => ({
    result: ab.result,
    zoneIndex: lastPitchZoneByAtBat.get(ab.id) ?? null,
    gameType: (gameById.get(ab.game_id)?.game_type ?? "friendly") as GameType,
  }));
  const battingAvgZoneLines = computeZoneBattingLines(battingZoneAtBats);

  const hitterCountAtBats = decidedAtBats.map((ab) => ({ result: ab.result, finalCount: finalCountByAtBat.get(ab.id) ?? null, sacrificeType: ab.sacrifice_type }));
  const hitterPitchTypeAtBats = decidedAtBats.map((ab) => ({ result: ab.result, pitchType: lastPitchTypeByAtBat.get(ab.id) ?? null, sacrificeType: ab.sacrifice_type }));
  const pressureSplits = computePressureSplits(hitterCountAtBats);

  const sprayDots = decidedAtBats
    .filter((ab): ab is typeof ab & { field_x: number; field_y: number } => ab.field_x !== null && ab.field_y !== null)
    .map((ab) => {
      const g = gameById.get(ab.game_id);
      return {
        x: ab.field_x,
        y: ab.field_y,
        category: resultCategory(ab.result),
        result: ab.result,
        inning: ab.inning,
        gameDate: g?.game_date ?? "",
        opponentName: g?.opponent_name ?? "Unknown",
        hitType: ab.hit_type,
        sacrificeType: ab.sacrifice_type,
        gameType: (g?.game_type ?? "friendly") as GameType,
        gameId: ab.game_id,
      };
    });

  const insights = await getPlayerZoneInsights(buildZoneInsightInput(player.name, confirmedAtBats, batterPitches));

  // Clubhouse Pro enhancement, Part 3: only generated once Pro is
  // actually unlocked -- an unlocked player is the only one who'll ever
  // see it, so there's no reason to spend an Anthropic call (or wait on
  // one) for a locked player.
  //
  // Data-reliability batch: getOrCreateInitialAssessment() now fetches its
  // own pitches via the same throwing fetchInChunks as everything else in
  // this file -- wrapped here (not left to crash the whole page) since
  // this runs unguarded during SSR, unlike RegenerateAssessmentButton's
  // own call to the same underlying fetch, which already has its own
  // try/catch and a visible retry affordance.
  let kairosAssessment = "";
  if (player.clubhouse_unlocked) {
    try {
      kairosAssessment = await getOrCreateInitialAssessment();
    } catch (err) {
      console.error(`[player/clubhouse] initial assessment fetch failed for player ${player.id}`, err);
      kairosAssessment = "Couldn't load this player's AI assessment right now. Try reloading the page.";
    }
  }

  // Games this player actually appeared in, most recent first -- "game
  // history" is personal ("their line"), so a game they didn't bat in
  // isn't part of it.
  const playerGameIds = Array.from(new Set(confirmedAtBats.map((ab) => ab.game_id)));
  const playerGames = playerGameIds
    .map((id) => gameById.get(id))
    .filter((g): g is NonNullable<typeof g> => Boolean(g) && g!.status === "completed")
    .sort((a, b) => b!.game_date.localeCompare(a!.game_date)) as NonNullable<ReturnType<typeof gameById.get>>[];

  const playerId = player.id;
  function personalLineFor(gameId: string) {
    const abs = confirmedAtBats.filter((ab) => ab.game_id === gameId);
    const sbs = (stolenBases ?? []).filter((sb) => sb.game_id === gameId);
    return computeBattingLines(abs, sbs).get(playerId);
  }

  const gameHistoryRows: GameHistoryRow[] = playerGames.slice(0, 10).map((g) => ({
    game: g,
    line: personalLineFor(g.id),
    result: g.our_score > g.opponent_score ? "W" : g.our_score < g.opponent_score ? "L" : "T",
  }));

  // Part 4: situational stats, hot/cold streak, head-to-head, trend chart.
  const situationalRows = computeSituationalStats(player.id, confirmedAtBats, gameById);

  const chronologicalGames = [...playerGames].reverse();
  const last5Line = recentGamesAvg(player.id, confirmedAtBats, chronologicalGames, 5);
  const last10Line = recentGamesAvg(player.id, confirmedAtBats, chronologicalGames, 10);
  const streak = currentHitStreak(player.id, confirmedAtBats, chronologicalGames);
  const streakBadge = streakStatus(last5Line?.avg ?? 0);

  const headToHeadEntries = computeHeadToHead(player.id, allGames, confirmedAtBats);

  const milestones = computeMilestones(player.id, confirmedAtBats, allGames, seasons ?? []);

  let cumulativeAtBats: typeof confirmedAtBats = [];
  const trendPoints = chronologicalGames.map((g, i) => {
    cumulativeAtBats = [...cumulativeAtBats, ...confirmedAtBats.filter((ab) => ab.game_id === g.id)];
    const rollingLine = computeBattingLines(cumulativeAtBats, []).get(player.id);
    const gameLine = personalLineFor(g.id);
    return {
      gameId: g.id,
      gameIndex: i + 1,
      opponentName: g.opponent_name,
      rollingAvg: rollingLine?.avg ?? 0,
      gameLine: gameLine ? `${gameLine.h}-${gameLine.ab}${gameLine.hr > 0 ? `, ${gameLine.hr} HR` : ""}` : "0-0",
    };
  });

  const today = new Date().toISOString().slice(0, 10);
  const todaysGame = allGames.find((g) => g.game_date === today && daysUntil(g.game_date) === 0 && g.status !== "cancelled") ?? null;

  let pregameMessage: string | null = null;
  if (todaysGame) {
    const { data: lineupRow } = await supabase
      .from("lineup")
      .select("batting_order, position")
      .eq("game_id", todaysGame.id)
      .eq("player_id", player.id)
      .maybeSingle();

    const recentGames = playerGames.slice(0, 3).map((g) => {
      const line = personalLineFor(g.id);
      return { opponent: g.opponent_name, line: line ? `${line.h}-${line.ab}` : "0-0" };
    });
    const recentAtBats = confirmedAtBats.filter((ab) => playerGames.slice(0, 3).some((g) => g.id === ab.game_id));
    const recentLine = computeBattingLines(recentAtBats, []).get(player.id);

    pregameMessage = await getPregameMessage({
      playerName: player.name,
      position: lineupRow?.position ?? player.position ?? "the field",
      opponentName: todaysGame.opponent_name,
      lineupSpot: lineupRow?.batting_order ?? null,
      recentGames,
      recentAvg: recentLine?.avg ?? null,
    });
  }

  return (
    <main className="min-h-screen bg-background">
      {viewingAsPlayer && (
        <div className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-full border border-accent-gold/40 bg-surface px-4 py-2 shadow-lg">
          <span className="text-xs text-foreground/70">Viewing as player</span>
          <form action={disableViewAsPlayer}>
            <button type="submit" className="text-xs font-semibold text-accent-gold underline-offset-2 hover:underline">
              Switch to coach view
            </button>
          </form>
        </div>
      )}
      <ClubhouseNavBar />
      <div className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-8 sm:px-6">
        <ClubhouseHeader player={player} teamName={team?.name ?? "Team"} line={seasonLine} eps={eps} />

        <SeasonStatsCard battingLine={seasonLine} pitchingLine={pitchingLine} />

        <PregameCard todaysGame={todaysGame} message={pregameMessage} lastGame={gameHistoryRows[0] ?? null} />

        <GameHistory rows={gameHistoryRows} />

        <TeamSection
          games={allGames}
          players={teamPlayers ?? []}
          atBats={teamAtBats ?? []}
          stolenBases={teamStolenBases ?? []}
          gameEvents={teamCaughtStealing ?? []}
          viewerPlayerId={player.id}
        />

        {searchParams.unlocked === "1" && !player.clubhouse_unlocked && <UnlockingBanner />}

        <ProSection
          unlocked={player.clubhouse_unlocked}
          freePreviewActive={freePreviewActive}
          playerId={player.id}
          battingAvgZoneLines={battingAvgZoneLines}
          battingZoneAtBats={battingZoneAtBats}
          pitches={batterPitches}
          pitchesLoadError={pitchesLoadError}
          insights={insights}
          sprayDots={sprayDots}
          playerGames={playerGames.map((g) => ({ id: g.id, gameDate: g.game_date, opponentName: g.opponent_name }))}
          fieldCalibration={fieldCalibration}
          fieldCalibration3d={fieldCalibration3d}
          playerName={player.name}
          hitterCountAtBats={hitterCountAtBats}
          hitterPitchTypeAtBats={hitterPitchTypeAtBats}
          pressureSplits={pressureSplits}
          kairosAssessment={kairosAssessment}
          situationalRows={situationalRows}
          last5Line={last5Line}
          last10Line={last10Line}
          currentStreak={streak}
          streakBadge={streakBadge}
          headToHeadEntries={headToHeadEntries}
          trendPoints={trendPoints}
          milestones={milestones}
        />
      </div>
    </main>
  );
}
