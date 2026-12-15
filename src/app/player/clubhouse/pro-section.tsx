import type { GameType, FieldCalibrationPoints, AtBatResult, PitchType, PitchOutcome, SacrificeType } from "@/lib/supabase/types";
import type { ZoneBattingLine, AtBatWithZone, SprayDot } from "@/lib/heat-map";
import type { PressureSplits, CountState } from "@/lib/count-stats";
import type { BattingLine } from "@/lib/stats";
import type { SituationalRow } from "@/lib/situational-stats";
import type { StreakStatus } from "@/lib/streaks";
import type { HeadToHeadEntry } from "@/lib/head-to-head";
import type { Milestone } from "@/lib/milestones";
import { StrikeZoneHeatmap } from "@/app/coach/players/[id]/strike-zone-heatmap";
import { ZoneAnalyticsRow } from "@/app/coach/players/[id]/zone-analytics-row";
import { KeyInsights } from "@/app/coach/players/[id]/key-insights";
import { PlayerSprayChart } from "./pro/player-spray-chart";
import { FreePreviewSprayChart } from "./pro/free-preview-spray-chart";
import { FreePreviewBanner } from "./pro/free-preview-banner";
import { HitterExtendedStats } from "@/app/coach/players/[id]/hitter-extended-stats";
import { PressurePerformance } from "./pro/pressure-performance";
import { WalkupSongSelector } from "./pro/walkup-song-selector";
import { CheckoutButton } from "./pro/checkout-button";
import { PromoCodeForm } from "./pro/promo-code-form";
import { WhatYouGet } from "./pro/what-you-get";
import { KairosWidget } from "./pro/kairos-widget";
import { InitialAssessment } from "./pro/initial-assessment";
import { SituationalStats } from "./pro/situational-stats";
import { HotColdStreak } from "./pro/hot-cold-streak";
import { HeadToHead } from "./pro/head-to-head";
import { SeasonTrendChart, type TrendPoint } from "./pro/season-trend-chart";
import { Milestones } from "./pro/milestones";
import { DataLoadError } from "@/components/data-load-error";

interface ZonePitch {
  swing: boolean | null;
  outcome: PitchOutcome;
  zone_x: number | null;
  zone_y: number | null;
  pitch_type: PitchType | null;
}

// Clubhouse Pro batch: everything below reuses the exact coach-route
// analytics components as-is (imported cross-route -- they're plain,
// coach-agnostic modules/components, see the Sprint 6 plan's own
// research), fed this player's own data instead of a coach-viewed
// player's. Only pitching-side content (the player's own pitching heat
// maps) is out of scope this sprint -- see the plan's RLS gap note --
// so battingAtBats/pitches here are always the player's hitting-side
// data.
export function ProSection({
  unlocked,
  freePreviewActive,
  playerId,
  battingAvgZoneLines,
  battingZoneAtBats,
  pitches,
  pitchesLoadError = false,
  insights,
  sprayDots,
  playerGames,
  fieldCalibration,
  fieldCalibration3d = null,
  playerName,
  hitterCountAtBats,
  hitterPitchTypeAtBats,
  pressureSplits,
  kairosAssessment,
  situationalRows,
  last5Line,
  last10Line,
  currentStreak,
  streakBadge,
  headToHeadEntries,
  trendPoints,
  milestones,
}: {
  unlocked: boolean;
  // Free preview batch: whether src/lib/free-preview.ts's
  // isFreePreviewActive() is currently true -- only meaningful when
  // !unlocked (a Pro player's view never changes because of it).
  freePreviewActive: boolean;
  playerId: string;
  battingAvgZoneLines: ZoneBattingLine[];
  battingZoneAtBats: (AtBatWithZone & { gameType: GameType })[];
  pitches: ZonePitch[];
  // Data-reliability batch: true only when the page's own chunked pitches
  // fetch threw, not when this player genuinely has zero pitches logged.
  pitchesLoadError?: boolean;
  insights: string[];
  sprayDots: (SprayDot & { gameType: GameType; gameId: string })[];
  playerGames: { id: string; gameDate: string; opponentName: string }[];
  fieldCalibration: FieldCalibrationPoints | null;
  // Spray-chart 3D alignment fix: see player-spray-chart.tsx's own comment.
  fieldCalibration3d?: FieldCalibrationPoints | null;
  playerName?: string;
  hitterCountAtBats: { result: AtBatResult; finalCount: CountState | null; sacrificeType: SacrificeType | null }[];
  hitterPitchTypeAtBats: { result: AtBatResult; pitchType: PitchType | null; sacrificeType: SacrificeType | null }[];
  pressureSplits: PressureSplits;
  kairosAssessment: string;
  situationalRows: SituationalRow[];
  last5Line: BattingLine | null;
  last10Line: BattingLine | null;
  currentStreak: number;
  streakBadge: StreakStatus;
  headToHeadEntries: HeadToHeadEntry[];
  trendPoints: TrendPoint[];
  milestones: Milestone[];
}) {
  if (!unlocked) {
    const teaser = insights[0] ?? "";
    // First sentence only, cut off mid-thought per spec ("...").
    const cutoff = teaser.split(/(?<=[.!?])\s/)[0] ?? teaser;

    return (
      <div className="flex flex-col gap-4">
        {freePreviewActive && <FreePreviewBanner />}

        {freePreviewActive && (
          <section className="glossy rounded-lg border border-border bg-surface p-5">
            <h2 className="font-heading text-lg font-semibold uppercase tracking-wide text-white">Spray Chart</h2>
            <p className="mt-1 text-xs text-foreground/50">Free preview -- 2D dots only. Unlock Pro for 3D trajectories and heat maps.</p>
            <div className="mt-3">
              <FreePreviewSprayChart dots={sprayDots} games={playerGames} fieldCalibration={fieldCalibration} />
            </div>
          </section>
        )}

        {freePreviewActive && (
          <section className="glossy rounded-lg border-l-4 p-3" style={{ background: "#0A1F0D", borderLeft: "4px solid #2ECC71" }}>
            <h2 className="font-heading text-base font-bold" style={{ color: "#F0C060" }}>
              KAIROS -- Free Preview
            </h2>
            <div className="mt-1.5">
              <KairosWidget playerId={playerId} source="free_preview" />
            </div>
          </section>
        )}

        <section id="clubhouse-pro" className="glossy rounded-lg border border-accent-gold/30 bg-surface p-5">
          <h2 className="font-heading text-lg font-semibold uppercase tracking-wide text-accent-gold">Clubhouse Pro</h2>

          <div className="relative mt-4 overflow-hidden rounded-md">
            <div className="pointer-events-none select-none blur-sm" aria-hidden="true">
              <BlurredMapsPlaceholder />
            </div>
            <div className="absolute inset-0 bg-gradient-to-b from-transparent to-background/95" />
          </div>

          {cutoff && (
            <p className="mt-4 text-sm italic text-white/80">
              &ldquo;{cutoff}&hellip;&rdquo;
            </p>
          )}

          <WhatYouGet />

          <div className="mt-6 flex flex-col items-center gap-4">
            <CheckoutButton />
            <PromoCodeForm />
          </div>
        </section>
      </div>
    );
  }

  return (
    <>
      {pitchesLoadError ? (
        <DataLoadError label="Couldn't load pitch data for the heat maps. Try again." />
      ) : (
        <>
          <StrikeZoneHeatmap battingAtBats={battingZoneAtBats} pitchingAtBats={[]} hasPitchingData={false} />

          <ZoneAnalyticsRow battingAvgLines={battingAvgZoneLines} whiffPitches={pitches} locationPitches={pitches} perspective="batter" />

          <KeyInsights insights={insights} />
        </>
      )}

      <PlayerSprayChart dots={sprayDots} fieldCalibration={fieldCalibration} fieldCalibration3d={fieldCalibration3d} playerName={playerName} />

      <section className="glossy rounded-lg border border-border bg-surface p-5">
        <h2 className="font-heading text-lg font-semibold uppercase tracking-wide text-white">Splits &amp; Extras</h2>
        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <PressurePerformance splits={pressureSplits} />
          <WalkupSongSelector />
        </div>
      </section>

      {!pitchesLoadError && (
        <HitterExtendedStats countAtBats={hitterCountAtBats} pitchTypeAtBats={hitterPitchTypeAtBats} pitches={pitches} />
      )}

      <SituationalStats rows={situationalRows} />

      <HotColdStreak
        status={streakBadge}
        last5={last5Line ? { avg: last5Line.avg, h: last5Line.h, ab: last5Line.ab } : null}
        last10={last10Line ? { avg: last10Line.avg } : null}
        currentStreak={currentStreak}
      />

      <HeadToHead entries={headToHeadEntries} />

      <SeasonTrendChart points={trendPoints} />

      <Milestones milestones={milestones} />

      <InitialAssessment text={kairosAssessment} />

      <KairosWidget playerId={playerId} />
    </>
  );
}

function BlurredMapsPlaceholder() {
  return (
    <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-3">
      {[0, 1, 2].map((i) => (
        <div key={i} className="mx-auto grid w-full max-w-[180px] grid-cols-3 grid-rows-3 gap-1 rounded-md border-2 border-border bg-background p-1">
          {Array.from({ length: 9 }).map((_, j) => (
            <div key={j} className="aspect-square rounded" style={{ backgroundColor: "#2ECC71" }} />
          ))}
        </div>
      ))}
    </div>
  );
}
