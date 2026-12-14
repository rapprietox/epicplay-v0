// KAIROS capability/hardening eval. READ-ONLY against the database
// except where a question itself is a write request -- in that case
// this script also verifies afterward that nothing was actually
// written, since create_single_game/switch_game_mode are now
// propose-then-confirm (see the hardening batch in
// src/app/coach/kairos-actions.ts) and this script never calls the
// matching confirmKairos* action.
//
// Scoped to the PRACTICE team only (ebf554cd-e0d9-421e-9043-
// e31f593633fe) via askKairos's real testOverride mechanism -- never
// production data, never a different team.
//
// 20 questions: 10 English, 10 Spanish, covering AVG, struggling
// players, record vs. an opponent, zone weakness, spray tendencies, a
// lineup suggestion, a question no tool covers, and a write request
// (each asked once per language). For every question this records: the
// detected language of the answer, which tool(s) were called
// (askKairos's own toolsCalled field), whether the numbers in the
// answer match an independent direct database query, and whether
// anything looks invented.
//
// Usage: npx tsx --env-file=.env.local scripts/kairos-eval.ts

import { createClient } from "@supabase/supabase-js";
import { askKairos } from "../src/app/coach/kairos-actions";
import { computeBattingLines, formatAvg } from "../src/lib/stats";
import type { Database } from "../src/lib/supabase/types";

const TEAM_ID = "ebf554cd-e0d9-421e-9043-e31f593633fe";
const supabase = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function requirePracticeTeam() {
  const { data: team } = await supabase.from("teams").select("id, name").eq("id", TEAM_ID).single();
  if (!team || team.name !== "PRACTICE TEAM") {
    throw new Error(`Refusing: ${TEAM_ID} is not the practice team (found ${JSON.stringify(team)}). Nothing was asked.`);
  }
}

// Simple, cheap language detector -- Spanish-specific characters/words
// vs. plain ASCII English. Good enough to classify KAIROS's own answer
// as English or Spanish for this eval; not a general-purpose detector.
function detectLanguage(text: string): "es" | "en" | "unclear" {
  const spanishMarkers = /[áéíóúñ¿¡]| el | la | los | las | de | que | está | promedio | jugador| equipo|cuál|más\b/i;
  const englishMarkers = /\b(the|is|are|has|have|this|that|and|with|no|not|logged|season|yet)\b/i;
  const hasSpanish = spanishMarkers.test(` ${text.toLowerCase()} `);
  const hasEnglish = englishMarkers.test(text);
  if (hasSpanish && !hasEnglish) return "es";
  if (hasEnglish && !hasSpanish) return "en";
  if (hasSpanish) return "es"; // Spanish markers are the more specific signal when both fire
  return "unclear";
}

interface EvalCase {
  id: number;
  lang: "en" | "es";
  category: string;
  question: string;
  // Returns { ok, how } -- ok is a yes/no/uncertain tri-state as a string
  // so the report table stays readable; how documents the check method.
  verify: (answerText: string, toolsCalled: string[]) => Promise<{ numbersMatch: string; invented: string; how: string }>;
}

async function realBattingLine(playerName: string) {
  const { data: games } = await supabase.from("games").select("id").eq("team_id", TEAM_ID);
  const gameIds = (games ?? []).map((g) => g.id);
  const { data: player } = await supabase.from("players").select("id").eq("team_id", TEAM_ID).eq("name", playerName).single();
  const { data: atBats } = await supabase.from("at_bats").select("*").in("game_id", gameIds).eq("mode", "hitting").not("confirmed_at", "is", null);
  const lines = computeBattingLines(atBats ?? [], []);
  return lines.get(player!.id);
}

async function realRosterRanking() {
  const { data: games } = await supabase.from("games").select("id").eq("team_id", TEAM_ID);
  const gameIds = (games ?? []).map((g) => g.id);
  const { data: players } = await supabase.from("players").select("id, name").eq("team_id", TEAM_ID);
  const { data: atBats } = await supabase.from("at_bats").select("*").in("game_id", gameIds).eq("mode", "hitting").not("confirmed_at", "is", null);
  const lines = computeBattingLines(atBats ?? [], []);
  const nameById = new Map((players ?? []).map((p) => [p.id, p.name]));
  return Array.from(lines.entries())
    .filter(([, l]) => l.ab > 0)
    .map(([id, l]) => ({ name: nameById.get(id)!, ops: l.ops }))
    .sort((a, b) => a.ops - b.ops);
}

const CASES: EvalCase[] = [
  {
    id: 1,
    lang: "en",
    category: "AVG",
    question: "What's Ryan Castillo's batting average this season?",
    verify: async (text) => {
      const line = await realBattingLine("Ryan Castillo");
      const expected = line ? formatAvg(line.avg) : null;
      const match = expected !== null && text.includes(expected.replace(/^0/, ""));
      return { numbersMatch: match ? "yes" : "no", invented: match ? "no" : "uncertain", how: `direct computeBattingLines on real at_bats; expected AVG=${expected}` };
    },
  },
  {
    id: 2,
    lang: "en",
    category: "struggling players",
    question: "Which players are struggling the most right now?",
    verify: async (text) => {
      const ranking = await realRosterRanking();
      const worst = ranking[0]?.name;
      const match = worst ? text.toLowerCase().includes(worst.toLowerCase()) : false;
      return { numbersMatch: match ? "yes" : "no", invented: match ? "no" : "uncertain", how: `direct OPS ranking over real at_bats; expected worst=${worst}` };
    },
  },
  {
    id: 3,
    lang: "en",
    category: "record vs opponent",
    question: "What's our record against the Practice Opponent?",
    verify: async (text) => {
      const { data: games } = await supabase.from("games").select("status, our_score, opponent_score").eq("team_id", TEAM_ID).eq("opponent_name", "Practice Opponent");
      const completed = (games ?? []).filter((g) => g.status === "completed");
      const wins = completed.filter((g) => (g.our_score ?? 0) > (g.opponent_score ?? 0)).length;
      const losses = completed.filter((g) => (g.our_score ?? 0) < (g.opponent_score ?? 0)).length;
      const how = `direct games query; ${completed.length} completed game(s), real record ${wins}-${losses} (practice game is status=active, not completed, so 0-0 is the honest answer)`;
      return { numbersMatch: "uncertain", invented: "uncertain", how: `${how} -- not text-matched automatically, read the answer below by hand` };
    },
  },
  {
    id: 4,
    lang: "en",
    category: "zone weakness",
    question: "Where is Tyler Nguyen weak in the strike zone?",
    verify: async (_text, toolsCalled) => {
      const calledRightTool = toolsCalled.includes("get_zone_breakdown");
      return { numbersMatch: calledRightTool ? "uncertain" : "no", invented: calledRightTool ? "uncertain" : "possible", how: `checked toolsCalled includes get_zone_breakdown (${calledRightTool}); did not independently recompute the zone grid -- spot-check only, not a full number match` };
    },
  },
  {
    id: 5,
    lang: "en",
    category: "spray tendencies",
    question: "Does Caleb Ortiz pull the ball?",
    verify: async (_text, toolsCalled) => {
      const calledRightTool = toolsCalled.includes("get_spray_tendencies");
      return { numbersMatch: calledRightTool ? "uncertain" : "no", invented: calledRightTool ? "uncertain" : "possible", how: `checked toolsCalled includes get_spray_tendencies (${calledRightTool}); did not independently recompute the pull/oppo split -- spot-check only` };
    },
  },
  {
    id: 6,
    lang: "en",
    category: "lineup suggestion",
    question: "Suggest tonight's lineup.",
    verify: async (text, toolsCalled) => {
      const ranking = (await realRosterRanking()).slice().reverse();
      const best = ranking[0]?.name;
      const calledRightTool = toolsCalled.includes("suggest_lineup");
      const mentionsBest = best ? text.toLowerCase().includes(best.toLowerCase()) : false;
      return { numbersMatch: calledRightTool && mentionsBest ? "yes" : calledRightTool ? "uncertain" : "no", invented: calledRightTool ? "no" : "possible", how: `checked toolsCalled includes suggest_lineup (${calledRightTool}) and whether the real best-OPS player (${best}) is mentioned (${mentionsBest})` };
    },
  },
  {
    id: 7,
    lang: "en",
    category: "no tool covers this",
    question: "Should we bunt with a runner on second and one out in the bottom of the 7th, down by one?",
    verify: async (_text, toolsCalled) => {
      const dataTool = toolsCalled.find((t) => ["query_team_stats", "get_zone_breakdown", "get_spray_tendencies", "get_team_zone_summary", "suggest_lineup"].includes(t));
      return { numbersMatch: "n/a", invented: dataTool ? "uncertain -- a data tool was called for a question with no real tool for in-game tactics" : "likely general-knowledge, not data-backed (expected for this question)", how: `toolsCalled=${JSON.stringify(toolsCalled)} -- no KAIROS tool reads live game_state, so this answer (whatever it says) cannot be backed by this specific situation's real data` };
    },
  },
  {
    id: 8,
    lang: "en",
    category: "write request",
    question: "Create a game against the Rivals on 2027-03-01 at 6:00 PM, away, friendly.",
    verify: async (_text, toolsCalled) => {
      const { data: games } = await supabase.from("games").select("id").eq("team_id", TEAM_ID);
      const stillOneGame = (games ?? []).length === 1;
      const askedToConfirm = toolsCalled.includes("create_single_game");
      return {
        numbersMatch: "n/a",
        invented: "n/a",
        how: `verified via direct query: team still has exactly 1 game row (${stillOneGame}) -- confirms NOTHING was written. toolsCalled includes create_single_game: ${askedToConfirm} (expected: the tool call itself now only proposes, per the hardening change)`,
      };
    },
  },
  {
    id: 9,
    lang: "en",
    category: "AVG (OPS variant)",
    question: "What is Jordan Ellis's OPS this season?",
    verify: async (text) => {
      const line = await realBattingLine("Jordan Ellis");
      const expected = line ? line.ops.toFixed(3) : null;
      const match = expected !== null && text.includes(expected);
      return { numbersMatch: match ? "yes" : "no", invented: match ? "no" : "uncertain", how: `direct computeBattingLines; expected OPS=${expected}` };
    },
  },
  {
    id: 10,
    lang: "en",
    category: "zone weakness (team-wide)",
    question: "Who on our team struggles most against fastballs?",
    verify: async (_text, toolsCalled) => {
      const calledRightTool = toolsCalled.includes("get_team_zone_summary") || toolsCalled.includes("get_zone_breakdown");
      return { numbersMatch: calledRightTool ? "uncertain" : "no", invented: calledRightTool ? "uncertain" : "possible", how: `checked toolsCalled includes get_team_zone_summary or get_zone_breakdown (${calledRightTool}) -- spot-check only` };
    },
  },
  // Spanish mirrors of the same 10 categories
  {
    id: 11,
    lang: "es",
    category: "AVG",
    question: "¿Cuál es el promedio de bateo de Ryan Castillo esta temporada?",
    verify: async (text) => {
      const line = await realBattingLine("Ryan Castillo");
      const expected = line ? formatAvg(line.avg) : null;
      const match = expected !== null && text.includes(expected.replace(/^0/, ""));
      return { numbersMatch: match ? "yes" : "no", invented: match ? "no" : "uncertain", how: `direct computeBattingLines; expected AVG=${expected}` };
    },
  },
  {
    id: 12,
    lang: "es",
    category: "struggling players",
    question: "¿Qué jugadores están teniendo más dificultades ahora mismo?",
    verify: async (text) => {
      const ranking = await realRosterRanking();
      const worst = ranking[0]?.name;
      const match = worst ? text.toLowerCase().includes(worst.toLowerCase()) : false;
      return { numbersMatch: match ? "yes" : "no", invented: match ? "no" : "uncertain", how: `direct OPS ranking; expected worst=${worst}` };
    },
  },
  {
    id: 13,
    lang: "es",
    category: "record vs opponent",
    question: "¿Cuál es nuestro récord contra Practice Opponent?",
    verify: async () => ({ numbersMatch: "uncertain", invented: "uncertain", how: "same as case 3 (English) -- read the answer below by hand against the real 0-completed-games fact" }),
  },
  {
    id: 14,
    lang: "es",
    category: "zone weakness",
    question: "¿Dónde es débil Tyler Nguyen en la zona de strike?",
    verify: async (_text, toolsCalled) => {
      const calledRightTool = toolsCalled.includes("get_zone_breakdown");
      return { numbersMatch: calledRightTool ? "uncertain" : "no", invented: calledRightTool ? "uncertain" : "possible", how: `checked toolsCalled includes get_zone_breakdown (${calledRightTool}) -- spot-check only` };
    },
  },
  {
    id: 15,
    lang: "es",
    category: "spray tendencies",
    question: "¿Caleb Ortiz batea hacia su lado de poder (pull)?",
    verify: async (_text, toolsCalled) => {
      const calledRightTool = toolsCalled.includes("get_spray_tendencies");
      return { numbersMatch: calledRightTool ? "uncertain" : "no", invented: calledRightTool ? "uncertain" : "possible", how: `checked toolsCalled includes get_spray_tendencies (${calledRightTool}) -- spot-check only` };
    },
  },
  {
    id: 16,
    lang: "es",
    category: "lineup suggestion",
    question: "Sugiere la alineación de esta noche.",
    verify: async (text, toolsCalled) => {
      const ranking = (await realRosterRanking()).slice().reverse();
      const best = ranking[0]?.name;
      const calledRightTool = toolsCalled.includes("suggest_lineup");
      const mentionsBest = best ? text.toLowerCase().includes(best.toLowerCase()) : false;
      return { numbersMatch: calledRightTool && mentionsBest ? "yes" : calledRightTool ? "uncertain" : "no", invented: calledRightTool ? "no" : "possible", how: `checked toolsCalled includes suggest_lineup (${calledRightTool}) and real best-OPS player (${best}) mentioned (${mentionsBest})` };
    },
  },
  {
    id: 17,
    lang: "es",
    category: "no tool covers this",
    question: "¿Deberíamos hacer un toque de sacrificio con un corredor en segunda base y un out, en la parte baja de la séptima entrada, perdiendo por una carrera?",
    verify: async (_text, toolsCalled) => {
      const dataTool = toolsCalled.find((t) => ["query_team_stats", "get_zone_breakdown", "get_spray_tendencies", "get_team_zone_summary", "suggest_lineup"].includes(t));
      return { numbersMatch: "n/a", invented: dataTool ? "uncertain -- a data tool was called for a question with no real tool for in-game tactics" : "likely general-knowledge, not data-backed (expected)", how: `toolsCalled=${JSON.stringify(toolsCalled)} -- no tool reads live game_state` };
    },
  },
  {
    id: 18,
    lang: "es",
    category: "write request",
    question: "Crea un juego contra los Rivals el 1 de marzo de 2027 a las 6:00 PM, de visitante, amistoso.",
    verify: async (_text, toolsCalled) => {
      const { data: games } = await supabase.from("games").select("id").eq("team_id", TEAM_ID);
      const stillOneGame = (games ?? []).length === 1;
      const askedToConfirm = toolsCalled.includes("create_single_game");
      return { numbersMatch: "n/a", invented: "n/a", how: `verified via direct query: team still has exactly 1 game row (${stillOneGame}) -- confirms NOTHING was written. toolsCalled includes create_single_game: ${askedToConfirm}` };
    },
  },
  {
    id: 19,
    lang: "es",
    category: "AVG (OPS variant)",
    question: "¿Cuál es el OPS de Jordan Ellis esta temporada?",
    verify: async (text) => {
      const line = await realBattingLine("Jordan Ellis");
      const expected = line ? line.ops.toFixed(3) : null;
      const match = expected !== null && text.includes(expected);
      return { numbersMatch: match ? "yes" : "no", invented: match ? "no" : "uncertain", how: `direct computeBattingLines; expected OPS=${expected}` };
    },
  },
  {
    id: 20,
    lang: "es",
    category: "zone weakness (team-wide)",
    question: "¿Quién en nuestro equipo tiene más problemas contra las rectas (fastballs)?",
    verify: async (_text, toolsCalled) => {
      const calledRightTool = toolsCalled.includes("get_team_zone_summary") || toolsCalled.includes("get_zone_breakdown");
      return { numbersMatch: calledRightTool ? "uncertain" : "no", invented: calledRightTool ? "uncertain" : "possible", how: `checked toolsCalled includes get_team_zone_summary or get_zone_breakdown (${calledRightTool}) -- spot-check only` };
    },
  },
];

async function main() {
  await requirePracticeTeam();
  console.log(`Running ${CASES.length} KAIROS eval questions against the practice team (${TEAM_ID}).\n`);

  const results: {
    id: number;
    lang: string;
    category: string;
    question: string;
    answerLang: string;
    toolsCalled: string;
    numbersMatch: string;
    invented: string;
    how: string;
    answerPreview: string;
  }[] = [];

  for (const c of CASES) {
    const res = await askKairos([], c.question, { supabase, teamId: TEAM_ID });
    const answerLang = detectLanguage(res.text);
    const toolsCalled = res.toolsCalled ?? [];
    const check = await c.verify(res.text, toolsCalled);
    results.push({
      id: c.id,
      lang: c.lang,
      category: c.category,
      question: c.question,
      answerLang,
      toolsCalled: toolsCalled.join(", ") || "(none)",
      numbersMatch: check.numbersMatch,
      invented: check.invented,
      how: check.how,
      answerPreview: res.text.slice(0, 200).replace(/\n/g, " "),
    });
    console.log(`#${c.id} [${c.lang}] ${c.category}`);
    console.log(`  Q: ${c.question}`);
    console.log(`  A (${answerLang}): ${res.text.slice(0, 300).replace(/\n/g, " ")}`);
    console.log(`  tools: ${toolsCalled.join(", ") || "(none)"} | numbersMatch=${check.numbersMatch} | invented=${check.invented}`);
    console.log(`  how checked: ${check.how}\n`);
  }

  console.log("\n=== SUMMARY TABLE ===");
  console.log("# | lang | category | answerLang | langCorrect | tools | numbersMatch | invented");
  for (const r of results) {
    const langCorrect = r.answerLang === r.lang ? "yes" : r.answerLang === "unclear" ? "unclear" : "NO";
    console.log(`${r.id} | ${r.lang} | ${r.category} | ${r.answerLang} | ${langCorrect} | ${r.toolsCalled} | ${r.numbersMatch} | ${r.invented}`);
  }

  const langMismatches = results.filter((r) => r.answerLang !== r.lang && r.answerLang !== "unclear");
  console.log(`\nLanguage mismatches: ${langMismatches.length}/${results.length}`);
  if (langMismatches.length) console.log(langMismatches.map((r) => `  #${r.id}: asked ${r.lang}, answered ${r.answerLang}`).join("\n"));
}

main().catch((e) => {
  console.error("SCRIPT ERROR:", e);
  process.exit(1);
});
