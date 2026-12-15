import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import type { Database, FieldCalibrationPoints } from "@/lib/supabase/types";
import { PlayerBreakdownClient } from "./player-breakdown-client";
import { buildZoneInsightInput, getPlayerZoneInsights, buildPitcherZoneInsightInput, getPitcherZoneInsights } from "./insights";
import { fetchInChunks } from "@/lib/supabase/safe-fetch";

export default async function PlayerBreakdownPage({ params }: { params: { id: string } }) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, team_id")
    .eq("id", user.id)
    .single();
  if (!profile?.team_id || profile.role !== "coach") redirect("/pending");

  const { data: player } = await supabase
    .from("players")
    .select("*")
    .eq("id", params.id)
    .eq("team_id", profile.team_id)
    .single();
  if (!player) notFound();

  // field-2d.png spray chart batch: same 2d field_calibration row the
  // operator's field diagram and fielder auto-suggest already read --
  // null (never calibrated) is a real, expected state the spray chart
  // gates on with its own banner rather than guessing a home-plate
  // position.
  // Spray-chart 3D alignment fix: field_type='3d' is fetched alongside
  // the existing '2d' row now -- the 3D trajectory view needs BOTH (a
  // homography between the two) to remap a dot from the space it was
  // recorded in (field-2d.png) into field-3d.png's own space. Still null
  // (a real, expected state) for any team that calibrated tab 1 but
  // never visited tab 2 of the calibration tool.
  const [{ data: fieldCalibrationRow }, { data: fieldCalibration3dRow }] = await Promise.all([
    supabase.from("field_calibration").select("calibration_points").eq("team_id", profile.team_id).eq("field_type", "2d").maybeSingle(),
    supabase.from("field_calibration").select("calibration_points").eq("team_id", profile.team_id).eq("field_type", "3d").maybeSingle(),
  ]);
  const fieldCalibration = (fieldCalibrationRow?.calibration_points as FieldCalibrationPoints | undefined) ?? null;
  const fieldCalibration3d = (fieldCalibration3dRow?.calibration_points as FieldCalibrationPoints | undefined) ?? null;

  const { data: games } = await supabase.from("games").select("*").eq("team_id", profile.team_id);
  const gameIds = (games ?? []).map((g) => g.id);

  // Time-of-day/day-of-week filters batch: this used to compute every
  // derived stat/heat-map/spray-chart shape right here, server-side, and
  // hand the finished results down. Moved to PlayerBreakdownClient
  // instead -- a client-side time-of-day/day-of-week filter needs to
  // re-run that derivation on demand as the coach changes it, which a
  // server component can't do without a full page reload. This page now
  // just fetches the raw rows and hands them over unfiltered.
  const [{ data: battingAtBats }, { data: pitchingAtBats }, { data: stolenBases }, { data: caughtStealingEvents }] = gameIds.length
    ? await Promise.all([
        supabase
          .from("at_bats")
          .select("*")
          .eq("player_id", player.id)
          .in("game_id", gameIds)
          .not("confirmed_at", "is", null),
        // Bug fix (pre-existing): the pitching stat grid previously reused
        // the same player_id-scoped query, which never has pitcher_id set
        // (exclusive to hitting-mode rows) -- pitching-mode at-bats are
        // keyed by pitcher_id instead.
        supabase.from("at_bats").select("*").eq("pitcher_id", player.id).in("game_id", gameIds).not("confirmed_at", "is", null),
        supabase.from("stolen_bases").select("*").eq("player_id", player.id).in("game_id", gameIds),
        // EPS batch: SB_success_rate needs caught-stealing counts, only in game_events.
        supabase.from("game_events").select("event_type, player_id, game_id").eq("player_id", player.id).in("game_id", gameIds).eq("event_type", "caught_stealing"),
      ])
    : [{ data: [] as never[] }, { data: [] as never[] }, { data: [] as never[] }, { data: [] as never[] }];

  const allAtBatIds = [...(battingAtBats ?? []), ...(pitchingAtBats ?? [])].map((ab) => ab.id);
  // Whiff-rate/pitch-location maps batch: "swing" added to the select --
  // needed to tell a swinging strike/foul_tip (a real whiff) apart from
  // a called strike, which the pre-existing columns alone can't do.
  //
  // Data-reliability batch: this player's own at-bats (hitting + pitching
  // combined, across every game) can run into the hundreds over a season
  // or two -- audited as one of the real `.in("at_bat_id", ids)` sites
  // that was neither chunked nor checked for an error. fetchInChunks
  // fixes both; pitchesLoadError (not an empty array) is what tells
  // PlayerBreakdownClient this was a failure, not a real "no pitches yet".
  type PitchRow = Pick<Database["public"]["Tables"]["pitches"]["Row"], "at_bat_id" | "pitch_number" | "pitch_type" | "zone_x" | "zone_y" | "outcome" | "swing">;
  let pitches: PitchRow[] = [];
  let pitchesLoadError = false;
  try {
    pitches = await fetchInChunks<PitchRow>(
      supabase,
      "pitches",
      "at_bat_id",
      allAtBatIds,
      "at_bat_id, pitch_number, pitch_type, zone_x, zone_y, outcome, swing"
    );
  } catch (err) {
    console.error(`[coach/players/${params.id}] pitches fetch failed`, err);
    pitchesLoadError = true;
  }

  // Whiff-rate/pitch-location maps batch: the "Key Insights" block is
  // generated server-side, from the FULL (unfiltered) dataset -- it does
  // not react to the client-side time-of-day/day-of-week filters
  // PlayerBreakdownClient applies to the three live maps, since making it
  // reactive would mean either a server round-trip on every filter change
  // (defeating the point of caching it) or duplicating the Anthropic call
  // client-side (impossible -- the API key is server-only). Cached via
  // getPlayerZoneInsights (see insights.ts) so it only regenerates when
  // the underlying pitch data actually changes, not on every render.
  const battingAtBatIds = new Set((battingAtBats ?? []).map((ab) => ab.id));
  const batterPitches = (pitches ?? []).filter((p) => battingAtBatIds.has(p.at_bat_id));
  const insights = await getPlayerZoneInsights(buildZoneInsightInput(player.name, battingAtBats ?? [], batterPitches));

  // Pitcher-maps batch: same treatment, mirrored for this player's own
  // pitches thrown while pitching.
  const pitchingAtBatIds = new Set((pitchingAtBats ?? []).map((ab) => ab.id));
  const pitcherPitchesForInsights = (pitches ?? []).filter((p) => pitchingAtBatIds.has(p.at_bat_id));
  const pitcherInsights = await getPitcherZoneInsights(
    buildPitcherZoneInsightInput(player.name, pitchingAtBats ?? [], pitcherPitchesForInsights)
  );

  return (
    <main className="min-h-screen bg-background px-6 py-8">
      <Link href="/coach" className="text-sm text-accent-primary hover:underline">
        &larr; Back to dashboard
      </Link>

      <header className="mt-4 border-b border-border pb-4">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-accent-primary">
          #{player.jersey_number ?? "—"} &middot; {player.position ?? "—"}
        </p>
        <h1 className="font-heading mt-1 text-3xl font-bold text-white">{player.name}</h1>
      </header>

      <div className="mx-auto mt-6 flex max-w-3xl flex-col gap-6">
        <PlayerBreakdownClient
          player={player}
          games={games ?? []}
          battingAtBats={battingAtBats ?? []}
          pitchingAtBats={pitchingAtBats ?? []}
          stolenBases={stolenBases ?? []}
          pitches={pitches}
          pitchesLoadError={pitchesLoadError}
          fieldCalibration={fieldCalibration}
          fieldCalibration3d={fieldCalibration3d}
          insights={insights}
          pitcherInsights={pitcherInsights}
          caughtStealingEvents={caughtStealingEvents ?? []}
        />
      </div>
    </main>
  );
}
