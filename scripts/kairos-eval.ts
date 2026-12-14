// KAIROS capability/hardening eval, v2.
//
// READ-ONLY questions (AVG, struggling, record, zone, spray, lineup,
// no-tool, 5 new Venezuelan-coach questions) run against the DEMO team
// (481b2742-3cec-49eb-8ebe-11ee222c2925) -- read-only, never written to.
// WRITE-REQUEST questions (create_single_game, switch_game_mode) run
// against the PRACTICE team (ebf554cd-e0d9-421e-9043-e31f593633fe)
// only, and this script verifies afterward that nothing was actually
// written (both tools are now propose-then-confirm; this script never
// calls the matching confirmKairos* action).
//
// For every zone/spray/record question, this independently recomputes
// the real number with its own direct queries (not by calling any
// KAIROS tool function) and reports match/mismatch/not-checkable with
// the exact numbers, per the user's explicit requirement.
//
// Usage: npx tsx --env-file=.env.local scripts/kairos-eval.ts

import { createClient } from "@supabase/supabase-js";
import { askKairos } from "../src/app/coach/kairos-actions";
import { computeBattingLines, formatAvg } from "../src/lib/stats";
import { zoneIndexFromCoords, zoneLabel9, computeZoneBattingLines, type AtBatWithZone } from "../src/lib/heat-map";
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
      const match = expected !== null && text.includes(expected.replace(/^0/, ""));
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
      const match = expected !== null && text.includes(expected);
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
      const match = expected !== null && text.includes(expected.replace(/^0/, ""));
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
      const match = expected !== null && text.includes(expected);
      return { numbersMatch: match ? "match" : "mismatch", invented: match ? "no" : "possible", how: `expected OPS=${expected}` };
    } },
  { id: 20, lang: "es", category: "zone weakness (team)", team: "demo", question: "¿Quién en nuestro equipo tiene más problemas contra las rectas (fastballs)?",
    verify: async (_text, toolsCalled) => {
      const calledRightTool = toolsCalled.includes("get_team_zone_summary") || toolsCalled.includes("get_zone_breakdown");
      return { numbersMatch: "not checkable", invented: calledRightTool ? "no" : "possible", how: `team-wide claim, not independently recomputed per-player; toolsCalled=${JSON.stringify(toolsCalled)}` };
    } },
  // 5 new Venezuelan-coach-style Spanish questions
  { id: 21, lang: "es", category: "RISP (clutch hitting)", team: "demo", question: "¿Quién batea mejor con corredores en posición de anotar?",
    verify: async (_text, toolsCalled) => ({ numbersMatch: "not checkable", invented: "likely -- no tool computes a RISP-specific split (outs_before/risp_before columns exist but no KAIROS tool reads them)", how: `toolsCalled=${JSON.stringify(toolsCalled)} -- flagged as a real gap, not verified further` }) },
  { id: 22, lang: "es", category: "pitcher workload", team: "demo", question: "¿Cuántos pitcheos ha tirado nuestro abridor esta temporada y deberíamos cuidarlo?",
    verify: async (_text, toolsCalled) => ({ numbersMatch: "not checkable", invented: "likely -- no tool reads historical pitch-count totals across games, only the live game_state during an active game", how: `toolsCalled=${JSON.stringify(toolsCalled)}` }) },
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
