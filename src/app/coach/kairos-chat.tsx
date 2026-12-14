"use client";

import { useEffect, useRef, useState } from "react";
import {
  askKairos,
  confirmKairosRosterImport,
  confirmKairosScheduleImport,
  confirmKairosGameCreate,
  confirmKairosGameModeSwitch,
  type KairosMessage,
  type PendingRosterPlayer,
  type PendingScheduleGame,
  type PendingGameCreate,
  type PendingGameModeSwitch,
} from "./kairos-actions";
import { useSpeechRecognition } from "@/lib/kairos/use-speech-recognition";

// KAIROS fixes batch, Fix 1: team-scoped (not a single global key) so
// switching teams -- or two coaches on the same browser profile -- never
// mixes conversations. "Last 20 exchanges" (spec) = 40 messages (user+
// assistant pairs) kept for context/localStorage; the panel itself only
// ever *shows* the last 5 exchanges (10 messages) per the panel-design
// spec -- two different numbers for two different reasons, not a mismatch.
const storageKey = (teamId: string) => `kairos_history_${teamId}`;
const MAX_STORED_MESSAGES = 40;
const MAX_SHOWN_MESSAGES = 10;

function loadMessages(teamId: string): KairosMessage[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(storageKey(teamId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveMessages(teamId: string, messages: KairosMessage[]) {
  try {
    window.localStorage.setItem(storageKey(teamId), JSON.stringify(messages));
  } catch {
    // Private browsing / storage disabled -- conversation just won't
    // persist across a reload, not worth surfacing as an error.
  }
}

// Panel-height batch: "dashboard" is the new default inline-panel sizing
// (~120px total including the widget's own header, per spec) --
// "modal" is the existing floating-baseball slide-up, unchanged, still
// the fuller view. Replaces the old boolean `compact` prop (which only
// ever meant "this is the modal") with a named variant now that there
// are two genuinely different compact treatments, not one.
export function KairosChat({ teamId, variant = "dashboard" }: { teamId: string; variant?: "dashboard" | "modal" }) {
  const [messages, setMessages] = useState<KairosMessage[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingRoster, setPendingRoster] = useState<PendingRosterPlayer[] | null>(null);
  const [pendingSchedule, setPendingSchedule] = useState<{ seasonName: string; seasonYear: number; games: PendingScheduleGame[] } | null>(null);
  // Hardening batch: same propose-then-confirm pattern as pendingRoster/
  // pendingSchedule above, for the two tools that used to write directly.
  const [pendingGameCreate, setPendingGameCreate] = useState<PendingGameCreate | null>(null);
  const [pendingGameModeSwitch, setPendingGameModeSwitch] = useState<PendingGameModeSwitch | null>(null);
  const [importDone, setImportDone] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMessages(loadMessages(teamId));
  }, [teamId]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, pendingRoster, pendingSchedule, pendingGameCreate, pendingGameModeSwitch]);

  const { supported: voiceSupported, listening, start: startListening, stop: stopListening } = useSpeechRecognition((transcript) => {
    setInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
  });

  async function send(text: string) {
    const trimmed = text.trim();
    if (!trimmed || loading) return;
    setInput("");
    setError(null);
    setPendingRoster(null);
    setPendingSchedule(null);
    setPendingGameCreate(null);
    setPendingGameModeSwitch(null);
    setImportDone(null);
    const historyForRequest = messages;
    const withUser = [...messages, { role: "user" as const, content: trimmed }];
    setMessages(withUser);
    setLoading(true);
    try {
      const res = await askKairos(historyForRequest, trimmed);
      const updated = [...withUser, { role: "assistant" as const, content: res.text }].slice(-MAX_STORED_MESSAGES);
      setMessages(updated);
      saveMessages(teamId, updated);
      if (res.pendingRosterImport) setPendingRoster(res.pendingRosterImport);
      if (res.pendingScheduleImport) setPendingSchedule(res.pendingScheduleImport);
      if (res.pendingGameCreate) setPendingGameCreate(res.pendingGameCreate);
      if (res.pendingGameModeSwitch) setPendingGameModeSwitch(res.pendingGameModeSwitch);
    } catch (err) {
      setError(err instanceof Error ? err.message : "KAIROS couldn't respond -- check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirmRoster() {
    if (!pendingRoster) return;
    const toAdd = pendingRoster.filter((p) => !p.alreadyExists);
    setLoading(true);
    try {
      await confirmKairosRosterImport(toAdd);
      setImportDone(`Added ${toAdd.length} player${toAdd.length === 1 ? "" : "s"} to your roster.`);
      setPendingRoster(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add players -- try again?");
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirmSchedule() {
    if (!pendingSchedule) return;
    setLoading(true);
    try {
      await confirmKairosScheduleImport(pendingSchedule);
      setImportDone(`Added ${pendingSchedule.games.length} games to ${pendingSchedule.seasonName}.`);
      setPendingSchedule(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add the schedule -- try again?");
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirmGameCreate() {
    if (!pendingGameCreate) return;
    setLoading(true);
    try {
      await confirmKairosGameCreate(pendingGameCreate);
      setImportDone(`Created the game vs. ${pendingGameCreate.opponent_name}.`);
      setPendingGameCreate(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create the game -- try again?");
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirmGameModeSwitch() {
    if (!pendingGameModeSwitch) return;
    setLoading(true);
    try {
      await confirmKairosGameModeSwitch({ game_id: pendingGameModeSwitch.game_id, new_mode: pendingGameModeSwitch.new_mode });
      setImportDone(`Switched the game vs. ${pendingGameModeSwitch.opponent_name ?? "that opponent"} to ${pendingGameModeSwitch.new_mode} mode.`);
      setPendingGameModeSwitch(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to switch the logging mode -- try again?");
    } finally {
      setLoading(false);
    }
  }

  function clearHistory() {
    setMessages([]);
    saveMessages(teamId, []);
  }

  const shown = messages.slice(-MAX_SHOWN_MESSAGES);

  const isDashboard = variant === "dashboard";

  return (
    <div className="flex flex-col">
      {messages.length > 0 && (
        <div className="mb-0.5 flex justify-end">
          <button type="button" onClick={clearHistory} className="text-[9px] uppercase tracking-wide text-[#5A7A64] hover:text-[#9FCBAC]">
            Clear history
          </button>
        </div>
      )}
      {/* Panel-height batch: "dashboard" caps the viewport at a fixed
          height (not vh-relative like the modal, which should track the
          viewport) so the panel itself never grows past spec regardless
          of how much history is loaded. Five-fixes batch, Fix 1: the
          previous 64px cap read as too cramped in practice -- doubled to
          140px, still a hard cap (not open-ended growth), input stays
          pinned below it. shown.length is unchanged (still the last
          MAX_SHOWN_MESSAGES), only the visible window's height changed. */}
      <div
        ref={scrollRef}
        // AI-coach modal fix: `overflow-y-auto` alone left the browser free
        // to treat the X axis as scrollable too (per spec, when one axis is
        // non-"visible" the other's "visible" computes to "auto") -- this
        // container's content was consistently ~46px wider than it (a
        // flex row's default min-width:auto lets a wide child push its
        // row past the column's own width), and the scroll-to-bottom
        // effect below (scrollTo({top, behavior:'smooth'})) left scrollLeft
        // pinned at that same ~46px max instead of 0, clipping the first
        // ~46px of every line in the modal variant specifically (the
        // dashboard variant's shorter lines rarely got wide enough to
        // trigger it, which is why this read as modal-only). `min-w-0`
        // keeps a message row from ever forcing the column wider than its
        // own max-w-[80%] children need, and `overflow-x-hidden` removes
        // the X scrollbar entirely as a hard backstop -- there is nothing
        // in here that should ever need to scroll sideways.
        className={`flex min-w-0 flex-col gap-1.5 overflow-y-auto overflow-x-hidden ${isDashboard ? "max-h-[140px]" : "max-h-[40vh]"}`}
      >
        {shown.length === 0 && !loading && (
          <p className="px-1 py-1 text-xs text-[#9FCBAC]">
            {isDashboard ? "Ask KAIROS anything…" : "Ask about your roster, paste a schedule to import, or say “suggest tonight’s lineup.”"}
          </p>
        )}
        {shown.map((m, i) => (
          <div key={i} className={`flex min-w-0 ${m.role === "user" ? "justify-end" : "justify-start"}`}>
            <div
              className={`max-w-[80%] min-w-0 whitespace-pre-wrap break-words rounded-lg text-sm ${isDashboard ? "px-2 py-1" : "px-3 py-2"} ${
                m.role === "user" ? "bg-[#0F2A17] text-[#C8F0D5]" : "border-l-2 border-l-accent-green bg-[#0D2412] text-[#DCF5E4]"
              }`}
            >
              {m.content}
            </div>
          </div>
        ))}
        {loading && (
          <div className="flex min-w-0 justify-start">
            <div className="rounded-lg border-l-2 border-l-accent-green bg-[#0D2412] px-3 py-2 text-sm text-[#9FCBAC]">KAIROS is thinking…</div>
          </div>
        )}
      </div>

      {pendingRoster && (
        <div className="mt-3 rounded-md border border-accent-green/40 bg-[#0D2412] p-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-accent-green">Import roster</p>
          <ul className="mt-2 flex flex-col gap-1 text-xs">
            {pendingRoster.map((p, i) => (
              <li key={i} className={`flex items-center justify-between rounded px-2 py-1 ${p.alreadyExists ? "bg-accent-amber/10" : "bg-black/20"}`}>
                <span className="text-white">
                  #{p.jersey_number ?? "—"} {p.name} {p.position ? `(${p.position})` : ""}
                </span>
                {p.alreadyExists && <span className="text-accent-amber">already in roster — skipping</span>}
              </li>
            ))}
          </ul>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={handleConfirmRoster}
              disabled={loading}
              className="rounded-full bg-accent-green px-4 py-1.5 text-xs font-semibold text-background disabled:opacity-50"
            >
              Add {pendingRoster.filter((p) => !p.alreadyExists).length} player{pendingRoster.filter((p) => !p.alreadyExists).length === 1 ? "" : "s"}
            </button>
            <button type="button" onClick={() => setPendingRoster(null)} className="text-xs text-[#9FCBAC] hover:text-white">
              Cancel
            </button>
          </div>
        </div>
      )}

      {pendingSchedule && (
        <div className="mt-3 rounded-md border border-accent-green/40 bg-[#0D2412] p-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-accent-green">
            Import schedule — {pendingSchedule.seasonName}
          </p>
          <ul className="mt-2 flex max-h-40 flex-col gap-1 overflow-y-auto text-xs">
            {pendingSchedule.games.map((g, i) => (
              <li key={i} className="flex items-center justify-between rounded bg-black/20 px-2 py-1 text-white">
                <span>
                  {g.date} {g.time !== "TBD" ? `· ${g.time}` : ""} vs {g.opponent_name}
                </span>
                <span className="capitalize text-[#9FCBAC]">{g.home_away}</span>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={handleConfirmSchedule}
              disabled={loading}
              className="rounded-full bg-accent-green px-4 py-1.5 text-xs font-semibold text-background disabled:opacity-50"
            >
              Add {pendingSchedule.games.length} games
            </button>
            <button type="button" onClick={() => setPendingSchedule(null)} className="text-xs text-[#9FCBAC] hover:text-white">
              Cancel
            </button>
          </div>
        </div>
      )}

      {pendingGameCreate && (
        <div className="mt-3 rounded-md border border-accent-green/40 bg-[#0D2412] p-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-accent-green">Create game</p>
          <p className="mt-2 rounded bg-black/20 px-2 py-1 text-xs text-white">
            {pendingGameCreate.date} {pendingGameCreate.time !== "TBD" ? `· ${pendingGameCreate.time}` : ""} vs {pendingGameCreate.opponent_name} —{" "}
            <span className="capitalize text-[#9FCBAC]">{pendingGameCreate.home_away}</span>, <span className="capitalize text-[#9FCBAC]">{pendingGameCreate.game_type}</span>
          </p>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={handleConfirmGameCreate}
              disabled={loading}
              className="rounded-full bg-accent-green px-4 py-1.5 text-xs font-semibold text-background disabled:opacity-50"
            >
              Create game
            </button>
            <button type="button" onClick={() => setPendingGameCreate(null)} className="text-xs text-[#9FCBAC] hover:text-white">
              Cancel
            </button>
          </div>
        </div>
      )}

      {pendingGameModeSwitch && (
        <div className="mt-3 rounded-md border border-accent-green/40 bg-[#0D2412] p-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-accent-green">Switch logging mode</p>
          <p className="mt-2 rounded bg-black/20 px-2 py-1 text-xs text-white">
            vs {pendingGameModeSwitch.opponent_name ?? "unknown opponent"}: {pendingGameModeSwitch.current_mode ?? "?"} → {pendingGameModeSwitch.new_mode}
          </p>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={handleConfirmGameModeSwitch}
              disabled={loading}
              className="rounded-full bg-accent-green px-4 py-1.5 text-xs font-semibold text-background disabled:opacity-50"
            >
              Switch mode
            </button>
            <button type="button" onClick={() => setPendingGameModeSwitch(null)} className="text-xs text-[#9FCBAC] hover:text-white">
              Cancel
            </button>
          </div>
        </div>
      )}

      {importDone && <p className="mt-2 text-xs text-accent-green">{importDone}</p>}
      {error && <p className="mt-2 text-xs text-accent-red">{error}</p>}

      <div className={`${isDashboard ? "mt-1.5" : "mt-3"} flex min-w-0 flex-col gap-2 sm:flex-row`}>
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(input);
            }
          }}
          placeholder="Ask Kairos anything about your team..."
          rows={variant === "modal" ? 2 : 1}
          // AI-coach modal fix (actual root cause): a <textarea> with no
          // min-width keeps its own historical default intrinsic content
          // width (akin to its cols attribute, ~20 characters) as a flex
          // item's floor, regardless of w-full -- at the modal's ~404px
          // content width that alone forced this row (and the overflow-y-
          // auto ancestors stacked above it, all the way up through
          // kairos-widget.tsx's own wrapper) about 46px wider than
          // available, which is what was actually clipping the left edge
          // of the reply text above it, not anything about the message
          // bubbles themselves. min-w-0 lets w-full's intended shrink
          // actually take effect.
          className={`w-full min-w-0 resize-none rounded-md border border-[#1A3D28] bg-[#06150A] text-sm text-white outline-none placeholder:text-[#5A7A64] focus:border-accent-green ${
            isDashboard ? "px-2 py-1.5" : "px-3 py-2"
          }`}
        />
        <div className="flex gap-2">
          {voiceSupported && (
            <button
              type="button"
              onClick={() => (listening ? stopListening() : startListening())}
              title="Voice input"
              className={`flex min-h-[40px] min-w-[40px] items-center justify-center rounded-full border text-lg transition ${
                listening ? "animate-pulse border-accent-red bg-accent-red/20 text-accent-red" : "border-accent-green/50 text-accent-green hover:bg-accent-green/10"
              }`}
            >
              🎤
            </button>
          )}
          <button
            type="button"
            onClick={() => void send(input)}
            disabled={loading || !input.trim()}
            // AI-coach modal fix: shrink-0 here was the real, final piece of
            // the overflow -- at the modal's own ~404px content width (not
            // narrow enough to drop into flex-col, since sm:flex-row keys
            // off the viewport, not this container), this button's own
            // intrinsic width plus the mic button and the textarea's
            // minimum simply didn't fit, and shrink-0 was what turned that
            // from "a bit tight" into genuine overflow every ancestor up to
            // kairos-widget.tsx's modal wrapper inherited. Letting it
            // shrink (its text still wraps/truncates only in the extreme
            // case; in practice there's always enough room once it's
            // allowed to give up a few px of padding first) is what
            // actually closes the gap.
            className="min-h-[40px] shrink rounded-full bg-accent-green px-5 text-sm font-semibold text-background transition hover:bg-accent-green/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Ask Kairos →
          </button>
        </div>
      </div>
    </div>
  );
}
