"use server";

import Anthropic from "@anthropic-ai/sdk";
import { createClient } from "@/lib/supabase/server";
import { createServiceRoleClient } from "@/lib/supabase/service-role";
import { checkAndConsumeKairosCredit, checkAndConsumeFreePreviewKairosCredit } from "@/lib/kairos-credits";
import { ensureInitialAssessment, regenerateAssessment, type AssessmentZoneInputs } from "@/lib/kairos-assessment";
import { computeBattingLines, formatAvg } from "@/lib/stats";
import { computeZoneBattingLines, computeZoneWhiffLines, zoneIndexFromCoords, extendedZoneLabel, zoneLabel9, resultCategory } from "@/lib/heat-map";
import { isFreePreviewActive, FREE_PREVIEW_KAIROS_MESSAGES } from "@/lib/free-preview";
import { fetchInChunks } from "@/lib/supabase/safe-fetch";
import type { AtBatResult, PitchOutcome } from "@/lib/supabase/types";

// Clubhouse Pro enhancement, Part 3. Mirrors src/app/coach/kairos-actions.ts's
// shape (own Anthropic() client, its own file-local auth guard) but is
// deliberately much smaller: no tool-calling loop at all. The coach
// assistant needs tools because it performs actions (import roster,
// create games, query arbitrary players); this assistant is read-only
// about one already-fully-known dataset (this player's own stats), with
// a hard-scoped refusal for everything else -- no tool a strictly-scoped,
// single-player, read-only assistant would need exists among
// KAIROS_TOOLS anyway (see the plan's own research).
const client = new Anthropic();
const MODEL = "claude-sonnet-5";

async function requirePlayer() {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error("Not signed in");

  const { data: profile } = await supabase.from("profiles").select("role, team_id, player_id").eq("id", user.id).single();
  if (!profile || profile.role !== "player" || !profile.team_id || !profile.player_id) {
    throw new Error("Not authorized");
  }
  return { supabase, teamId: profile.team_id, playerId: profile.player_id };
}

export interface KairosMessage {
  role: "user" | "assistant";
  content: string;
}

// Free preview batch: "source" tells the UI which budget just got
// charged, so the counter line can say "N of 20 this month" (Pro) vs
// "N of 5 free messages left" (preview) without guessing from the
// numbers alone. "locked" is a defense-in-depth reason -- the UI never
// renders a KAIROS entry point for a locked player once the preview has
// ended, but the server re-checks unlocked/preview status on every
// request regardless of what the client thinks it can show.
// Prompt-caching batch: usage surfaced the same way the coach assistant's
// KairosResponse does, for the same reason (a token-cost measurement
// harness) -- the player Clubhouse chat UI doesn't read it.
type KairosUsage = { inputTokens: number; outputTokens: number; totalTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number };

export type AskPlayerKairosResult =
  | { ok: true; text: string; remaining: number; limit: number; source: "pro" | "free_preview"; usage?: KairosUsage }
  | { ok: false; reason: "credits_exhausted"; message: string; source: "pro" | "free_preview" }
  | { ok: false; reason: "locked"; message: string }
  | { ok: false; reason: "error"; error: string };

function extractText(message: Anthropic.Message): string {
  const block = message.content.find((b): b is Anthropic.TextBlock => b.type === "text");
  return block?.text.trim() ?? "";
}

async function fetchPlayerContext(supabase: ReturnType<typeof createClient>, teamId: string, playerId: string) {
  const [{ data: player }, { data: team }, { data: games }] = await Promise.all([
    supabase.from("players").select("name, position, clubhouse_unlocked").eq("id", playerId).single(),
    supabase.from("teams").select("name").eq("id", teamId).single(),
    supabase.from("games").select("*").eq("team_id", teamId),
  ]);

  const allGames = games ?? [];
  const gameById = new Map(allGames.map((g) => [g.id, g]));
  const gameIds = allGames.map((g) => g.id);

  const { data: atBats } = gameIds.length
    ? await supabase.from("at_bats").select("*").eq("player_id", playerId).in("game_id", gameIds).not("confirmed_at", "is", null)
    : { data: [] };
  const confirmedAtBats = atBats ?? [];
  const atBatIds = confirmedAtBats.map((ab) => ab.id);

  // Data-reliability batch: chunked + checked (src/lib/supabase/safe-fetch.ts)
  // instead of one unbounded `.in("at_bat_id", ids)` -- this player's own
  // at-bats across every game can run into the hundreds over a season or
  // two, the same audited risk as the coach-side player breakdown page.
  // Throws on failure now, same as that page; callers below decide how to
  // surface it (askPlayerKairos already has its own try/catch and a real
  // error response the chat UI shows; the one unguarded call site,
  // page.tsx's getOrCreateInitialAssessment(), is wrapped there instead
  // of changed here, since a plain SSR-time throw would otherwise crash
  // the whole Clubhouse page rather than just that one panel).
  interface PitchRow {
    at_bat_id: string;
    pitch_number: number;
    pitch_type: string | null;
    zone_x: number | null;
    zone_y: number | null;
    outcome: PitchOutcome;
    swing: boolean | null;
  }
  const pitches = await fetchInChunks<PitchRow>(
    supabase,
    "pitches",
    "at_bat_id",
    atBatIds,
    "at_bat_id, pitch_number, pitch_type, zone_x, zone_y, outcome, swing"
  );

  // Fix: stolen bases were never fetched here either (same gap as
  // coach/kairos-actions.ts) -- every computeBattingLines call below
  // passed [] for stolenBases, so this player's own `sb` always computed
  // to 0 regardless of real rows. Caught stealing only lives in
  // game_events, no stolen_bases equivalent.
  const { data: stolenBaseRows } = gameIds.length
    ? await supabase.from("stolen_bases").select("player_id, game_id, inning").eq("player_id", playerId).in("game_id", gameIds)
    : { data: [] };
  const stolenBases = stolenBaseRows ?? [];
  const { data: caughtStealingRows } = gameIds.length
    ? await supabase.from("game_events").select("game_id").eq("player_id", playerId).in("game_id", gameIds).eq("event_type", "caught_stealing")
    : { data: [] };
  const caughtStealing = caughtStealingRows ?? [];

  return { player, team, allGames, gameById, confirmedAtBats, pitches, stolenBases, caughtStealing };
}

async function buildPlayerSystemPrompt(supabase: ReturnType<typeof createClient>, teamId: string, playerId: string): Promise<string> {
  const { player, team, gameById, confirmedAtBats, pitches, stolenBases, caughtStealing } = await fetchPlayerContext(supabase, teamId, playerId);
  const playerName = player?.name ?? "this player";
  const position = player?.position ?? "the field";
  const today = new Date().toISOString().slice(0, 10);

  const battingLine = computeBattingLines(confirmedAtBats, stolenBases).get(playerId);
  const sbText = battingLine && (battingLine.sb > 0 || caughtStealing.length > 0)
    ? `, ${battingLine.sb} SB${caughtStealing.length > 0 ? `, ${caughtStealing.length} CS` : ""}`
    : "";
  const statsSummary = battingLine
    ? `${battingLine.ab} AB, ${formatAvg(battingLine.avg)} AVG, ${battingLine.hr} HR, ${battingLine.rbi} RBI, ${formatAvg(battingLine.obp)} OBP, ${formatAvg(battingLine.slg)} SLG, ${battingLine.ops.toFixed(3)} OPS${sbText}`
    : "No at-bats logged yet.";

  // No tool-calling loop here (see this file's own top comment), so a
  // per-game breakdown has to be baked into the prompt directly rather
  // than fetched lazily the way coach/kairos-actions.ts's query_team_stats
  // does it -- this is this player's only chance to answer "how many
  // steals per game."
  const sbCountByGame = new Map<string, number>();
  for (const sb of stolenBases) {
    sbCountByGame.set(sb.game_id, (sbCountByGame.get(sb.game_id) ?? 0) + 1);
  }
  const stolenBasesByGame = Array.from(sbCountByGame.entries())
    .map(([gameId, count]) => {
      const g = gameById.get(gameId);
      return g ? { gameDate: g.game_date, opponent: g.opponent_name, count } : null;
    })
    .filter((g): g is { gameDate: string; opponent: string; count: number } => g !== null)
    .sort((a, b) => a.gameDate.localeCompare(b.gameDate));
  const stolenBasesSummary = stolenBasesByGame.length
    ? stolenBasesByGame.map((g) => `${g.gameDate} vs ${g.opponent}: ${g.count}`).join("; ")
    : "No stolen bases logged yet.";

  const lastZoneByAtBat = new Map<string, number | null>();
  for (const ab of confirmedAtBats) {
    const forThis = pitches.filter((p) => p.at_bat_id === ab.id).sort((a, b) => b.pitch_number - a.pitch_number);
    const last = forThis[0];
    lastZoneByAtBat.set(ab.id, last && last.zone_x !== null && last.zone_y !== null ? zoneIndexFromCoords(last.zone_x, last.zone_y) : null);
  }
  const decided = confirmedAtBats.filter((ab): ab is typeof ab & { result: AtBatResult } => ab.result !== null);
  const battingZones = computeZoneBattingLines(decided.map((ab) => ({ result: ab.result, zoneIndex: lastZoneByAtBat.get(ab.id) ?? null })))
    .map((line, i) => ({ zoneLabel: zoneLabel9(i), avg: line.avg, ab: line.ab }))
    .filter((z) => z.ab >= 3);
  const heatMapSummary = battingZones.length
    ? battingZones.map((z) => `${z.zoneLabel}: ${formatAvg(z.avg)} AVG (${z.ab} AB)`).join("; ")
    : "Not enough at-bats logged yet to break down by zone.";

  const whiffZones = computeZoneWhiffLines(pitches)
    .map((line, i) => ({ zoneLabel: extendedZoneLabel(i), rate: line.rate }))
    .filter((z): z is { zoneLabel: string; rate: number } => z.rate !== null);
  // KAIROS zone-query batch: 2 -> 3 each way, plus the AB count (sample
  // size) on every entry -- this assistant has no tool loop (see this
  // file's own top comment), so "best/worst three zones with sample
  // sizes" has to be baked into the prompt text directly rather than
  // looked up on demand the way the coach assistant's new
  // get_zone_breakdown tool does it. Still just two numbers appended per
  // line, well within the existing prompt's size.
  const sortedByAvg = [...battingZones].sort((a, b) => a.avg - b.avg);
  const weakZones = sortedByAvg.slice(0, 3).map((z) => {
    const whiff = whiffZones.find((w) => w.zoneLabel === z.zoneLabel);
    return `${z.zoneLabel} (${formatAvg(z.avg)} AVG, ${z.ab} AB${whiff ? `, ${(whiff.rate * 100).toFixed(0)}% whiff rate` : ""})`;
  });
  const strongZones = [...sortedByAvg]
    .reverse()
    .slice(0, 3)
    .map((z) => `${z.zoneLabel} (${formatAvg(z.avg)} AVG, ${z.ab} AB)`);

  const recentGames = Array.from(new Set(decided.map((ab) => ab.game_id)))
    .map((id) => gameById.get(id))
    .filter((g): g is NonNullable<typeof g> => Boolean(g) && g!.status === "completed")
    .sort((a, b) => b!.game_date.localeCompare(a!.game_date))
    .slice(0, 5) as NonNullable<ReturnType<typeof gameById.get>>[];
  const recentAtBats = decided.filter((ab) => recentGames.some((g) => g.id === ab.game_id));
  const recentLine = computeBattingLines(recentAtBats, []).get(playerId);
  const recentForm = recentLine ? `Last ${recentGames.length} games: ${formatAvg(recentLine.avg)} AVG (${recentLine.h}-${recentLine.ab})` : "Not enough recent games logged yet.";

  const sprayTally = new Map<string, number>();
  for (const ab of decided) {
    const cat = resultCategory(ab.result);
    sprayTally.set(cat, (sprayTally.get(cat) ?? 0) + 1);
  }
  const sprayTotal = decided.length;
  const sprayChartSummary = sprayTotal
    ? Array.from(sprayTally.entries())
        .map(([cat, count]) => `${cat}: ${((count / sprayTotal) * 100).toFixed(0)}%`)
        .join(", ")
    : "Not enough batted balls logged yet.";

  return `You are KAIROS -- the personal AI baseball coach for EpicPlay AI.
You are speaking directly to ${playerName}, a ${position} for the ${team?.name ?? "team"}.

Today is ${today}.

YOUR STRICT SCOPE -- you ONLY discuss:
1. This player's personal stats, heat maps, spray charts, and performance data
2. Drill recommendations based on their specific metrics
3. Progress tracking: comparing current vs past performance
4. Baseball technique and mechanics as it relates to their specific weaknesses
5. Context for recommendations: "this drill works because..." (brief)
6. General baseball benchmarks for comparison: "most amateur players at this level..."

YOU WILL NOT:
- Answer general knowledge questions (history, politics, science, etc.)
- Answer questions about specific MLB teams, players, or historical results
- Generate or describe images
- Discuss other players' private data
- Answer anything unrelated to this player's development

When asked something outside your scope, respond:
"I'm focused on your game, ${playerName}. Ask me about your stats, your drills, or how to improve -- that's where I can actually help you."

Never say "I am Claude" or mention Anthropic. You are KAIROS.

Answer in the language the user writes in. If they write in Spanish,
answer in Spanish. Never invent data; if something isn't in the data
below, say so plainly instead of guessing.

This player's current data:
Stats: ${statsSummary}
Heat map (batting average by zone, min 3 AB): ${heatMapSummary}
Weak zones: ${weakZones.length ? weakZones.join("; ") : "Not enough data yet."}
Strong zones: ${strongZones.length ? strongZones.join("; ") : "Not enough data yet."}
Recent form: ${recentForm}
Spray chart breakdown: ${sprayChartSummary}
Stolen bases by game: ${stolenBasesSummary}`;
}

export async function askPlayerKairos(history: KairosMessage[], message: string): Promise<AskPlayerKairosResult> {
  try {
    const { supabase, teamId, playerId } = await requirePlayer();
    const service = createServiceRoleClient();

    // Free preview batch: re-derive unlocked/preview status server-side
    // on every call, never trust the client -- the same "extra data only
    // ever goes to this signed-in player, scoped by the server" rule the
    // spray-chart/game-detail routes already follow. A locked player
    // outside the preview window gets a plain refusal, no Anthropic call.
    const { data: playerRow } = await supabase.from("players").select("clubhouse_unlocked").eq("id", playerId).single();
    const unlocked = Boolean(playerRow?.clubhouse_unlocked);
    const freePreview = !unlocked && isFreePreviewActive();

    if (!unlocked && !freePreview) {
      return { ok: false, reason: "locked", message: "Unlock Clubhouse Pro to use your personal KAIROS." };
    }

    const source: "pro" | "free_preview" = unlocked ? "pro" : "free_preview";
    let remaining: number;
    if (unlocked) {
      const credit = await checkAndConsumeKairosCredit(service, playerId);
      if (!credit.allowed) {
        return { ok: false, reason: "credits_exhausted", message: `You've used all 20 messages this month. Credits reset on ${credit.resetDate}.`, source };
      }
      remaining = credit.remaining;
    } else {
      const credit = await checkAndConsumeFreePreviewKairosCredit(service, playerId);
      if (!credit.allowed) {
        return {
          ok: false,
          reason: "credits_exhausted",
          message: `You've used all ${FREE_PREVIEW_KAIROS_MESSAGES} free preview messages. Unlock Clubhouse Pro to keep chatting with KAIROS.`,
          source,
        };
      }
      remaining = credit.remaining;
    }

    const system = await buildPlayerSystemPrompt(supabase, teamId, playerId);
    // Prompt-caching batch: no tool loop here (this file's own top
    // comment), so there's only ever one call per question -- caching
    // can't make THIS call cheaper the way it does for the coach
    // assistant's doubled system+tools resend, but it's still a real win
    // across a player's own back-and-forth: this system prompt is rebuilt
    // from the same player's stats on every message, byte-identical until
    // something in their data actually changes, so a quick follow-up
    // question reads it from cache instead of paying full price again.
    const cachedSystem: Anthropic.TextBlockParam[] = [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
    const messages: Anthropic.MessageParam[] = [
      ...history.map((h) => ({ role: h.role, content: h.content }) as Anthropic.MessageParam),
      { role: "user", content: message },
    ];

    const response = await client.messages.create({ model: MODEL, max_tokens: 1024, system: cachedSystem, messages });
    const text = extractText(response) || "I couldn't come up with a response to that -- try rephrasing?";
    const limit = source === "pro" ? 20 : FREE_PREVIEW_KAIROS_MESSAGES;
    const usage: KairosUsage = {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      totalTokens: response.usage.input_tokens + response.usage.output_tokens,
      cacheCreationInputTokens: response.usage.cache_creation_input_tokens ?? 0,
      cacheReadInputTokens: response.usage.cache_read_input_tokens ?? 0,
    };
    return { ok: true, text, remaining, limit, source, usage };
  } catch (err) {
    // Hardening batch: this used to return the real err.message straight
    // to the client -- a friendly fallback is logged here instead, same
    // reasoning as askKairos's own hardening (src/app/coach/kairos-
    // actions.ts), so a failed query or API error never surfaces its raw
    // details to a player.
    console.error("[askPlayerKairos] unexpected error", err);
    return { ok: false, reason: "error", error: "I couldn't read that data, try again." };
  }
}

function zoneInputsFrom(
  confirmedAtBats: Awaited<ReturnType<typeof fetchPlayerContext>>["confirmedAtBats"],
  pitches: Awaited<ReturnType<typeof fetchPlayerContext>>["pitches"]
): { battingZones: { zoneLabel: string; avg: number; ab: number }[]; whiffPitches: AssessmentZoneInputs["whiffPitches"] } {
  const lastZoneByAtBat = new Map<string, number | null>();
  for (const ab of confirmedAtBats) {
    const forThis = pitches.filter((p) => p.at_bat_id === ab.id).sort((a, b) => b.pitch_number - a.pitch_number);
    const last = forThis[0];
    lastZoneByAtBat.set(ab.id, last && last.zone_x !== null && last.zone_y !== null ? zoneIndexFromCoords(last.zone_x, last.zone_y) : null);
  }
  const decided = confirmedAtBats.filter((ab): ab is typeof ab & { result: AtBatResult } => ab.result !== null);
  const battingZones = computeZoneBattingLines(decided.map((ab) => ({ result: ab.result, zoneIndex: lastZoneByAtBat.get(ab.id) ?? null })))
    .map((line, i) => ({ zoneLabel: zoneLabel9(i), avg: line.avg, ab: line.ab }))
    .filter((z) => z.ab >= 3);
  const whiffPitches = pitches.map((p) => ({ swing: p.swing, outcome: p.outcome as PitchOutcome, zone_x: p.zone_x, zone_y: p.zone_y }));
  return { battingZones, whiffPitches };
}

// Called from page.tsx once clubhouse_unlocked is true -- generates the
// welcome assessment only if kairos_initial_assessment is still null
// (see ensureInitialAssessment's own comment on the "generate once"
// scope decision).
export async function getOrCreateInitialAssessment(): Promise<string> {
  const { supabase, teamId, playerId } = await requirePlayer();
  const { player, team, confirmedAtBats, pitches, stolenBases } = await fetchPlayerContext(supabase, teamId, playerId);
  const battingLine = computeBattingLines(confirmedAtBats, stolenBases).get(playerId) ?? null;
  const zoneInputs = zoneInputsFrom(confirmedAtBats, pitches);
  return ensureInitialAssessment(playerId, player?.name ?? "this player", player?.position ?? null, team?.name ?? "your team", battingLine, zoneInputs);
}

export async function regenerateInitialAssessment(): Promise<string> {
  const { supabase, teamId, playerId } = await requirePlayer();
  const { player, team, confirmedAtBats, pitches, stolenBases } = await fetchPlayerContext(supabase, teamId, playerId);
  const battingLine = computeBattingLines(confirmedAtBats, stolenBases).get(playerId) ?? null;
  const zoneInputs = zoneInputsFrom(confirmedAtBats, pitches);
  return regenerateAssessment(playerId, player?.name ?? "this player", player?.position ?? null, team?.name ?? "your team", battingLine, zoneInputs);
}
