# KAIROS capability audit

Read-only code audit. Nothing in the repo or database was changed to produce this. Checked against the `main` branch, `src/lib/kairos/tools.ts`, `src/app/coach/kairos-actions.ts`, `src/app/player/clubhouse/kairos-actions.ts`, and the chat UI components, on 2026-12-14.

## 1. Entry points

There are **two separate, independent KAIROS assistants** in this codebase — they share no code beyond the `Anthropic` SDK and the model name.

| | Coach KAIROS | Player KAIROS |
|---|---|---|
| Server action | `src/app/coach/kairos-actions.ts` (`askKairos`) | `src/app/player/clubhouse/kairos-actions.ts` (`askPlayerKairos`) |
| System prompt builder | `buildSystemPrompt(supabase, teamId)` | `buildPlayerSystemPrompt(supabase, teamId, playerId)` |
| Tools | 9 tools, `src/lib/kairos/tools.ts` (`KAIROS_TOOLS`), full multi-turn tool-use loop | **None.** A single one-shot completion; no `tools` param passed at all |
| UI | `src/app/coach/kairos-widget.tsx` (dashboard panel + floating modal) → `src/app/coach/kairos-chat.tsx` | `src/app/player/clubhouse/pro/kairos-widget.tsx` → `src/app/player/clubhouse/pro/kairos-chat.tsx` |
| Who can use it | `profiles.role === 'coach'` only (`requireCoachTeam()`, `src/app/coach/kairos-actions.ts:34`) — **operators have no KAIROS access at all** | `profiles.role === 'player'` only (`requirePlayer()`), additionally gated on `players.clubhouse_unlocked` or an active free-preview window |
| Plan/usage limits | None found — no credit or message-count system for the coach assistant | Hard-capped: 20 messages/month for unlocked Pro players (`checkAndConsumeKairosCredit`), a separate smaller cap during the free-preview window (`FREE_PREVIEW_KAIROS_MESSAGES`) |
| Model | `claude-sonnet-5` | `claude-sonnet-5` |
| Max tokens | 4096 (both the first and any follow-up tool-result call) | 1024 |
| Suggested-question chips | **None found.** Only placeholder text in the input box ("Ask about your roster, paste a schedule to import, or say 'suggest tonight's lineup.'") — no clickable chip UI exists anywhere in either chat component. | Same — placeholder text only, no chips. |

## 2. Tool-by-tool (coach assistant only — the player assistant has no tools)

| Tool | Reads | Returns | One real limitation |
|---|---|---|---|
| `query_team_stats` | **Real data.** `games`, `opponents`, `at_bats` (hitting mode, `confirmed_at` not null), `players` | A player's or team's batting/pitching line, a leaderboard (best/worst by OPS), or a record + batter lines vs. a named opponent | `opponent_name` must match via `ilike` against the `opponents` table — an opponent that was never formally created (a one-off game with only a free-text `opponent_name`, no `opponents` row) returns "no opponent found" even if games against them exist. |
| `propose_roster_import` | **No table read.** The model extracts names/jerseys/positions directly from pasted text in the conversation | A proposed player list, returned to the client for human confirmation; never writes | Accuracy depends entirely on the model reading messy pasted text correctly — there's no server-side validation that an extracted name is a real new player vs. a typo of an existing one. |
| `propose_schedule_import` | **No table read**, same pattern as above | A proposed season + game list for human confirmation; never writes | Same model-extraction risk; also assumes the pasted text is unambiguous about home/away. |
| `suggest_lineup` | **Real data.** `games`, `players`, `at_bats` (hitting, confirmed), optionally `opponent_players.throwing_hand` for the `pitcher_hand_filter` split | A suggested batting order, optionally split by opposing pitcher handedness | The handedness split depends on `at_bats.opponent_pitcher_id` being populated — in every game I checked across this database (demo team and Lions), this column is `null`. The split silently has nothing to filter on for any team that hasn't been populating it. |
| `create_single_game` | Writes directly to `games` (no propose/confirm step — a deliberate exception, per the tool's own comment, since a single game is easily reversible) | Confirmation that the game was created | Writes without a human confirmation step, unlike every other mutating tool here. |
| `get_zone_breakdown` | **Real data.** `at_bats` + `pitches` (zone_x/zone_y), via `computeZoneBattingLines`/`computeZoneWhiffLines` | Per strike-zone-cell AVG, swings, whiffs, split by pitch type, plus top 3 weak/strong zones with sample size and a confidence label | **Only reflects Full Mode games.** A player logged exclusively in Quick Mode (no pitch-by-pitch) returns zero pitches — a real, correct answer, but one that will read as "no data" to a coach who doesn't know the mode distinction exists. |
| `get_spray_tendencies` | **Real data.** `at_bats.field_x/field_y` (hitting mode, confirmed), `players.batting_hand` | Pull/middle/opposite-field share per hitter, sample size, confidence label | A switch hitter or a player with no recorded `batting_hand` gets a raw left/middle/right split with **no pull/oppo label at all** — by design, not a bug, but easy to misread as the tool failing. |
| `get_team_zone_summary` | **Real data**, same tables as `get_zone_breakdown`, one pass for the whole roster | A compact per-hitter table: fastballs seen, fastball whiff rate, single weakest/strongest zone | Fastball-specific only — doesn't generalize to "who's worst against curveballs," which still requires the per-player `get_zone_breakdown` tool. |
| `switch_game_mode` | Writes directly to `games.logging_mode` (no confirm step) | Confirmation the mode was switched | The operator console only reads `logging_mode` once on load, not live — per the tool's own comment, the operator has to refresh the page to see the change take effect. |

**Tools that read real recorded data:** `query_team_stats`, `suggest_lineup`, `get_zone_breakdown`, `get_spray_tendencies`, `get_team_zone_summary` (5 of 9).
**Tools that generate/extract text with no database read:** `propose_roster_import`, `propose_schedule_import` (2 of 9).
**Tools that write without a confirm step:** `create_single_game`, `switch_game_mode` (2 of 9) — these don't "answer a question," they execute an action.

The player assistant has **no tools**; its entire "data" is a pre-computed text summary baked into the system prompt once per message (`buildPlayerSystemPrompt`), built from real `at_bats` (`computeBattingLines`), real zone data (`computeZoneBattingLines`/`computeZoneWhiffLines`), real `stolen_bases`, and a real spray-chart summary — all real data, just never re-queried mid-conversation the way the coach assistant's tools are.

## 3. Questions KAIROS can answer today

| Category | Answerable with real data now | Only partly | Not answerable | Tool |
|---|---|---|---|---|
| Lineup / batting order | Suggested batting order from real season at-bats | Handedness-specific lineup suggestions (the split exists in code but has no real data to filter on today) | — | `suggest_lineup` |
| Pitching / workload | Pitching line (IP/H/R/ER/BB/K) for a named pitcher | — | Pitch-count-based workload/rest recommendations — no tool reads `game_state.pitch_count_for_current_pitcher` or any historical pitch-count trend | `query_team_stats` |
| Spray and defensive positioning | Pull/middle/oppo tendencies per hitter or team | — | A defensive positioning *recommendation* (e.g. "shift him") — the tool reports the data, nothing in the system prompt or tools turns it into a positioning suggestion | `get_spray_tendencies` |
| Opponent scouting | Record vs. a named opponent + our batters' lines in those games | Only works if the opponent has a real `opponents` row (not just free-text `opponent_name` on a game) | Any data about the *opponent's own* players/tendencies — `query_team_stats` only ever returns **our own** batters' performance in those games, never anything about their roster | `query_team_stats` |
| Player development | Zone/pitch-type strengths and weaknesses with sample size | — | Drill/practice-plan generation — no tool or prompt instruction turns a weak zone into a specific drill recommendation | `get_zone_breakdown`, `get_team_zone_summary` |
| In-game decisions | Switch a game's logging mode | — | Any real-time in-game tactical suggestion (e.g. "who should pinch-hit here," "should we bunt") — no tool reads live `game_state` (runners, outs, count) at all | `switch_game_mode` |
| Post-game recap | A player's or team's final batting/pitching line for a specific game can be derived from `query_team_stats`' player-line output, if asked | A narrative "how did the game go" recap — no tool assembles a single game's full story (both teams, key plays) in one call | — | `query_team_stats` (indirect) |

## 4. 10 example coach questions

| # | Question | Data used | What it answers | Confidence |
|---|---|---|---|---|
| 1 | "What's Jordan Blake's batting average this season?" | `query_team_stats` → real `at_bats` | A real, computed AVG | High |
| 2 | "Who's struggling the most right now?" | `query_team_stats`, `rank_direction: worst` → real `at_bats`, OPS-ranked | A real worst-by-OPS leaderboard (0-AB players excluded) | High |
| 3 | "How have we done against the Foxes?" | `query_team_stats` with `opponent_name` → real `games`/`opponents`/`at_bats` | Real W-L record + our batters' lines in those games only | High |
| 4 | "Where is Derek Foster weak in the zone?" | `get_zone_breakdown` → real `pitches`/`at_bats` | Real weak/strong zones with sample size — **only if that player has Full Mode games**; otherwise a correct "zero pitches" answer | High (uncertain for a Quick-Mode-only player — would need to check that specific player's games first) |
| 5 | "Does Alex pull the ball?" | `get_spray_tendencies` → real `field_x`/`batting_hand` | A real pull/middle/oppo split, or an honest "no pull/oppo label" if hand is unknown/switch | High |
| 6 | "Suggest tonight's lineup against a lefty." | `suggest_lineup` with `pitcher_hand_filter: left` | A lineup from real at-bats — **but uncertain whether the handedness split actually changes anything**, since `opponent_pitcher_id` was null everywhere I checked | Uncertain — confirmed the code path exists and the filter logic runs, not confirmed it has real data to act on for any specific team |
| 7 | "Who on our team struggles most against fastballs?" | `get_team_zone_summary` → real `pitches`/`at_bats`, one pass | A real fastball-whiff-rate comparison across the roster | High |
| 8 | "Switch this game to full pitch tracking." | `switch_game_mode` → writes `games.logging_mode` directly | Confirmation only — doesn't itself change what the operator screen shows until that screen is reloaded | High |
| 9 | "Should Mike bunt here with a runner on first and one out?" | **No tool applies** | KAIROS would answer from general baseball knowledge, not this specific game's live state (no tool reads `game_state`) | High confidence this is **not** backed by real-time data, even though the model may still produce a plausible-sounding answer |
| 10 | "What should Carlos work on this week?" | `get_zone_breakdown` (if the model chooses to call it) | A real zone-based weakness, if the model calls the right tool; no dedicated "development plan" tool exists, so the drill/plan part of the answer (if any) is generated, not data-backed | Uncertain — depends on whether the model calls a tool at all for this phrasing; the system prompt doesn't force it the way it does for stats questions |

## 5. Known weaknesses

- **Quick Mode rows with null `hit_type`:** confirmed directly from real data earlier in this project's work — every Quick Mode at-bat has `hit_type: null`. `get_zone_breakdown`/`get_team_zone_summary` don't depend on `hit_type`, but any future tool that did would silently exclude every Quick Mode game.
- **Error handling is inconsistent between the two assistants.** The player assistant's `askPlayerKairos` wraps its whole body in `try/catch` and returns a structured `{ok: false}` result. **The coach assistant's `askKairos` has no top-level try/catch** — a thrown error (a failed Supabase query inside a tool executor, for example) propagates as an unhandled Server Action error rather than a graceful in-chat message.
- **Opponent at-bats are stored with `player_id: null`.** This is by design (Sprint 3's own documented decision — an opposing batter is never a row in our `players` table), but it means no coach-side tool can ever answer "how did [opponent's named player] do against us," only aggregate opponent-side numbers.
- **Small samples are labeled, not hidden.** `get_zone_breakdown`/`get_spray_tendencies`/`get_team_zone_summary` all return an explicit confidence label (low/medium/high) based on sample size rather than suppressing a low-sample answer — correct behavior, but it depends on the model actually surfacing that label to the coach rather than stating a 2-pitch "weak zone" with false confidence.
- **Hallucination risk is highest exactly where no tool exists**: in-game tactical questions (bunt/steal/pitching-change decisions), drill/practice recommendations, and anything about the opponent's own personnel. The system prompt instructs the model to always call a tool for stats questions, but nothing stops it from answering a no-tool-applies question in confident prose anyway.
- **Cost per question:** `claude-sonnet-5`, up to two calls per coach question (tool-use round-trip) at 4096 max output tokens each, with a cache breakpoint on the system prompt + the full `KAIROS_TOOLS` array (the tools array never changes at runtime, so this breakpoint is reusable indefinitely across every coach, every team, every question). The player assistant is a single call at 1024 max tokens, with its own per-message system-prompt cache breakpoint. I did not find a per-call dollar-cost constant anywhere in the code — only token-usage reporting (`usage.inputTokens`/`outputTokens`/`cacheReadInputTokens` etc., surfaced in `KairosResponse.usage` but not converted to a price anywhere I found).
- **Language: English only.** I found no Spanish-language instruction, translation step, or locale handling anywhere in either system prompt or either chat UI, despite this project's own real scorekeeping data (confirmed elsewhere in this project) using Spanish abbreviations. If a coach asks KAIROS a question in Spanish, there is no code-level guarantee of a Spanish answer — this depends entirely on the model's own unprompted behavior, which this audit did not test (it would require sending a real message, not reading code).

## 6. KAIROS vs. GameChanger — based only on what this code does

Per the instruction, this section is based only on what I can see in the code, not on any claim about what GameChanger's Insights tab does or doesn't do (I did not research GameChanger).

Things this code demonstrably does that are **not just a canned stat lookup**:
- Answers in natural language, synthesized from a real multi-table query at request time (`query_team_stats`, `get_zone_breakdown`, `get_spray_tendencies`), rather than only rendering a fixed dashboard layout.
- Takes pasted, unstructured text (a roster list, a schedule) in any format and extracts structured data from it (`propose_roster_import`/`propose_schedule_import`) — this is free-text understanding, not a stats feature at all.
- Lets a coach change app state via conversation (`create_single_game`, `switch_game_mode`) rather than only reading data.

I'm not able to say, from code alone, whether any of this is something GameChanger's own Insights/Lineup Recommendations/Situational Stats tabs can or can't do — that would require looking at GameChanger itself, which this audit was explicitly told not to do.

---

*Audit method: direct reading of `src/lib/kairos/tools.ts`, `src/app/coach/kairos-actions.ts`, `src/app/player/clubhouse/kairos-actions.ts`, `src/app/coach/kairos-widget.tsx`, `src/app/coach/kairos-chat.tsx`, `src/app/player/clubhouse/pro/kairos-widget.tsx`, `src/app/player/clubhouse/pro/kairos-chat.tsx`, plus grep searches across the repo for chip/suggested-question UI and Spanish-language handling. No code was run beyond static search; no database rows were read or changed. Anything not directly confirmed in these files is marked "uncertain" above rather than asserted.*
