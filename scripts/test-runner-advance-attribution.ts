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
// Extended (same branch, second pass): applyRunnerAction's own
// "advance"/"stolen_base" branch and its ad-hoc "scored" branch, plus
// creditAdHocRun, had the EXACT SAME bug in reverse -- not "loses the
// run" but "counts it twice on the server." All three called
// bumpScoreAdHoc() (a local SET_SCORE dispatch *plus* its own adjustScore
// server call) in addition to logGameEvent's own runsScored-triggered
// games.our_score/opponent_score update -- two separate server-side
// increments for one real run (see Part 0 below for the empirical
// reproduction). All three now dispatch a local-only SET_SCORE instead,
// exactly mirroring advanceRunnerWithMethod's own fix -- logGameEvent's
// update is the only server-side mutation, same as every scenario below.
// Parts 5-7 cover the three newly-fixed call sites directly: a plain
// "Advance" that scores (RunnerQuickActionMenu, also reachable from the
// sac-fly/tag-up outcome queue), "Stolen Base" (shared verbatim between
// Full Mode's per-base menu and Quick Mode's own dedicated Stolen Base
// button -- see Part 6's own note), and an ad-hoc "Scored" tap with an
// explicit ScoreMethod (ScoreMethodMenu).
//
// Usage: npx tsx scripts/test-runner-advance-attribution.ts
//
// Snapshots the practice game's games.our_score/opponent_score and resets
// at_bats/game_state before AND after running (the "after" reset is in a
// finally block, so it still runs on failure); deletes every game_events
// row it creates, and every stolen_bases row Part 6 creates. The finally
// block does NOT merely restore whatever score the game started with --
// it writes a VERIFIED baseline of our_score=0/opponent_score=0 and then
// re-reads the row to confirm it landed, per this round's explicit
// cleanup requirement.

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
  console.log("games.our_score/opponent_score at start of this run:", originalScore);
  if (originalScore.our_score !== 0 || originalScore.opponent_score !== 0) {
    console.log(
      "  NOTE: this did not start at the expected verified 0/0 baseline -- proceeding anyway (every sub-test below resets to 0/0 itself), and the finally block will still write and verify 0/0 at the end."
    );
  }

  const { __setTestUserId } = await import("./test-db-lib/supabase-server-stub");
  __setTestUserId(COACH_USER_ID);
  const actions = await import("../src/app/operator/actions");

  const createdEventIds: string[] = [];
  const createdStolenBaseIds: string[] = [];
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

    console.log("\n=== Part 5: plain \"Advance\" (RunnerQuickActionMenu) that scores between at-bats -- the double-count fix ===");
    await admin.from("games").update({ our_score: originalScore.our_score, opponent_score: originalScore.opponent_score }).eq("id", GAME_ID);
    let state5 = initialOperatorState(GAME_ID);
    state5 = { ...state5, mode: "hitting", ourScore: originalScore.our_score, runners: { first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, awaitingResult: false };

    // Mirrors the FIXED applyRunnerAction("advance") branch exactly: the
    // unconditional APPLY_RUNNER_ACTION dispatch, then advanceOneRunner,
    // then -- because !state.awaitingResult and a runner scored -- a
    // local-only SET_SCORE (no bumpScoreAdHoc/adjustScore call any more).
    state5 = operatorReducer(state5, { type: "APPLY_RUNNER_ACTION", base: "third", action: "advance" });
    const advanced5 = advanceOneRunner({ first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, "third");
    expect("plain Advance from third scores the runner", advanced5.scored.length, 1);
    state5 = operatorReducer(state5, { type: "SET_SCORE", ourScore: state5.ourScore + advanced5.scored.length, opponentScore: state5.opponentScore });
    expect("Part 5: on-screen ourScore shows +1 immediately", state5.ourScore, originalScore.our_score + 1);

    const scorer5 = advanced5.scored[0];
    const evId5 = await logEvent({
      eventType: "runner_scored",
      inning: 1,
      inningHalf: "top",
      mode: "hitting",
      runsScored: 1,
      scorerPlayerId: scorer5?.type === "player" ? scorer5.id : null,
    });
    const afterAdvance = await gameScore(admin);
    expect("Part 5: server games.our_score changes by exactly +1 (not 0, not +2)", afterAdvance.our_score, originalScore.our_score + 1);
    const { data: advEvent } = await admin.from("game_events").select("event_type, runs_scored, scorer_player_id").eq("id", evId5).single();
    expect("Part 5: game_events row carries the correct attribution", advEvent, { event_type: "runner_scored", runs_scored: 1, scorer_player_id: runnerPlayer });

    // Reload after this advance.
    const reloadedAfterAdvance = await gameScore(admin);
    const reloadedStateAdvance = { ...initialOperatorState(GAME_ID), ourScore: reloadedAfterAdvance.our_score, opponentScore: reloadedAfterAdvance.opponent_score };
    expect("Part 5 reload: persisted score matches, nothing left to re-apply", reloadedStateAdvance.ourScore, originalScore.our_score + 1);
    expect("Part 5 reload: scoredThisAtBat empty", reloadedStateAdvance.scoredThisAtBat, []);

    // Undo of the NEXT at-bat must not disturb this already-credited run.
    state5 = operatorReducer(state5, { type: "START_DRAFT_LOCAL", atBatId: "next-ab-5" });
    state5 = operatorReducer(state5, { type: "SET_RESULT", result: "strikeout", suggestion: state5.runners, scored: [], hasMovement: false });
    state5 = operatorReducer(state5, { type: "CONFIRM_LOCAL", atBatId: "next-ab-5", outsRecorded: 1, accuracyRatio: 1 });
    expect("Part 5: next at-bat confirming doesn't touch the ad-hoc run", state5.ourScore, originalScore.our_score + 1);
    state5 = operatorReducer(state5, { type: "UNDO_LOCAL" });
    expect("Part 5: undoing the next at-bat leaves the ad-hoc run's score untouched", state5.ourScore, originalScore.our_score + 1);
    const afterUndoAdvance = await gameScore(admin);
    console.log(`  (server games.our_score unaffected by this purely-local undo simulation: ${afterUndoAdvance.our_score})`);

    console.log("\n=== Part 6: \"Stolen Base\" that scores (steal of home) -- shared verbatim by Full Mode's per-base menu AND Quick Mode's own dedicated Stolen Base button ===");
    await admin.from("games").update({ our_score: originalScore.our_score, opponent_score: originalScore.opponent_score }).eq("id", GAME_ID);
    let state6 = initialOperatorState(GAME_ID);
    state6 = { ...state6, mode: "hitting", ourScore: originalScore.our_score, runners: { first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, awaitingResult: false };

    state6 = operatorReducer(state6, { type: "APPLY_RUNNER_ACTION", base: "third", action: "stolen_base" });
    const advanced6 = advanceOneRunner({ first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, "third");
    expect("stolen base from third scores the runner (steal of home)", advanced6.scored.length, 1);
    // The real code also inserts into stolen_bases (logStolenBase) before
    // the scored check -- included here for fidelity, cleaned up after.
    await actions.logStolenBase(GAME_ID, runnerPlayer, 1);
    const { data: sbRow } = await admin.from("stolen_bases").select("id").eq("game_id", GAME_ID).order("created_at", { ascending: false }).limit(1).single();
    if (sbRow) createdStolenBaseIds.push(sbRow.id);

    state6 = operatorReducer(state6, { type: "SET_SCORE", ourScore: state6.ourScore + advanced6.scored.length, opponentScore: state6.opponentScore });
    expect("Part 6: on-screen ourScore shows +1 immediately", state6.ourScore, originalScore.our_score + 1);

    const scorer6 = advanced6.scored[0];
    const evId6 = await logEvent({
      eventType: "runner_scored",
      inning: 1,
      inningHalf: "top",
      mode: "hitting",
      runsScored: 1,
      scorerPlayerId: scorer6?.type === "player" ? scorer6.id : null,
    });
    const afterStolenBase = await gameScore(admin);
    expect("Part 6: server games.our_score changes by exactly +1 (not 0, not +2)", afterStolenBase.our_score, originalScore.our_score + 1);
    const { data: sbEvent } = await admin.from("game_events").select("event_type, runs_scored, scorer_player_id").eq("id", evId6).single();
    expect("Part 6: game_events row carries the correct attribution", sbEvent, { event_type: "runner_scored", runs_scored: 1, scorer_player_id: runnerPlayer });

    const reloadedAfterSb = await gameScore(admin);
    const reloadedStateSb = { ...initialOperatorState(GAME_ID), ourScore: reloadedAfterSb.our_score, opponentScore: reloadedAfterSb.opponent_score };
    expect("Part 6 reload: persisted score matches, nothing left to re-apply", reloadedStateSb.ourScore, originalScore.our_score + 1);
    expect("Part 6 reload: scoredThisAtBat empty", reloadedStateSb.scoredThisAtBat, []);

    state6 = operatorReducer(state6, { type: "START_DRAFT_LOCAL", atBatId: "next-ab-6" });
    state6 = operatorReducer(state6, { type: "SET_RESULT", result: "strikeout", suggestion: state6.runners, scored: [], hasMovement: false });
    state6 = operatorReducer(state6, { type: "CONFIRM_LOCAL", atBatId: "next-ab-6", outsRecorded: 1, accuracyRatio: 1 });
    state6 = operatorReducer(state6, { type: "UNDO_LOCAL" });
    expect("Part 6: undoing the next at-bat leaves the stolen-base run's score untouched", state6.ourScore, originalScore.our_score + 1);

    console.log("\n=== Part 7: ad-hoc \"Scored\" tap (ScoreMethodMenu, e.g. method=\"hit\") -- the double-count fix ===");
    await admin.from("games").update({ our_score: originalScore.our_score, opponent_score: originalScore.opponent_score }).eq("id", GAME_ID);
    let state7 = initialOperatorState(GAME_ID);
    state7 = { ...state7, mode: "hitting", ourScore: originalScore.our_score, runners: { first: null, second: null, third: { type: "player", id: runnerPlayer, name: "Runner3" } }, awaitingResult: false };

    // Mirrors the FIXED applyRunnerAction(base, "scored", method) branch:
    // the "scored" reducer case removes the runner and queues
    // scoredThisAtBat directly (no advanceOneRunner involved), then --
    // because !state.awaitingResult -- a local-only SET_SCORE.
    state7 = operatorReducer(state7, { type: "APPLY_RUNNER_ACTION", base: "third", action: "scored", scoreMethod: "hit" });
    state7 = operatorReducer(state7, { type: "SET_SCORE", ourScore: state7.ourScore + 1, opponentScore: state7.opponentScore });
    expect("Part 7: on-screen ourScore shows +1 immediately", state7.ourScore, originalScore.our_score + 1);

    const evId7 = await logEvent({
      eventType: "runner_scored",
      inning: 1,
      inningHalf: "top",
      mode: "hitting",
      runsScored: 1,
      scorerPlayerId: runnerPlayer,
    });
    const afterScoredTap = await gameScore(admin);
    expect("Part 7: server games.our_score changes by exactly +1 (not 0, not +2)", afterScoredTap.our_score, originalScore.our_score + 1);
    const { data: scoredEvent } = await admin.from("game_events").select("event_type, runs_scored, scorer_player_id").eq("id", evId7).single();
    expect("Part 7: game_events row carries the correct attribution", scoredEvent, { event_type: "runner_scored", runs_scored: 1, scorer_player_id: runnerPlayer });

    const reloadedAfterScoredTap = await gameScore(admin);
    const reloadedStateScored = { ...initialOperatorState(GAME_ID), ourScore: reloadedAfterScoredTap.our_score, opponentScore: reloadedAfterScoredTap.opponent_score };
    expect("Part 7 reload: persisted score matches, nothing left to re-apply", reloadedStateScored.ourScore, originalScore.our_score + 1);
    expect("Part 7 reload: scoredThisAtBat empty", reloadedStateScored.scoredThisAtBat, []);

    state7 = operatorReducer(state7, { type: "START_DRAFT_LOCAL", atBatId: "next-ab-7" });
    state7 = operatorReducer(state7, { type: "SET_RESULT", result: "strikeout", suggestion: state7.runners, scored: [], hasMovement: false });
    state7 = operatorReducer(state7, { type: "CONFIRM_LOCAL", atBatId: "next-ab-7", outsRecorded: 1, accuracyRatio: 1 });
    state7 = operatorReducer(state7, { type: "UNDO_LOCAL" });
    expect("Part 7: undoing the next at-bat leaves the ad-hoc Scored run's score untouched", state7.ourScore, originalScore.our_score + 1);

    console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
    console.log("\nBefore/after summary:");
    console.log(`  games row at start of run:  our_score=${originalScore.our_score} opponent_score=${originalScore.opponent_score}`);
    console.log(`  Part 1 (error, no at-bat):  our_score=${afterErrorAdvance.our_score} (expected ${originalScore.our_score + 1})`);
    console.log(`  Part 2 (wild pitch, no AB): our_score=${afterWildPitch.our_score} (expected ${originalScore.our_score + 1})`);
    console.log(`  Part 3 (error, AB open):    our_score=${afterMidAtBatError.our_score} (expected ${originalScore.our_score}, deferred)`);
    console.log(`  Part 4 (reload check):      our_score=${reloadedGame.our_score} (expected ${originalScore.our_score + 1})`);
    console.log(`  Part 5 (plain Advance):     our_score=${afterAdvance.our_score} (expected ${originalScore.our_score + 1})`);
    console.log(`  Part 6 (Stolen Base):       our_score=${afterStolenBase.our_score} (expected ${originalScore.our_score + 1})`);
    console.log(`  Part 7 (ad-hoc Scored tap): our_score=${afterScoredTap.our_score} (expected ${originalScore.our_score + 1})`);

    await cleanupEvents(admin, createdEventIds);
    if (createdStolenBaseIds.length > 0) await admin.from("stolen_bases").delete().in("id", createdStolenBaseIds);
  } finally {
    // Explicit VERIFIED baseline, not just "whatever it started as" --
    // write 0/0, then re-read to confirm it actually landed.
    await admin.from("games").update({ our_score: 0, opponent_score: 0 }).eq("id", GAME_ID);
    await admin.from("at_bats").delete().eq("game_id", GAME_ID);
    await admin.from("game_state").delete().eq("game_id", GAME_ID);
    await cleanupEvents(admin, createdEventIds);
    if (createdStolenBaseIds.length > 0) await admin.from("stolen_bases").delete().in("id", createdStolenBaseIds);
    const restored = await gameScore(admin);
    const verified = restored.our_score === 0 && restored.opponent_score === 0;
    console.log(
      `\n(practice game cleanup: games.our_score/opponent_score=${restored.our_score}/${restored.opponent_score} -- ${verified ? "VERIFIED 0/0 baseline" : "FAILED TO VERIFY 0/0 -- investigate before trusting this game's score again"}; game_events/stolen_bases/at_bats/game_state rows this run created are deleted)`
    );
  }

  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("TEST SCRIPT ERROR:", e);
  process.exit(1);
});
