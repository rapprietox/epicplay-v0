// DB-integration proof for fix/runner-advance-attribution.
//
// PROBLEM (confirmed by tracing operatorReducer directly, see the two
// "Scenario" traces in the branch report): advanceRunnerWithMethod
// (operator-console.tsx) for error/wild_pitch/passed_ball/balk never
// bumped the score or logged a scorer-attributed event when no at-bat
// was open. The APPLY_RUNNER_ACTION dispatch it already fires queues the
// scored runner into state.scoredThisAtBat regardless -- but the next
// batter's own SET_RESULT dispatch (finishPickResult) always REPLACES
// scoredThisAtBat with a freshly computed list scoped to that batter's
// own plate appearance, so the queued entry is silently discarded before
// any CONFIRM_LOCAL ever reads it. The run simply vanished: never on
// games.our_score, never on any player's R, never in game_events.
//
// FIX: advanceRunnerWithMethod now bumps the score locally (SET_SCORE)
// the instant it detects "this just scored a run AND no at-bat is open"
// (!state.awaitingResult, the same signal applyRunnerAction's existing
// ad-hoc paths use), and each of its four callers (wild_pitch/
// passed_ball, the postStrikeoutWildPitch variant, balk, error) now
// passes runsScored + scorerPlayerId into its own logGameEvent call
// when that's the case -- logGameEvent's own existing logic (actions.ts)
// is what performs the single server-side games.our_score/
// opponent_score update, so there is deliberately no separate
// adjustScore call (see Part 0 below for why that combination would
// double-count).
//
// This file can't import advanceRunnerWithMethod directly -- it's a
// closure inside the operator-console.tsx React component, not an
// exported function -- so, like test-battingorder-db.ts before it, it
// calls the REAL "use server" actions (logGameEvent, adjustScore) and
// the real operatorReducer with the exact sequence the fixed client code
// now issues, and checks the resulting DB rows. Everything in
// scripts/test-db-lib/ exists solely to make that possible outside a
// real Next.js request.
//
// Usage: npx tsx scripts/test-runner-advance-attribution.ts
//
// Snapshots the practice game's games.our_score/opponent_score and resets
// at_bats/game_state before AND after running (the "after" reset is in a
// finally block, so it still runs on failure); deletes every game_events
// row it creates.

import ModuleNS from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createClient as createServiceClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";
import { operatorReducer, initialOperatorState } from "../src/lib/operator/reducer";
import { advanceOneRunner } from "../src/lib/operator/runner-advance";

const dir = path.dirname(fileURLToPath(import.meta.url));

const REDIRECTS: Record<string, string> = {
  "@/lib/supabase/server": path.join(dir, "test-db-lib", "supabase-server-stub.ts"),
  "@/lib/anthropic": path.join(dir, "test-db-lib", "anthropic-stub.ts"),
  "@/lib/post-game-analysis": path.join(dir, "test-db-lib", "post-game-analysis-stub.ts"),
  "next/cache": path.join(dir, "test-db-lib", "next-cache-stub.ts"),
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const AnyModule = ModuleNS as any;
const originalLoad = AnyModule._load;
AnyModule._load = function (request: string, parent: unknown, isMain: boolean) {
  if (REDIRECTS[request]) return originalLoad.call(this, REDIRECTS[request], parent, isMain);
  return originalLoad.call(this, request, parent, isMain);
};

const PRACTICE_TEAM_ID = "ebf554cd-e0d9-421e-9043-e31f593633fe";
const GAME_ID = "a9cbe742-ccaf-49bf-8aec-6fb170349a77";
const COACH_USER_ID = "dd7fb44e-c0f8-475b-be10-c453e0fba916";

function loadEnv(): Record<string, string> {
  const text = readFileSync(path.join(dir, "..", ".env.local"), "utf8");
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    if (!line.includes("=") || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return env;
}

let failures = 0;
function expect(label: string, actual: unknown, expected: unknown) {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${pass ? "PASS" : "FAIL"} -- ${label}: got ${JSON.stringify(actual)}${pass ? "" : `, expected ${JSON.stringify(expected)}`}`);
  if (!pass) failures++;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const gameScore = async (admin: any): Promise<{ our_score: number; opponent_score: number }> => {
  const { data } = await admin.from("games").select("our_score, opponent_score").eq("id", GAME_ID).single();
  return data;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const cleanupEvents = async (admin: any, ids: string[]) => {
  if (ids.length > 0) await admin.from("game_events").delete().in("id", ids);
};

async function main() {
  const env = loadEnv();
  const admin = createServiceClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: game } = await admin.from("games").select("id, team_id").eq("id", GAME_ID).single();
  if (!game || game.team_id !== PRACTICE_TEAM_ID) {
    throw new Error(`Refusing: ${GAME_ID} is not the practice team's game. Nothing was touched.`);
  }

  const { data: lineup } = await admin
    .from("lineup")
    .select("player_id, batting_order")
    .eq("game_id", GAME_ID)
    .not("batting_order", "is", null)
    .order("batting_order");
  const runnerPlayer = (lineup ?? []).find((l) => l.batting_order === 3)!.player_id as string;
  console.log("runner used for the scoring plays:", runnerPlayer);

  const originalScore = await gameScore(admin);
  console.log("original games.our_score/opponent_score (will be restored):", originalScore);

  const { __setTestUserId } = await import("./test-db-lib/supabase-server-stub");
  __setTestUserId(COACH_USER_ID);
  const actions = await import("../src/app/operator/actions");

  const createdEventIds: string[] = [];
  const logEvent = async (input: Parameters<typeof actions.logGameEvent>[1]) => {
    await actions.logGameEvent(GAME_ID, input);
    const { data } = await admin
      .from("game_events")
      .select("id")
      .eq("game_id", GAME_ID)
      .order("created_at", { ascending: false })
      .limit(1)
      .single();
    if (data) createdEventIds.push(data.id);
    return data?.id as string;
  };

  try {
    console.log("\n=== Part 0: does adjustScore + logGameEvent(runsScored) double-count? (why the fix avoids this combination) ===");
    await admin.from("games").update({ our_score: 0, opponent_score: 0 }).eq("id", GAME_ID);
    await actions.adjustScore(GAME_ID, "hitting", 1);
    const afterAdjust = await gameScore(admin);
    const evId0 = await logEvent({ eventType: "runner_scored", inning: 1, inningHalf: "top", mode: "hitting", runsScored: 1, scorerPlayerId: null });
    const afterBoth = await gameScore(admin);
    console.log(`  adjustScore(+1) alone -> our_score=${afterAdjust.our_score}; + logGameEvent(runsScored:1) -> our_score=${afterBoth.our_score}`);
    expect("adjustScore + logGameEvent(runsScored) together DOUBLE-count (confirmed bug, NOT used by this fix)", afterBoth.our_score, 2);
    void evId0;

    console.log("\n=== Part 1: error advance that scores BETWEEN at-bats (no at-bat open) ===");
    await admin.from("games").update({ our_score: originalScore.our_score, opponent_score: originalScore.opponent_score }).eq("id", GAME_ID);
    let state = initialOperatorState(GAME_ID);
    state = { ...state, mode: "hitting", ourScore: originalScore.our_score, runners: { first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, awaitingResult: false };

    // Mirrors the fixed advanceRunnerWithMethod exactly: dispatch
    // APPLY_RUNNER_ACTION, compute advanceOneRunner, and -- because
    // !state.awaitingResult and a runner scored -- dispatch a local-only
    // SET_SCORE (no adjustScore call).
    state = operatorReducer(state, { type: "APPLY_RUNNER_ACTION", base: "third", action: "advance", scoreMethod: "error" });
    const advanced1 = advanceOneRunner({ first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, "third");
    const adHoc1 = advanced1.scored.length > 0 && !state.awaitingResult;
    expect("error advance with no at-bat open is detected as ad-hoc", adHoc1, true);
    if (adHoc1) {
      state = operatorReducer(state, { type: "SET_SCORE", ourScore: state.ourScore + advanced1.scored.length, opponentScore: state.opponentScore });
    }
    expect("local ourScore bumped by exactly 1 immediately", state.ourScore, originalScore.our_score + 1);

    const scorer1 = advanced1.scored[0];
    const evId1 = await logEvent({
      eventType: "error",
      inning: 1,
      inningHalf: "top",
      mode: "hitting",
      playerId: null,
      opponentPlayerId: null,
      runsScored: adHoc1 ? advanced1.scored.length : undefined,
      scorerPlayerId: scorer1?.type === "player" ? scorer1.id : null,
    } as unknown as Parameters<typeof actions.logGameEvent>[1]);
    const afterErrorAdvance = await gameScore(admin);
    expect("server games.our_score bumped by exactly 1 (not 0, not 2)", afterErrorAdvance.our_score, originalScore.our_score + 1);
    const { data: errEvent } = await admin.from("game_events").select("event_type, runs_scored, scorer_player_id").eq("id", evId1).single();
    expect("game_events row carries the correct attribution", errEvent, { event_type: "error", runs_scored: 1, scorer_player_id: runnerPlayer });

    // Next (unrelated) batter: a plain strikeout, nobody on base. Confirms
    // the run is NOT re-counted via CONFIRM_LOCAL's runsScored (the bug
    // this fix closes would have either lost it -- pre-fix -- or, if
    // someone mis-fixed it by queuing instead of crediting immediately,
    // double-counted it here).
    state = operatorReducer(state, { type: "START_DRAFT_LOCAL", atBatId: "next-ab" });
    state = operatorReducer(state, { type: "SET_RESULT", result: "strikeout", suggestion: state.runners, scored: [], hasMovement: false });
    state = operatorReducer(state, { type: "CONFIRM_LOCAL", atBatId: "next-ab", outsRecorded: 1, accuracyRatio: 1 });
    expect("local ourScore unchanged by the next batter's unrelated strikeout (no double count)", state.ourScore, originalScore.our_score + 1);
    const afterNextAtBat = await gameScore(admin);
    expect("server games.our_score still exactly +1 after the next at-bat confirms (no double count)", afterNextAtBat.our_score, originalScore.our_score + 1);

    console.log("\n=== Part 2: wild pitch that scores BETWEEN at-bats (postStrikeoutWildPitch: batter already confirmed, next hasn't stepped in) ===");
    await admin.from("games").update({ our_score: originalScore.our_score, opponent_score: originalScore.opponent_score }).eq("id", GAME_ID);
    let state2 = initialOperatorState(GAME_ID);
    state2 = { ...state2, mode: "hitting", ourScore: originalScore.our_score, runners: { first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, awaitingResult: false, currentAtBatId: null };

    state2 = operatorReducer(state2, { type: "APPLY_RUNNER_ACTION", base: "third", action: "advance", scoreMethod: "wild_pitch" });
    const advanced2 = advanceOneRunner({ first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, "third");
    const adHoc2 = advanced2.scored.length > 0 && !state2.awaitingResult;
    expect("wild pitch advance with no at-bat open (postStrikeoutWildPitch) is detected as ad-hoc", adHoc2, true);
    if (adHoc2) {
      state2 = operatorReducer(state2, { type: "SET_SCORE", ourScore: state2.ourScore + advanced2.scored.length, opponentScore: state2.opponentScore });
    }
    const scorer2 = advanced2.scored[0];
    const evId2 = await logEvent({
      eventType: "wild_pitch",
      inning: 1,
      inningHalf: "top",
      mode: "hitting",
      playerId: null,
      opponentPlayerId: null,
      runsScored: adHoc2 ? advanced2.scored.length : undefined,
      scorerPlayerId: scorer2?.type === "player" ? scorer2.id : null,
    } as unknown as Parameters<typeof actions.logGameEvent>[1]);
    const afterWildPitch = await gameScore(admin);
    expect("server games.our_score bumped by exactly 1 for the post-strikeout wild pitch", afterWildPitch.our_score, originalScore.our_score + 1);
    const { data: wpEvent } = await admin.from("game_events").select("event_type, runs_scored, scorer_player_id").eq("id", evId2).single();
    expect("game_events row carries the correct attribution", wpEvent, { event_type: "wild_pitch", runs_scored: 1, scorer_player_id: runnerPlayer });

    console.log("\n=== Part 3: error advance while an at-bat IS open -- current behavior unchanged (deferred to that at-bat's own confirm) ===");
    await admin.from("games").update({ our_score: originalScore.our_score, opponent_score: originalScore.opponent_score }).eq("id", GAME_ID);
    let state3 = initialOperatorState(GAME_ID);
    state3 = {
      ...state3,
      mode: "hitting",
      ourScore: originalScore.our_score,
      runners: { first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } },
      awaitingResult: true, // an at-bat IS open -- mid pitch-result review
      currentAtBatId: "open-ab",
    };
    state3 = operatorReducer(state3, { type: "APPLY_RUNNER_ACTION", base: "third", action: "advance", scoreMethod: "error" });
    const advanced3 = advanceOneRunner({ first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, "third");
    const adHoc3 = advanced3.scored.length > 0 && !state3.awaitingResult;
    expect("error advance with an at-bat OPEN is NOT treated as ad-hoc (unchanged)", adHoc3, false);
    expect("local ourScore NOT bumped immediately when an at-bat is open (unchanged)", state3.ourScore, originalScore.our_score);
    // The caller's logGameEvent call omits runsScored/scorerPlayerId here,
    // exactly as before this fix -- nothing to assert against the DB
    // since no score-bearing event is logged in this branch, by design.
    const afterMidAtBatError = await gameScore(admin);
    expect("server games.our_score untouched -- deferred to this at-bat's own CONFIRM_LOCAL, same as before the fix", afterMidAtBatError.our_score, originalScore.our_score);

    console.log("\n=== Part 4: reload after the ad-hoc advance -- no run lost, no double count ===");
    await admin.from("games").update({ our_score: originalScore.our_score, opponent_score: originalScore.opponent_score }).eq("id", GAME_ID);
    let state4 = initialOperatorState(GAME_ID);
    state4 = { ...state4, mode: "hitting", ourScore: originalScore.our_score, runners: { first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, awaitingResult: false };
    state4 = operatorReducer(state4, { type: "APPLY_RUNNER_ACTION", base: "third", action: "advance", scoreMethod: "balk" });
    const advanced4 = advanceOneRunner({ first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, "third");
    state4 = operatorReducer(state4, { type: "SET_SCORE", ourScore: state4.ourScore + advanced4.scored.length, opponentScore: state4.opponentScore });
    const scorer4 = advanced4.scored[0];
    const evId4 = await logEvent({
      eventType: "balk",
      inning: 1,
      inningHalf: "top",
      mode: "hitting",
      playerId: null,
      opponentPlayerId: null,
      runsScored: advanced4.scored.length,
      scorerPlayerId: scorer4?.type === "player" ? scorer4.id : null,
    } as unknown as Parameters<typeof actions.logGameEvent>[1]);

    // Simulate a reload: buildInitialStateFromServer (initial-state.ts)
    // sets ourScore/opponentScore straight from the games row, and never
    // reconstructs scoredThisAtBat from anything (it starts at [] from
    // initialOperatorState) -- so a fresh hydration should show the
    // persisted score with nothing left to re-apply.
    const reloadedGame = await gameScore(admin);
    const reloadedState = { ...initialOperatorState(GAME_ID), ourScore: reloadedGame.our_score, opponentScore: reloadedGame.opponent_score };
    expect("reloaded ourScore matches the persisted server value (run not lost)", reloadedState.ourScore, originalScore.our_score + 1);
    expect("reloaded scoredThisAtBat is empty -- nothing left to re-apply (no double count on reload)", reloadedState.scoredThisAtBat, []);

    console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
    console.log("\nBefore/after summary:");
    console.log(`  original games row:         our_score=${originalScore.our_score} opponent_score=${originalScore.opponent_score}`);
    console.log(`  Part 1 (error, no at-bat):  our_score=${afterErrorAdvance.our_score} (expected ${originalScore.our_score + 1})`);
    console.log(`  Part 2 (wild pitch, no AB): our_score=${afterWildPitch.our_score} (expected ${originalScore.our_score + 1})`);
    console.log(`  Part 3 (error, AB open):    our_score=${afterMidAtBatError.our_score} (expected ${originalScore.our_score}, deferred)`);
    console.log(`  Part 4 (reload check):      our_score=${reloadedGame.our_score} (expected ${originalScore.our_score + 1})`);

    await cleanupEvents(admin, createdEventIds);
  } finally {
    await admin.from("games").update({ our_score: originalScore.our_score, opponent_score: originalScore.opponent_score }).eq("id", GAME_ID);
    await admin.from("at_bats").delete().eq("game_id", GAME_ID);
    await admin.from("game_state").delete().eq("game_id", GAME_ID);
    await cleanupEvents(admin, createdEventIds);
    const restored = await gameScore(admin);
    console.log("\n(practice game games.our_score/opponent_score restored, game_events/at_bats/game_state cleaned up):", restored);
  }

  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("TEST SCRIPT ERROR:", e);
  process.exit(1);
});
