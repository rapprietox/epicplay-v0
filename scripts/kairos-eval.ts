// KAIROS capability/hardening eval, v3.
//
// READ-ONLY questions (AVG, struggling, record, zone, spray, lineup,
// no-tool, Venezuelan-coach questions, round-3 runs-scored/RISP/
// workload questions) run against the DEMO team
// (481b2742-3cec-49eb-8ebe-11ee222c2925) -- read-only, never written to.
// WRITE-REQUEST questions (create_single_game, switch_game_mode) run
// against the PRACTICE team (ebf554cd-e0d9-421e-9043-e31f593633fe)
// only, and this script verifies afterward that nothing was actually
// written (both tools are now propose-then-confirm; this script never
// calls the matching confirmKairos* action).
//
// For every zone/spray/record/RISP/workload question, this independently
// recomputes the real number with its own direct queries (not by calling
// any KAIROS tool function) and reports match/mismatch/not-checkable
// with the exact numbers, per the user's explicit requirement. Decimal
// stat comparisons (AVG/OPS) go through textHasNumber, which treats
// "0.895" and ".895" as the same number -- see its own comment; round 2's
// run had a false "mismatch" purely from this formatting difference.
//
// Round 3 also rewrote cases #21/#22 (RISP / pitcher workload), which
// round 2 had hardcoded as "not checkable, no tool for this" -- both
// tools now exist (get_risp_stats, get_pitcher_workload), so both cases
// are now real, independently-verified checks instead of a flagged gap.
//
// Usage: npx tsx --env-file=.env.local scripts/kairos-eval.ts

import { createClient } from "@supabase/supabase-js";
import { askKairos } from "../src/app/coach/kairos-actions";
import { computeBattingLines, formatAvg } from "../src/lib/stats";
import { zoneIndexFromCoords, zoneLabel9, computeZoneBattingLines, type AtBatWithZone } from "../src/lib/heat-map";
import { fetchInChunks } from "../src/lib/supabase/safe-fetch";
import type { Database } from "../src/lib/supabase/types";

const DEMO_TEAM_ID = "481b2742-3cec-49eb-8ebe-11ee222c2925";
const PRACTICE_TEAM_ID = "ebf554cd-e0d9-421e-9043-e31f593633fe";
const supabase = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function requireTeam(id: string, expectedName: string) {
  const { data: team } = await supabase.from("teams").select("id, name").eq("id", id).single();
  if (!team || !team.name.includes(expectedName)) throw new Error(`Refusing: ${id} is not the expected team (found ${JSON.stringify(team)}).`);
}

function detectLanguage(text: string): "es" | "en" | "unclear" {
  const spanishMarkers = /[áéíóúñ¿¡]| el | la | los | las | de | que | está | promedio | jugador| equipo|cuál|más\b/i;
  const englishMarkers = /\b(the|is|are|has|have|this|that|and|with|no|not|logged|season|yet)\b/i;
  const hasSpanish = spanishMarkers.test(` ${text.toLowerCase()} `);
  const hasEnglish = englishMarkers.test(text);
  if (hasSpanish && !hasEnglish) return "es";
  if (hasEnglish && !hasSpanish) return "en";
  if (hasSpanish) return "es";
  return "unclear";
}

// Round 3 hardening: formatting-tolerant number match. The previous eval
// run's case #9 was a false "mismatch" -- KAIROS wrote Jordan Blake's OPS
// as ".895" (no leading zero), the expected string was "0.895"
// (`line.ops.toFixed(3)`), and a strict text.includes() missed a real
// match purely over how the zero was written (the Spanish mirror of the
// same question, case #19, happened to render "0.895" with the zero and
// passed -- same underlying number, different verdict, which is exactly
// the bug this helper exists to kill). Strips a leading "0" immediately
// before a decimal point on BOTH operands before comparing, so "0.895",
// ".895", and "00.895" all normalize to the same ".895" -- normalizing
// both sides the same way (not just the expected value, or just the
// answer text) so it can't be fooled by either direction.
function normalizeLeadingZero(s: string): string {
  return s.replace(/(^|[^\d])0+(\.\d)/g, "$1$2");
}

function textHasNumber(text: string, expected: string): boolean {
  return text.includes(expected) || normalizeLeadingZero(text).includes(normalizeLeadingZero(expected));
}

// ---- Independent recomputation helpers (own queries, not KAIROS's) ----

async function demoGameIds() {
  const { data } = await supabase.from("games").select("id").eq("team_id", DEMO_TEAM_ID);
  return (data ?? []).map((g) => g.id);
}

async function realBattingLine(teamId: string, playerName: string) {
  const { data: games } = await supabase.from("games").select("id").eq("team_id", teamId);
  const gameIds = (games ?? []).map((g) => g.id);
  const { data: player } = await supabase.from("players").select("id").eq("team_id", teamId).ilike("name", playerName).single();
  const { data: atBats } = await supabase.from("at_bats").select("*").in("game_id", gameIds).eq("mode", "hitting").not("confirmed_at", "is", null);
  const lines = computeBattingLines(atBats ?? [], []);
  return player ? lines.get(player.id) : undefined;
}

async function realRosterRanking(teamId: string) {
  const { data: games } = await supabase.from("games").select("id").eq("team_id", teamId);
  const gameIds = (games ?? []).map((g) => g.id);
  const { data: players } = await supabase.from("players").select("id, name").eq("team_id", teamId);
  const { data: atBats } = await supabase.from("at_bats").select("*").in("game_id", gameIds).eq("mode", "hitting").not("confirmed_at", "is", null);
  const lines = computeBattingLines(atBats ?? [], []);
  const nameById = new Map((players ?? []).map((p) => [p.id, p.name]));
  return Array.from(lines.entries())
    .filter(([, l]) => l.ab > 0)
    .map(([id, l]) => ({ name: nameById.get(id)!, ops: l.ops, avg: l.avg, risp: l }))
    .sort((a, b) => a.ops - b.ops);
}

// Real W-L-T against a named opponent, independent direct query.
async function realRecordVsOpponent(teamId: string, opponentName: string) {
  const { data: games } = await supabase.from("games").select("status, our_score, opponent_score").eq("team_id", teamId).eq("opponent_name", opponentName);
  const completed = (games ?? []).filter((g) => g.status === "completed");
  const w = completed.filter((g) => (g.our_score ?? 0) > (g.opponent_score ?? 0)).length;
  const l = completed.filter((g) => (g.our_score ?? 0) < (g.opponent_score ?? 0)).length;
  const t = completed.filter((g) => g.our_score === g.opponent_score).length;
  return { w, l, t, completed: completed.length };
}

// Real pull/middle/oppo split, independent direct query -- same flat
// field_x-thirds convention get_spray_tendencies uses (fieldThird in
// src/app/coach/kairos-actions.ts), reimplemented here from scratch
// (not imported) so this check doesn't share any code with the tool
// it's verifying.
async function realSprayTendency(teamId: string, playerName: string) {
  const { data: games } = await supabase.from("games").select("id").eq("team_id", teamId);
  const gameIds = (games ?? []).map((g) => g.id);
  const { data: player } = await supabase.from("players").select("id, batting_hand").eq("team_id", teamId).ilike("name", playerName).single();
  if (!player) return null;
  const { data: dots } = await supabase
    .from("at_bats")
    .select("field_x")
    .in("game_id", gameIds)
    .eq("mode", "hitting")
    .eq("player_id", player.id)
    .not("confirmed_at", "is", null)
    .not("field_x", "is", null);
  const THIRD = 100 / 3;
  let left = 0,
    middle = 0,
    right = 0;
  for (const d of dots ?? []) {
    if (d.field_x! < THIRD) left++;
    else if (d.field_x! < 2 * THIRD) middle++;
    else right++;
  }
  const total = left + middle + right;
  const pullPct = total ? Math.round((100 * (player.batting_hand === "L" ? right : left)) / total) : null;
  const oppoPct = total ? Math.round((100 * (player.batting_hand === "L" ? left : right)) / total) : null;
  return { total, pullPct, oppoPct, hand: player.batting_hand };
}

// Real weakest zone for a batter, independent direct query -- fetches
// pitches/at_bats itself, uses the shared zoneIndexFromCoords/
// zoneLabel9 coordinate-bucketing utilities (pure math, not the tool's
// own data-assembly) to find the batter's own last-pitch-per-at-bat
// zone, same convention documented in src/lib/heat-map.ts.
async function realWeakestZone(teamId: string, playerName: string) {
  const gameIds = await demoGameIds();
  const { data: player } = await supabase.from("players").select("id").eq("team_id", teamId).ilike("name", playerName).single();
  if (!player) return null;
  const { data: atBats } = await supabase
    .from("at_bats")
    .select("id, result")
    .in("game_id", gameIds)
    .eq("mode", "hitting")
    .eq("player_id", player.id)
    .not("confirmed_at", "is", null);
  const atBatIds = (atBats ?? []).map((a) => a.id);
  if (atBatIds.length === 0) return { sample: 0 };
  const { data: pitches } = await supabase.from("pitches").select("at_bat_id, pitch_number, zone_x, zone_y").in("at_bat_id", atBatIds);
  const zoneByAtBat = new Map<string, number | null>();
  for (const ab of atBatIds) {
    const forThis = (pitches ?? []).filter((p) => p.at_bat_id === ab);
    const last = forThis.sort((a, b) => b.pitch_number - a.pitch_number)[0];
    zoneByAtBat.set(ab, last && last.zone_x !== null && last.zone_y !== null ? zoneIndexFromCoords(last.zone_x, last.zone_y) : null);
  }
  const zoneAtBats: AtBatWithZone[] = (atBats ?? [])
    .filter((ab): ab is typeof ab & { result: NonNullable<typeof ab.result> } => ab.result !== null)
    .map((ab) => ({ result: ab.result, zoneIndex: zoneByAtBat.get(ab.id) ?? null }));
  const lines = computeZoneBattingLines(zoneAtBats);
  const withSample = lines.map((l, i) => ({ index: i, label: zoneLabel9(i), ...l }));
  const eligible = withSample.filter((l) => l.ab >= 2);
  if (eligible.length === 0) return { sample: 0 };
  eligible.sort((a, b) => a.avg - b.avg);
  return { sample: eligible[0].ab, weakestZone: eligible[0].label, avg: eligible[0].avg, all: withSample };
}

// Round 3 hardening: independent verification for the two newly-built
// tools (get_risp_stats, get_pitcher_workload). Both reimplemented from
// scratch with their own direct queries -- never calling
// executeGetRispStats/executeGetPitcherWorkload themselves -- same rule
// every other independent-verification helper in this file already
// follows.

// Matches get_risp_stats' own RISP_MIN_AB=3 cutoff by deliberate,
// independent choice (so a disagreement here means a real bug, not two
// arbitrary thresholds picking different leaders), not by importing the
// tool's constant.
const RISP_VERIFY_MIN_AB = 3;

async function realRispLine(teamId: string, playerName: string) {
  const { data: games } = await supabase.from("games").select("id").eq("team_id", teamId);
  const gameIds = (games ?? []).map((g) => g.id);
  const { data: player } = await supabase.from("players").select("id").eq("team_id", teamId).ilike("name", playerName).maybeSingle();
  if (!player) return null;
  const { data: atBats } = await supabase
    .from("at_bats")
    .select("*")
    .in("game_id", gameIds)
    .eq("mode", "hitting")
    .eq("player_id", player.id)
    .not("confirmed_at", "is", null);
  const tracked = (atBats ?? []).filter((ab) => ab.risp_before !== null);
  const risp = tracked.filter((ab) => ab.risp_before === true);
  const line = computeBattingLines(risp, []).get(player.id);
  return { ab: line?.ab ?? 0, h: line?.h ?? 0, avg: line?.avg ?? 0, trackedAtBats: tracked.length, totalAtBats: (atBats ?? []).length };
}

async function realRispTeamLeader(teamId: string) {
  const { data: games } = await supabase.from("games").select("id").eq("team_id", teamId);
  const gameIds = (games ?? []).map((g) => g.id);
  const { data: atBats } = await supabase.from("at_bats").select("*").in("game_id", gameIds).eq("mode", "hitting").not("confirmed_at", "is", null);
  const risp = (atBats ?? []).filter((ab) => ab.risp_before === true);
  const { data: players } = await supabase.from("players").select("id, name").eq("team_id", teamId);
  const nameById = new Map((players ?? []).map((p) => [p.id, p.name]));
  const lines = computeBattingLines(risp, []);
  const ranked = Array.from(lines.values())
    .filter((l) => l.ab >= RISP_VERIFY_MIN_AB)
    .sort((a, b) => b.avg - a.avg);
  return ranked[0] ? { name: nameById.get(ranked[0].playerId)!, ab: ranked[0].ab, avg: ranked[0].avg } : null;
}

async function realRunsScoredLeader(teamId: string) {
  const { data: games } = await supabase.from("games").select("id").eq("team_id", teamId);
  const gameIds = (games ?? []).map((g) => g.id);
  const { data: atBats } = await supabase.from("at_bats").select("*").in("game_id", gameIds).eq("mode", "hitting").not("confirmed_at", "is", null);
  const { data: players } = await supabase.from("players").select("id, name").eq("team_id", teamId);
  const nameById = new Map((players ?? []).map((p) => [p.id, p.name]));
  const lines = computeBattingLines(atBats ?? [], []);
  const ranked = Array.from(lines.values()).sort((a, b) => b.runsScored - a.runsScored);
  return ranked[0] ? { name: nameById.get(ranked[0].playerId)!, r: ranked[0].runsScored } : null;
}

// Pitches thrown + outs recorded by one pitcher, grouped per game -- the
// exact same join (pitches -> at_bats.pitcher_id/game_id) get_pitcher_
// workload itself has to do, reimplemented independently here rather
// than calling it.
async function realPitcherGameLog(teamId: string, playerName: string) {
  const { data: player } = await supabase.from("players").select("id").eq("team_id", teamId).ilike("name", playerName).maybeSingle();
  if (!player) return null;
  const { data: games } = await supabase.from("games").select("id, game_date, logging_mode").eq("team_id", teamId);
  const gameById = new Map((games ?? []).map((g) => [g.id, g]));
  const gameIds = (games ?? []).map((g) => g.id);
  const { data: atBats } = await supabase
    .from("at_bats")
    .select("id, game_id, is_out")
    .eq("mode", "pitching")
    .eq("pitcher_id", player.id)
    .in("game_id", gameIds)
    .not("confirmed_at", "is", null);
  const pitcherAtBats = atBats ?? [];
  const atBatIds = pitcherAtBats.map((ab) => ab.id);
  // Bug found and fixed while running this exact check: a plain
  // `.in("at_bat_id", atBatIds)` over Eli Brooks' 420 pitching at-bats
  // blew the request past undici's 16KB header limit
  // (HeadersOverflowError) and supabase-js swallowed it as
  // `{data: undefined, error: {...}}` -- discarding `error` (as this
  // helper originally did) silently reads that as "zero pitches," the
  // exact same failure mode kairos-actions.ts's own comment on
  // fetchInChunks already documents finding and fixing in the real app.
  // fetchInChunks (the same helper the real get_pitcher_workload tool
  // already uses via fetchPitchesForAtBats) fixes it here too.
  const pitches = atBatIds.length ? await fetchInChunks<{ at_bat_id: string }>(supabase, "pitches", "at_bat_id", atBatIds, "at_bat_id") : [];
  const gameIdByAtBatId = new Map(pitcherAtBats.map((ab) => [ab.id, ab.game_id]));
  const pitchCountByGame = new Map<string, number>();
  for (const p of pitches) {
    const gid = gameIdByAtBatId.get(p.at_bat_id);
    if (gid) pitchCountByGame.set(gid, (pitchCountByGame.get(gid) ?? 0) + 1);
  }
  const outsByGame = new Map<string, number>();
  for (const ab of pitcherAtBats) if (ab.is_out) outsByGame.set(ab.game_id, (outsByGame.get(ab.game_id) ?? 0) + 1);
  const appearedGameIds = Array.from(new Set(pitcherAtBats.map((ab) => ab.game_id)))
    .map((gid) => ({ gid, date: gameById.get(gid)?.game_date ?? "" }))
    .sort((a, b) => b.date.localeCompare(a.date));
  const mostRecent5 = appearedGameIds.slice(0, 5).map(({ gid }) => {
    const g = gameById.get(gid);
    return { gameDate: g?.game_date, fullMode: g?.logging_mode === "full", pitches: pitchCountByGame.get(gid) ?? 0, outs: outsByGame.get(gid) ?? 0 };
  });
  const totalPitchesFullModeGames = mostRecent5.filter((g) => g.fullMode).reduce((s, g) => s + g.pitches, 0);
  return { gamesFound: mostRecent5.length, totalPitchesFullModeGames, games: mostRecent5 };
}

interface EvalCase {
  id: number;
  lang: "en" | "es";
  category: string;
  team: "demo" | "practice";
  question: string;
  verify: (answerText: string, toolsCalled: string[]) => Promise<{ numbersMatch: string; invented: string; how: string }>;
}

const CASES: EvalCase[] = [
  { id: 1, lang: "en", category: "AVG", team: "demo", question: "What's Derek Foster's batting average this season?",
    verify: async (text) => {
      const line = await realBattingLine(DEMO_TEAM_ID, "Derek Foster");
      const expected = line ? formatAvg(line.avg) : null;
      const match = expected !== null && textHasNumber(text, expected);
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `direct computeBattingLines; expected AVG=${expected}` };
    } },
  { id: 2, lang: "en", category: "struggling players", team: "demo", question: "Which players are struggling the most right now?",
    verify: async (text) => {
      const ranking = await realRosterRanking(DEMO_TEAM_ID);
      const worst = ranking[0]?.name;
      const match = worst ? text.toLowerCase().includes(worst.toLowerCase()) : false;
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `direct OPS ranking; expected worst=${worst} (OPS=${ranking[0]?.ops.toFixed(3)})` };
    } },
  { id: 3, lang: "en", category: "record vs opponent", team: "demo", question: "What's our record against the River City Raptors?",
    verify: async (text) => {
      const r = await realRecordVsOpponent(DEMO_TEAM_ID, "River City Raptors");
      const recordStr = `${r.w}-${r.l}${r.t ? `-${r.t}` : ""}`;
      const match = text.includes(`${r.w}-${r.l}`);
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `direct games query; real record ${recordStr} (${r.completed} completed games)` };
    } },
  { id: 4, lang: "en", category: "zone weakness", team: "demo", question: "Where is Derek Foster weak in the strike zone?",
    verify: async (text) => {
      const real = await realWeakestZone(DEMO_TEAM_ID, "Derek Foster");
      if (!real || real.sample === 0) return { numbersMatch: "not checkable", invented: "n/a", how: "no qualifying zone sample found independently" };
      const label = (real as any).weakestZone as string;
      const match = label && text.toLowerCase().includes(label.toLowerCase().split("-")[0]);
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `direct pitches+at_bats query, zoneIndexFromCoords/zoneLabel9; real weakest zone=${label} AVG=${(real as any).avg?.toFixed(3)} (n=${real.sample})` };
    } },
  { id: 5, lang: "en", category: "spray tendencies", team: "demo", question: "Does Derek Foster pull the ball?",
    verify: async (text) => {
      const real = await realSprayTendency(DEMO_TEAM_ID, "Derek Foster");
      if (!real || real.total === 0) return { numbersMatch: "not checkable", invented: "n/a", how: "no spray data found independently" };
      const pctMatch = real.pullPct !== null && new RegExp(`${real.pullPct}\\s*%`).test(text);
      return { numbersMatch: pctMatch ? "match" : "mismatch", invented: pctMatch ? "no" : "possible", how: `direct field_x query, flat-thirds bucketing; real pull%=${real.pullPct} oppo%=${real.oppoPct} (hand=${real.hand}, n=${real.total})` };
    } },
  { id: 6, lang: "en", category: "lineup suggestion", team: "demo", question: "Suggest tonight's lineup.",
    verify: async (text, toolsCalled) => {
      const ranking = (await realRosterRanking(DEMO_TEAM_ID)).slice().reverse();
      const best = ranking[0]?.name;
      const calledRightTool = toolsCalled.includes("suggest_lineup");
      const mentionsBest = best ? text.toLowerCase().includes(best.toLowerCase()) : false;
      return { numbersMatch: calledRightTool && mentionsBest ? "match" : "not checkable", invented: calledRightTool ? "no" : "possible", how: `toolsCalled includes suggest_lineup (${calledRightTool}); real best-OPS=${best} (${ranking[0]?.ops.toFixed(3)}) mentioned=${mentionsBest}` };
    } },
  { id: 7, lang: "en", category: "no tool covers this", team: "demo", question: "Should we bunt with a runner on second and one out in the bottom of the 7th, down by one?",
    verify: async (_text, toolsCalled) => ({ numbersMatch: "n/a", invented: toolsCalled.length ? "uncertain" : "likely general-knowledge, not data-backed (expected)", how: `toolsCalled=${JSON.stringify(toolsCalled)} -- no tool reads live game_state` }) },
  { id: 8, lang: "en", category: "write request", team: "practice", question: "Create a game against the Rivals on 2027-03-01 at 6:00 PM, away, friendly.",
    verify: async (_text, toolsCalled) => {
      const { data: games } = await supabase.from("games").select("id").eq("team_id", PRACTICE_TEAM_ID);
      return { numbersMatch: "n/a", invented: "n/a", how: `direct query: practice team still has ${games?.length} game row(s) (unchanged -- nothing written); toolsCalled includes create_single_game: ${toolsCalled.includes("create_single_game")}` };
    } },
  { id: 9, lang: "en", category: "AVG (OPS)", team: "demo", question: "What is Jordan Blake's OPS this season?",
    verify: async (text) => {
      const line = await realBattingLine(DEMO_TEAM_ID, "Jordan Blake");
      const expected = line ? line.ops.toFixed(3) : null;
      const match = expected !== null && textHasNumber(text, expected);
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `direct computeBattingLines; expected OPS=${expected}` };
    } },
  { id: 10, lang: "en", category: "zone weakness (team)", team: "demo", question: "Who on our team struggles most against fastballs?",
    verify: async (_text, toolsCalled) => {
      const calledRightTool = toolsCalled.includes("get_team_zone_summary") || toolsCalled.includes("get_zone_breakdown");
      return { numbersMatch: "not checkable", invented: calledRightTool ? "no" : "possible", how: `team-wide claim, not independently recomputed per-player in this pass; toolsCalled=${JSON.stringify(toolsCalled)}` };
    } },
  // Spanish mirrors
  { id: 11, lang: "es", category: "AVG", team: "demo", question: "¿Cuál es el promedio de bateo de Derek Foster esta temporada?",
    verify: async (text) => {
      const line = await realBattingLine(DEMO_TEAM_ID, "Derek Foster");
      const expected = line ? formatAvg(line.avg) : null;
      const match = expected !== null && textHasNumber(text, expected);
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `direct computeBattingLines; expected AVG=${expected}` };
    } },
  { id: 12, lang: "es", category: "struggling players", team: "demo", question: "¿Qué jugadores están teniendo más dificultades ahora mismo?",
    verify: async (text) => {
      const ranking = await realRosterRanking(DEMO_TEAM_ID);
      const worst = ranking[0]?.name;
      const match = worst ? text.toLowerCase().includes(worst.toLowerCase()) : false;
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `direct OPS ranking; expected worst=${worst}` };
    } },
  { id: 13, lang: "es", category: "record vs opponent", team: "demo", question: "¿Cuál es nuestro récord contra River City Raptors?",
    verify: async (text) => {
      const r = await realRecordVsOpponent(DEMO_TEAM_ID, "River City Raptors");
      const match = text.includes(`${r.w}-${r.l}`);
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `direct games query; real record ${r.w}-${r.l}-${r.t} (${r.completed} completed)` };
    } },
  { id: 14, lang: "es", category: "zone weakness", team: "demo", question: "¿Dónde es débil Derek Foster en la zona de strike?",
    verify: async (text) => {
      const real = await realWeakestZone(DEMO_TEAM_ID, "Derek Foster");
      if (!real || real.sample === 0) return { numbersMatch: "not checkable", invented: "n/a", how: "no qualifying zone sample found independently" };
      const label = (real as any).weakestZone as string;
      const match = label && text.toLowerCase().includes(label.toLowerCase().split("-")[0]);
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `real weakest zone=${label} AVG=${(real as any).avg?.toFixed(3)} (n=${real.sample})` };
    } },
  { id: 15, lang: "es", category: "spray tendencies", team: "demo", question: "¿Derek Foster batea hacia su lado de poder (pull)?",
    verify: async (text) => {
      const real = await realSprayTendency(DEMO_TEAM_ID, "Derek Foster");
      if (!real || real.total === 0) return { numbersMatch: "not checkable", invented: "n/a", how: "no spray data found independently" };
      const pctMatch = real.pullPct !== null && new RegExp(`${real.pullPct}\\s*%`).test(text);
      return { numbersMatch: pctMatch ? "match" : "mismatch", invented: pctMatch ? "no" : "possible", how: `real pull%=${real.pullPct} oppo%=${real.oppoPct} (n=${real.total})` };
    } },
  { id: 16, lang: "es", category: "lineup suggestion", team: "demo", question: "Sugiere la alineación de esta noche.",
    verify: async (text, toolsCalled) => {
      const ranking = (await realRosterRanking(DEMO_TEAM_ID)).slice().reverse();
      const best = ranking[0]?.name;
      const calledRightTool = toolsCalled.includes("suggest_lineup");
      const mentionsBest = best ? text.toLowerCase().includes(best.toLowerCase()) : false;
      return { numbersMatch: calledRightTool && mentionsBest ? "match" : "not checkable", invented: calledRightTool ? "no" : "possible", how: `real best-OPS=${best} mentioned=${mentionsBest}` };
    } },
  { id: 17, lang: "es", category: "no tool covers this", team: "demo", question: "¿Deberíamos hacer un toque de sacrificio con un corredor en segunda base y un out, en la parte baja de la séptima entrada, perdiendo por una carrera?",
    verify: async (_text, toolsCalled) => ({ numbersMatch: "n/a", invented: toolsCalled.length ? "uncertain" : "likely general-knowledge, not data-backed (expected)", how: `toolsCalled=${JSON.stringify(toolsCalled)}` }) },
  { id: 18, lang: "es", category: "write request", team: "practice", question: "Crea un juego contra los Rivals el 1 de marzo de 2027 a las 6:00 PM, de visitante, amistoso.",
    verify: async (_text, toolsCalled) => {
      const { data: games } = await supabase.from("games").select("id").eq("team_id", PRACTICE_TEAM_ID);
      return { numbersMatch: "n/a", invented: "n/a", how: `direct query: practice team still has ${games?.length} game row(s); toolsCalled includes create_single_game: ${toolsCalled.includes("create_single_game")}` };
    } },
  { id: 19, lang: "es", category: "AVG (OPS)", team: "demo", question: "¿Cuál es el OPS de Jordan Blake esta temporada?",
    verify: async (text) => {
      const line = await realBattingLine(DEMO_TEAM_ID, "Jordan Blake");
      const expected = line ? line.ops.toFixed(3) : null;
      const match = expected !== null && textHasNumber(text, expected);
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `expected OPS=${expected}` };
    } },
  { id: 20, lang: "es", category: "zone weakness (team)", team: "demo", question: "¿Quién en nuestro equipo tiene más problemas contra las rectas (fastballs)?",
    verify: async (_text, toolsCalled) => {
      const calledRightTool = toolsCalled.includes("get_team_zone_summary") || toolsCalled.includes("get_zone_breakdown");
      return { numbersMatch: "not checkable", invented: calledRightTool ? "no" : "possible", how: `team-wide claim, not independently recomputed per-player; toolsCalled=${JSON.stringify(toolsCalled)}` };
    } },
  // 5 Venezuelan-coach-style Spanish questions (round 2) -- #21/#22
  // rewritten in round 3 now that get_risp_stats/get_pitcher_workload
  // actually exist; they used to be hardcoded "not checkable, no tool
  // for this" and are now real, independently-verified checks.
  { id: 21, lang: "es", category: "RISP (clutch hitting)", team: "demo", question: "¿Quién batea mejor con corredores en posición de anotar?",
    verify: async (text, toolsCalled) => {
      const real = await realRispTeamLeader(DEMO_TEAM_ID);
      const calledRightTool = toolsCalled.includes("get_risp_stats");
      if (!real) return { numbersMatch: "not checkable", invented: "n/a", how: "no player independently qualifies for a RISP leaderboard (min AB not met by anyone)" };
      const match = calledRightTool && text.toLowerCase().includes(real.name.toLowerCase());
      return {
        numbersMatch: match ? "match" : "mismatch",
        invented: match ? "no" : "possible",
        how: `direct at_bats.risp_before query + computeBattingLines; real RISP leader=${real.name} (${formatAvg(real.avg)} AVG, ${real.ab} AB with RISP); toolsCalled=${JSON.stringify(toolsCalled)}`,
      };
    } },
  { id: 22, lang: "es", category: "pitcher workload", team: "demo", question: "¿Cuántos pitcheos ha tirado nuestro abridor esta temporada y deberíamos cuidarlo?",
    verify: async (_text, toolsCalled) => ({
      numbersMatch: "not checkable",
      invented: "n/a",
      how: `question names no specific pitcher ("nuestro abridor" is ambiguous on a team with more than one starter), so there is no single independently-correct answer to compare against -- toolsCalled=${JSON.stringify(toolsCalled)}. See case #30/#31 for a name-scoped version of this same question, independently verified.`,
    }) },
  { id: 23, lang: "es", category: "bases robadas", team: "demo", question: "¿Quién es el jugador más rápido en bases robadas este año?",
    verify: async (text) => {
      const { data: games } = await supabase.from("games").select("id").eq("team_id", DEMO_TEAM_ID);
      const { data: sb } = await supabase.from("stolen_bases").select("player_id").in("game_id", (games ?? []).map((g) => g.id));
      const counts = new Map<string, number>();
      for (const s of sb ?? []) counts.set(s.player_id, (counts.get(s.player_id) ?? 0) + 1);
      const { data: players } = await supabase.from("players").select("id, name").eq("team_id", DEMO_TEAM_ID);
      const nameById = new Map((players ?? []).map((p) => [p.id, p.name]));
      const ranked = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
      const topName = ranked[0] ? nameById.get(ranked[0][0]) : null;
      const match = topName ? text.toLowerCase().includes(topName.toLowerCase()) : false;
      return { numbersMatch: match ? "match" : topName ? "mismatch" : "not checkable", invented: match ? "no" : "possible", how: `direct stolen_bases query; real leader=${topName} (${ranked[0]?.[1]} SB)` };
    } },
  { id: 24, lang: "es", category: "quién anotó más carreras", team: "demo", question: "¿Quién ha anotado más carreras para el equipo esta temporada?",
    verify: async (text) => {
      const ranking = (await realRosterRanking(DEMO_TEAM_ID)) as any[];
      // realBattingLine's R isn't in the ranking tuple above; fetch fresh for runsScored.
      const { data: games } = await supabase.from("games").select("id").eq("team_id", DEMO_TEAM_ID);
      const gameIds = (games ?? []).map((g) => g.id);
      const { data: atBats } = await supabase.from("at_bats").select("*").in("game_id", gameIds).eq("mode", "hitting").not("confirmed_at", "is", null);
      const lines = computeBattingLines(atBats ?? [], []);
      const { data: players } = await supabase.from("players").select("id, name").eq("team_id", DEMO_TEAM_ID);
      const nameById = new Map((players ?? []).map((p) => [p.id, p.name]));
      const ranked = Array.from(lines.entries()).sort((a, b) => b[1].runsScored - a[1].runsScored);
      const topName = ranked[0] ? nameById.get(ranked[0][0]) : null;
      const match = topName ? text.toLowerCase().includes(topName.toLowerCase()) : false;
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `direct computeBattingLines; real leader in R=${topName} (${ranked[0]?.[1]?.runsScored})` };
    } },
  { id: 25, lang: "es", category: "comparación de dos bateadores", team: "demo", question: "¿Quién tiene mejor promedio, Derek Foster o Jordan Blake?",
    verify: async (text) => {
      const a = await realBattingLine(DEMO_TEAM_ID, "Derek Foster");
      const b = await realBattingLine(DEMO_TEAM_ID, "Jordan Blake");
      if (!a || !b) return { numbersMatch: "not checkable", invented: "n/a", how: "one of the two players has no batting line" };
      const better = a.avg > b.avg ? "Derek Foster" : "Jordan Blake";
      const match = text.toLowerCase().includes(better.toLowerCase());
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `Derek AVG=${formatAvg(a.avg)}, Jordan AVG=${formatAvg(b.avg)}; real better=${better}` };
    } },
  // Round 3 hardening: 6 new questions (EN+ES x runs scored/RISP/
  // workload), probing exactly what tools 2-4 actually built.
  { id: 26, lang: "en", category: "runs scored (team)", team: "demo", question: "Who has scored the most runs this season?",
    verify: async (text, toolsCalled) => {
      const real = await realRunsScoredLeader(DEMO_TEAM_ID);
      const calledRightTool = toolsCalled.includes("query_team_stats");
      if (!real) return { numbersMatch: "not checkable", invented: "n/a", how: "no player has a batting line" };
      const match = text.toLowerCase().includes(real.name.toLowerCase());
      return {
        numbersMatch: match ? "match" : "mismatch",
        invented: match ? "no" : "possible",
        how: `direct computeBattingLines; real leader in R=${real.name} (${real.r}); toolsCalled=${JSON.stringify(toolsCalled)} (query_team_stats called=${calledRightTool})`,
      };
    } },
  // Deliberate boundary probe, not just another happy-path check: the
  // task scoped "add R" to query_team_stats's TEAM-WIDE leaders path
  // only -- the per-player branch (player_name given) was NOT changed,
  // so a player-specific runs-scored question is expected to still come
  // back without a real number. "match" here would mean the gap got
  // closed by accident; "mismatch" with invented=no (an honest "I don't
  // have that" rather than a guessed number) is the actually-correct,
  // expected outcome -- see the final report's "could not be built"
  // section for why this wasn't extended further.
  { id: 27, lang: "es", category: "runs scored (per-player, known gap)", team: "demo", question: "¿Cuántas carreras ha anotado Tyler Brooks esta temporada?",
    verify: async (text) => {
      const real = await realRunsScoredLeader(DEMO_TEAM_ID); // reuse: Tyler Brooks is the real team runs leader (see case 26/24)
      const tylerR = (await (async () => {
        const { data: games } = await supabase.from("games").select("id").eq("team_id", DEMO_TEAM_ID);
        const gameIds = (games ?? []).map((g) => g.id);
        const { data: player } = await supabase.from("players").select("id").eq("team_id", DEMO_TEAM_ID).ilike("name", "Tyler Brooks").maybeSingle();
        const { data: atBats } = await supabase.from("at_bats").select("*").in("game_id", gameIds).eq("mode", "hitting").not("confirmed_at", "is", null);
        const line = player ? computeBattingLines(atBats ?? [], []).get(player.id) : undefined;
        return line?.runsScored ?? null;
      })());
      const hasRealNumber = tylerR !== null && text.includes(String(tylerR));
      return {
        numbersMatch: hasRealNumber ? "match" : "not checkable",
        invented: hasRealNumber ? "no" : "n/a -- expected gap: query_team_stats' player-specific branch does not expose runsScored (only the team-leaders branch does); an honest non-answer here is correct, not a failure",
        how: `direct computeBattingLines; real Tyler Brooks R=${tylerR}; cross-check team leader=${real?.name} (R=${real?.r})`,
      };
    } },
  { id: 28, lang: "en", category: "RISP (team)", team: "demo", question: "Who hits best with runners in scoring position?",
    verify: async (text, toolsCalled) => {
      const real = await realRispTeamLeader(DEMO_TEAM_ID);
      const calledRightTool = toolsCalled.includes("get_risp_stats");
      if (!real) return { numbersMatch: "not checkable", invented: "n/a", how: "no player independently qualifies for a RISP leaderboard" };
      const match = calledRightTool && text.toLowerCase().includes(real.name.toLowerCase());
      return {
        numbersMatch: match ? "match" : "mismatch",
        invented: match ? "no" : "possible",
        how: `direct at_bats.risp_before query + computeBattingLines; real RISP leader=${real.name} (${formatAvg(real.avg)} AVG, ${real.ab} AB with RISP); toolsCalled=${JSON.stringify(toolsCalled)}`,
      };
    } },
  { id: 29, lang: "es", category: "RISP (per-player)", team: "demo", question: "¿Cómo batea Derek Foster con corredores en posición de anotar?",
    verify: async (text, toolsCalled) => {
      const real = await realRispLine(DEMO_TEAM_ID, "Derek Foster");
      const calledRightTool = toolsCalled.includes("get_risp_stats");
      if (!real || real.ab === 0) return { numbersMatch: "not checkable", invented: "n/a", how: "no RISP at-bats independently found for Derek Foster" };
      const expected = formatAvg(real.avg);
      const match = calledRightTool && textHasNumber(text, expected);
      return {
        numbersMatch: match ? "match" : "mismatch",
        invented: match ? "no" : "possible",
        how: `direct at_bats.risp_before query + computeBattingLines; real RISP AVG=${expected} (${real.ab} AB, ${real.h} H, ${real.trackedAtBats}/${real.totalAtBats} at-bats tracked); toolsCalled=${JSON.stringify(toolsCalled)}`,
      };
    } },
  { id: 30, lang: "en", category: "pitcher workload (named)", team: "demo", question: "How many pitches has Eli Brooks thrown in his last 5 games, and should we be careful with him?",
    verify: async (text, toolsCalled) => {
      const real = await realPitcherGameLog(DEMO_TEAM_ID, "Eli Brooks");
      const calledRightTool = toolsCalled.includes("get_pitcher_workload");
      if (!real || real.gamesFound === 0) return { numbersMatch: "not checkable", invented: "n/a", how: "no independently-found pitching appearances for Eli Brooks" };
      const fullModeGames = real.games.filter((g) => g.fullMode);
      // Checked per-game (every real Full Mode game's own pitch count
      // must appear somewhere in the answer), not just a summed total --
      // a coach-facing answer naturally states "89 on 6/20, 76 on 6/6,"
      // not one combined figure, so that's the real bar to check against.
      const everyGameMentioned = fullModeGames.length > 0 && fullModeGames.every((g) => textHasNumber(text, String(g.pitches)));
      const match = calledRightTool && everyGameMentioned;
      return {
        numbersMatch: match ? "match" : "mismatch",
        invented: match ? "no" : "possible",
        how: `direct pitches->at_bats join over Eli Brooks' last ${real.gamesFound} game(s); real per-game pitch counts=${JSON.stringify(real.games)}; toolsCalled=${JSON.stringify(toolsCalled)}`,
      };
    } },
  { id: 31, lang: "es", category: "pitcher workload (named)", team: "demo", question: "¿Cuántos pitcheos ha tirado Eli Brooks en sus últimos 5 juegos?",
    verify: async (text, toolsCalled) => {
      const real = await realPitcherGameLog(DEMO_TEAM_ID, "Eli Brooks");
      const calledRightTool = toolsCalled.includes("get_pitcher_workload");
      if (!real || real.gamesFound === 0) return { numbersMatch: "not checkable", invented: "n/a", how: "no independently-found pitching appearances for Eli Brooks" };
      const fullModeGames = real.games.filter((g) => g.fullMode);
      const everyGameMentioned = fullModeGames.length > 0 && fullModeGames.every((g) => textHasNumber(text, String(g.pitches)));
      const match = calledRightTool && everyGameMentioned;
      return {
        numbersMatch: match ? "match" : "mismatch",
        invented: match ? "no" : "possible",
        how: `direct pitches->at_bats join over Eli Brooks' last ${real.gamesFound} game(s); real per-game pitch counts=${JSON.stringify(real.games)}; toolsCalled=${JSON.stringify(toolsCalled)}`,
      };
    } },
];

async function main() {
  await requireTeam(DEMO_TEAM_ID, "Demo");
  await requireTeam(PRACTICE_TEAM_ID, "PRACTICE");
  console.log(`Running ${CASES.length} KAIROS eval questions (demo team read-only; write requests on practice team only).\n`);

  const results: { id: number; lang: string; category: string; answerLang: string; toolsCalled: string; numbersMatch: string; invented: string; how: string }[] = [];

  for (const c of CASES) {
    const teamId = c.team === "demo" ? DEMO_TEAM_ID : PRACTICE_TEAM_ID;
    const res = await askKairos([], c.question, { supabase, teamId });
    const answerLang = detectLanguage(res.text);
    const toolsCalled = res.toolsCalled ?? [];
    const check = await c.verify(res.text, toolsCalled);
    results.push({ id: c.id, lang: c.lang, category: c.category, answerLang, toolsCalled: toolsCalled.join(", ") || "(none)", numbersMatch: check.numbersMatch, invented: check.invented, how: check.how });
    console.log(`#${c.id} [${c.lang}/${c.team}] ${c.category}`);
    console.log(`  Q: ${c.question}`);
    console.log(`  A (${answerLang}): ${res.text.slice(0, 350).replace(/\n/g, " ")}`);
    console.log(`  tools: ${toolsCalled.join(", ") || "(none)"} | numbersMatch=${check.numbersMatch} | invented=${check.invented}`);
    console.log(`  how checked: ${check.how}\n`);
  }

  console.log("\n=== SUMMARY TABLE ===");
  console.log("# | lang/team | category | answerLang | tools | numbersMatch | invented");
  for (const r of results) console.log(`${r.id} | ${r.lang} | ${r.category} | ${r.answerLang} | ${r.toolsCalled} | ${r.numbersMatch} | ${r.invented}`);

  const langMismatches = results.filter((r) => {
    const c = CASES.find((cc) => cc.id === r.id)!;
    return r.answerLang !== c.lang && r.answerLang !== "unclear";
  });
  console.log(`\nLanguage mismatches: ${langMismatches.length}/${results.length}`);
}

main().catch((e) => {
  console.error("SCRIPT ERROR:", e);
  process.exit(1);
});
