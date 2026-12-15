"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { DOT_RESULT_COLOR, dotResultCategory, LINE_HIT_CATEGORY_COLOR, type SprayDot } from "@/lib/heat-map";
import { fitHomography, applyHomography, type Homography } from "@/lib/field-transform";
import type { FieldCalibrationPoints, GameType, SacrificeType } from "@/lib/supabase/types";
import { formatGameDate } from "@/lib/dates";

type Dot = SprayDot & { gameType: GameType };
type HitTypeFilter = "all" | "groundball" | "linedrive" | "flyball";
type GameTypeFilter = "all" | "season" | "playoff";
type View = "2d" | "3d";

const HIT_TYPE_FILTERS: { value: HitTypeFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "groundball", label: "Ground balls" },
  { value: "linedrive", label: "Line drives" },
  { value: "flyball", label: "Fly balls" },
];

// field-3d.png's own native size (1672x941, confirmed via the PNG header)
// is NOT square -- the calibration tool (calibrate-field/calibration-tool.tsx)
// measures its 7 anchor points against a plain <img> at that native ratio,
// no crop. Forcing this image into an aspect-square box (the bug this
// batch fixes) crops roughly 44% of its width via background-size:cover,
// which shifts every calibrated landmark away from where the overlay SVG's
// 0-100 viewBox actually lands it. field-2d.png IS natively square
// (1254x1254), so its own aspect-square box was never wrong -- only the
// 3D tab needs this override. Both values are the image's real dimensions,
// not tunable style constants.
const FIELD_3D_ASPECT = "1672 / 941";

// Trajectory redesign v3: colors now split into two independent schemes
// that are never both consulted for the same dot --
//  - hit_type KNOWN (flyball/groundball/linedrive/popup): unchanged from
//    the v2 redesign, one parabola family colored by how the ball was hit.
//  - hit_type UNKNOWN (null, the ~95% case for Quick-Mode and backfilled
//    games) OR "bunt" (a named hit_type with no bespoke bucket, same as
//    before): colored by the at-bat's own RESULT instead, so a null
//    hit_type no longer collapses every ball into one flat gray-blue.
// A home run is still the one result that overrides hit_type entirely
// (unchanged precedent from lineHitCategory/heat-map.ts's own comment --
// "a home run always reads as the result, regardless of what hit_type
// got logged"), now recolored magenta per this batch's spec.
export type TrajectoryCategory =
  | "flyball"
  | "groundball"
  | "linedrive"
  | "popup"
  | "other"
  | "hr"
  | "single"
  | "double"
  | "triple"
  | "out"
  | "error"
  | "fcOrSac";

const TRAJECTORY_CATEGORY_ORDER: TrajectoryCategory[] = [
  "hr",
  "triple",
  "double",
  "single",
  "flyball",
  "linedrive",
  "groundball",
  "popup",
  "fcOrSac",
  "error",
  "out",
  "other",
];

const TRAJECTORY_CATEGORY_LABEL: Record<TrajectoryCategory, string> = {
  flyball: "Fly Ball",
  groundball: "Ground Ball",
  linedrive: "Line Drive",
  popup: "Pop Up",
  other: "Other",
  hr: "Home Run",
  single: "Single",
  double: "Double",
  triple: "Triple",
  out: "Out",
  error: "Error (ROE)",
  fcOrSac: "FC / Sacrifice",
};

interface TrajectoryStyle {
  color: string;
  durationMs: number;
  strokeWidth: number;
  peakPct: number; // peak height as a fraction of the home-to-landing distance
  overshootFactor: number; // extends the path's endpoint this fraction further past the real landing spot
  glow: string | undefined; // exact CSS filter value, or undefined for no glow
  starburst: boolean;
}

// peakPct for the hit-type-known bucket is a real "how was this hit"
// signal (ground ball low/skimming, line drive flat, fly ball high) --
// unchanged from v2. Every result-based bucket (hit_type unknown) gets
// the SAME "default medium arc" (0.25, matching the old popup height)
// per spec -- there's no hit_type to read a real trajectory shape from,
// so differing single/double/triple by height would be inventing data
// the schema doesn't have; only the COLOR differs by result.
const DEFAULT_MEDIUM_PEAK = 0.25;

const TRAJECTORY_STYLE: Record<TrajectoryCategory, TrajectoryStyle> = {
  groundball: { color: "#EF9F27", durationMs: 350, strokeWidth: 2.5, peakPct: 0.05, overshootFactor: 0, glow: "drop-shadow(0 0 3px #EF9F2766)", starburst: false },
  linedrive: { color: "#F0C060", durationMs: 300, strokeWidth: 3, peakPct: 0.15, overshootFactor: 0, glow: "drop-shadow(0 0 3px #F0C06066)", starburst: false },
  flyball: { color: "#2ECC71", durationMs: 800, strokeWidth: 3, peakPct: 0.45, overshootFactor: 0, glow: "drop-shadow(0 0 3px #2ECC7166)", starburst: false },
  popup: { color: LINE_HIT_CATEGORY_COLOR.popup, durationMs: 400, strokeWidth: 2, peakPct: 0.25, overshootFactor: 0, glow: "drop-shadow(0 0 3px #1A6B3C88)", starburst: false },
  other: { color: LINE_HIT_CATEGORY_COLOR.other, durationMs: 300, strokeWidth: 2, peakPct: 0.08, overshootFactor: 0, glow: undefined, starburst: false },
  hr: {
    color: "#FF2EC4",
    durationMs: 1200,
    strokeWidth: 4,
    peakPct: 0.7,
    overshootFactor: 0.15,
    glow: "drop-shadow(0 0 8px #FF2EC4)",
    starburst: true,
  },
  single: { color: "#22D3EE", durationMs: 400, strokeWidth: 2.5, peakPct: DEFAULT_MEDIUM_PEAK, overshootFactor: 0, glow: "drop-shadow(0 0 3px #22D3EE66)", starburst: false },
  double: { color: "#F0C060", durationMs: 400, strokeWidth: 2.5, peakPct: DEFAULT_MEDIUM_PEAK, overshootFactor: 0, glow: "drop-shadow(0 0 3px #F0C06066)", starburst: false },
  triple: { color: "#FF7A29", durationMs: 400, strokeWidth: 2.5, peakPct: DEFAULT_MEDIUM_PEAK, overshootFactor: 0, glow: "drop-shadow(0 0 3px #FF7A2966)", starburst: false },
  out: { color: "#78828E", durationMs: 350, strokeWidth: 1.5, peakPct: DEFAULT_MEDIUM_PEAK, overshootFactor: 0, glow: "drop-shadow(0 0 2px #78828E55)", starburst: false },
  error: { color: "#B45309", durationMs: 400, strokeWidth: 2.5, peakPct: DEFAULT_MEDIUM_PEAK, overshootFactor: 0, glow: "drop-shadow(0 0 3px #B4530966)", starburst: false },
  fcOrSac: { color: "#9AA5C4", durationMs: 350, strokeWidth: 2, peakPct: DEFAULT_MEDIUM_PEAK, overshootFactor: 0, glow: "drop-shadow(0 0 3px #9AA5C455)", starburst: false },
};

// Only "fc" and a sacrifice (sacrificeType set, logged on a flyout/bunt
// result per the fix-6/count-stats sacrifice-crediting mechanism -- see
// CLAUDE.md's RBI-crediting section) need their own soft-neutral bucket;
// every other ball in play that reached here (hit_type null or "bunt")
// is a plain out otherwise. ground_rule_double counts as a double
// everywhere else in this codebase (HIT_RESULTS, heat-map.ts) and does
// here too.
function trajectoryCategory(dot: Pick<SprayDot, "result" | "hitType"> & { sacrificeType?: SacrificeType | null }): TrajectoryCategory {
  if (dot.result === "hr") return "hr";
  if (dot.hitType === "flyball" || dot.hitType === "groundball" || dot.hitType === "linedrive" || dot.hitType === "popup") {
    return dot.hitType;
  }
  if (dot.hitType === "bunt") return "other";
  // hit_type is null from here on -- color by RESULT instead.
  if (dot.sacrificeType || dot.result === "fc") return "fcOrSac";
  if (dot.result === "error") return "error";
  if (dot.result === "single") return "single";
  if (dot.result === "double" || dot.result === "ground_rule_double") return "double";
  if (dot.result === "triple") return "triple";
  return "out"; // groundout/flyout/lineout/double_play
}

interface PathResult {
  d: string;
  endX: number;
  endY: number;
}

// The one shape every hit type now shares. overshootFactor (home run
// only) extends the endpoint beyond the real landing coordinate first,
// so the peak then sits centered over the whole dramatized flight --
// the ball/starburst animate to this extended point, while the detail
// panel on click still reports the real at-bat's own data regardless of
// where it's dramatized to land.
function parabolaPath(x1: number, y1: number, x2: number, y2: number, peakPct: number, overshootFactor: number): PathResult {
  const dist = Math.hypot(x2 - x1, y2 - y1) || 1;
  const dirX = (x2 - x1) / dist;
  const dirY = (y2 - y1) / dist;
  const endX = x2 + dirX * dist * overshootFactor;
  const endY = y2 + dirY * dist * overshootFactor;
  const midX = (x1 + endX) / 2;
  const midY = (y1 + endY) / 2 - dist * peakPct;
  return { d: `M ${x1},${y1} Q ${midX},${midY} ${endX},${endY}`, endX, endY };
}

const REQUIRED_ANCHOR_KEYS = ["home_plate", "first_base", "second_base", "third_base", "lf_wall", "cf_wall", "rf_wall"] as const;

// Both field_calibration rows (field_type '2d'/'3d') record the SAME 7
// real-world landmarks, just measured against two different images of
// the field (a top-down render vs. an elevated night photo) -- exactly
// the point-correspondence data a homography needs to remap a point from
// one image's space into the other's. field_x/field_y has only ever been
// recorded against the 2D image (see field-diagram.tsx's own comment),
// so every dot needs this remap before it means anything plotted against
// field-3d.png. Returns null when there's no 3D calibration yet (a team
// that calibrated tab 1 but never visited tab 2) -- callers fall back to
// plotting the raw, unremapped coordinate in that case, same as before
// this batch, rather than hiding the 3D view entirely.
function useFieldTransform(cal2d: FieldCalibrationPoints | null, cal3d: FieldCalibrationPoints | null): Homography | null {
  return useMemo(() => {
    if (!cal2d || !cal3d) return null;
    const from = REQUIRED_ANCHOR_KEYS.map((k) => cal2d[k]);
    const to = REQUIRED_ANCHOR_KEYS.map((k) => cal3d[k]);
    return fitHomography(from, to);
  }, [cal2d, cal3d]);
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(mq.matches);
    const handler = (e: MediaQueryListEvent) => setReduced(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);
  return reduced;
}

// Above this many dots on screen at once, the per-dot ghost trail (3 extra
// animated circles) and SMIL animateMotion are dropped in favor of a
// plain opacity fade -- "if it drops, simplify" per spec. A 150ms-staggered
// full animateMotion pass across 100+ dots (each with 3 ghost circles
// re-sampling the same path every frame) is the realistic 60fps ceiling
// on a mid-range phone; a flat opacity transition costs the compositor
// almost nothing in comparison, regardless of count.
const SIMPLIFY_ANIMATION_THRESHOLD = 60;

export function PlayerSprayChart({
  dots,
  fieldCalibration,
  fieldCalibration3d = null,
  playerName,
  allow3D = true,
}: {
  dots: Dot[];
  fieldCalibration: FieldCalibrationPoints | null;
  // Alignment fix: the SAME team's field_type='3d' calibration row (see
  // useFieldTransform above) -- optional and defaulted to null so every
  // existing caller that doesn't fetch it yet keeps compiling/working
  // exactly as before (3D view just falls back to the unremapped
  // coordinate, same as pre-fix behavior, rather than erroring).
  fieldCalibration3d?: FieldCalibrationPoints | null;
  // Tooltip batch: "batter" in the spec's tap/hover tooltip. Optional --
  // every caller of this component today renders one single player's own
  // chart, so this is always that one name; left undefined rather than
  // guessed if a future caller ever aggregates multiple batters.
  playerName?: string;
  // Free preview batch: the free preview is "dots only, no 3D, no heat
  // maps" per spec -- rather than fork this component, it just stops
  // offering the 2D/3D toggle and is held on "2d" when false.
  allow3D?: boolean;
}) {
  const [view, setView] = useState<View>("2d");
  const [hitTypeFilter, setHitTypeFilter] = useState<HitTypeFilter>("all");
  const [gameTypeFilter, setGameTypeFilter] = useState<GameTypeFilter>("all");
  const [selected, setSelected] = useState<Dot | null>(null);
  const [hovered, setHovered] = useState<Dot | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [replayToken, setReplayToken] = useState(0);
  const [hiddenCategories, setHiddenCategories] = useState<Set<TrajectoryCategory>>(new Set());
  const containerRef = useRef<HTMLDivElement>(null);
  const prefersReducedMotion = usePrefersReducedMotion();
  const transform3d = useFieldTransform(fieldCalibration, fieldCalibration3d);

  const filtered = useMemo(
    () =>
      dots.filter((d) => {
        if (hitTypeFilter !== "all" && d.hitType !== hitTypeFilter) return false;
        if (gameTypeFilter !== "all" && d.gameType !== gameTypeFilter) return false;
        return true;
      }),
    [dots, hitTypeFilter, gameTypeFilter]
  );

  const breakdown = useMemo(() => {
    const counts = new Map<TrajectoryCategory, number>();
    for (const d of filtered) {
      const cat = trajectoryCategory(d);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    const total = filtered.length;
    return TRAJECTORY_CATEGORY_ORDER.map((cat) => ({
      category: cat,
      count: counts.get(cat) ?? 0,
      pct: total > 0 ? ((counts.get(cat) ?? 0) / total) * 100 : 0,
    })).filter((row) => row.count > 0);
  }, [filtered]);

  const visibleIn3d = useMemo(() => filtered.filter((d) => !hiddenCategories.has(trajectoryCategory(d))), [filtered, hiddenCategories]);
  const simplifyAnimation = prefersReducedMotion || visibleIn3d.length > SIMPLIFY_ANIMATION_THRESHOLD;

  useEffect(() => {
    if (prefersReducedMotion) {
      setRevealed(true);
      return;
    }
    setRevealed(false);
    const t = setTimeout(() => setRevealed(true), 50);
    return () => clearTimeout(t);
  }, [filtered, view, replayToken, prefersReducedMotion]);

  // 150ms stagger between each trajectory (per spec), capped so a big
  // game log doesn't push the last few plays minutes into the future.
  const delayMsFor = (i: number) => (prefersReducedMotion ? 0 : Math.min(i, 20) * 150);

  function toggleCategory(cat: TrajectoryCategory) {
    setHiddenCategories((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  }

  const activeTooltipDot = hovered ?? selected;
  const tooltipPoint = useMemo(() => {
    if (!activeTooltipDot || view !== "3d") return null;
    const home3d = fieldCalibration3d?.home_plate ?? fieldCalibration?.home_plate;
    if (!home3d) return null;
    const landing = transform3d ? applyHomography({ x: activeTooltipDot.x, y: activeTooltipDot.y }, transform3d) : { x: activeTooltipDot.x, y: activeTooltipDot.y };
    const cat = trajectoryCategory(activeTooltipDot);
    const { endX, endY } = parabolaPath(home3d.x, home3d.y, landing.x, landing.y, TRAJECTORY_STYLE[cat].peakPct, TRAJECTORY_STYLE[cat].overshootFactor);
    return { x: endX, y: endY };
  }, [activeTooltipDot, view, fieldCalibration3d, fieldCalibration, transform3d]);

  return (
    <section className="glossy rounded-lg border border-border bg-surface p-5">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-heading text-lg font-semibold uppercase tracking-wide text-white">Spray Chart</h2>
          <p className="mt-1 text-xs text-foreground/50">Every ball in play this season, tap a mark for details</p>
        </div>
        {fieldCalibration && allow3D && (
          <div className="flex items-center gap-1 text-xs">
            <button
              onClick={() => {
                setSelected(null);
                setView("2d");
              }}
              className={`rounded-full border px-3 py-1 transition ${
                view === "2d" ? "border-accent-primary bg-accent-primary/20 text-white" : "border-border text-foreground/50"
              }`}
            >
              2D &middot; Dots
            </button>
            <button
              onClick={() => {
                setSelected(null);
                setView("3d");
              }}
              className={`rounded-full border px-3 py-1 transition ${
                view === "3d" ? "border-accent-primary bg-accent-primary/20 text-white" : "border-border text-foreground/50"
              }`}
            >
              3D &middot; Trajectory
            </button>
            {view === "3d" && !prefersReducedMotion && (
              <button
                onClick={() => setReplayToken((t) => t + 1)}
                title="Replay the trajectory animation"
                className="rounded-full border border-border px-3 py-1 text-foreground/50 transition hover:text-white"
              >
                &#8635; Replay
              </button>
            )}
          </div>
        )}
      </div>

      {!fieldCalibration ? (
        <p className="mt-3 rounded-md border border-accent-amber/40 bg-accent-amber/10 px-3 py-2 text-sm text-accent-amber">
          Ask your coach to calibrate the field to unlock the spray chart.
        </p>
      ) : (
        <>
          <div className="mt-3 flex flex-wrap gap-1 text-xs">
            {HIT_TYPE_FILTERS.map((f) => (
              <button
                key={f.value}
                onClick={() => setHitTypeFilter(f.value)}
                className={`rounded-full border px-3 py-1 transition ${
                  hitTypeFilter === f.value ? "border-accent-primary bg-accent-primary/20 text-white" : "border-border text-foreground/50"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1 text-xs">
            {(["all", "season", "playoff"] as GameTypeFilter[]).map((f) => (
              <button
                key={f}
                onClick={() => setGameTypeFilter(f)}
                className={`rounded-full border px-3 py-1 capitalize transition ${
                  gameTypeFilter === f ? "border-accent-primary bg-accent-primary/20 text-white" : "border-border text-foreground/50"
                }`}
              >
                {f === "all" ? "All games" : f}
              </button>
            ))}
          </div>

          <div className="mt-4 flex flex-col items-center gap-3 sm:flex-row sm:items-start">
            {/* 3D gets a wider cap on larger screens -- the shared 320px cap
                read as "small" on desktop once the box is the full 16:9
                image instead of a tiny square. 2D's own cap is untouched at
                every breakpoint, per spec ("keep the existing 2D spray chart
                working and unchanged"). */}
            <div className={`relative w-full ${view === "3d" ? "max-w-[320px] sm:max-w-[480px] lg:max-w-[640px]" : "max-w-[320px]"}`}>
              <div
                ref={containerRef}
                className={`relative w-full overflow-hidden rounded-md border border-border bg-background ${view === "2d" ? "aspect-square" : ""}`}
                style={{
                  backgroundImage: `url('${view === "2d" ? "/field-2d.png" : "/field-3d.png"}')`,
                  backgroundSize: "cover",
                  backgroundPosition: "center top",
                  aspectRatio: view === "3d" ? FIELD_3D_ASPECT : undefined,
                }}
              >
                {/* 2D view keeps its original flat tint, byte-for-byte
                    unchanged per spec ("keep the existing 2D spray chart
                    working and unchanged"). 3D gets a radial vignette
                    instead (darker at the edges, barely-there at center)
                    so the arcs read against the photo instead of
                    competing with it. */}
                {view === "2d" ? (
                  <div className="pointer-events-none absolute inset-0" style={{ background: "rgba(0, 0, 0, 0.15)" }} />
                ) : (
                  <div
                    className="pointer-events-none absolute inset-0"
                    style={{ background: "radial-gradient(ellipse at 50% 40%, rgba(0,0,0,0.08) 35%, rgba(0,0,0,0.5) 100%)" }}
                  />
                )}

                <svg
                  key={`${view}-${hitTypeFilter}-${gameTypeFilter}`}
                  viewBox="0 0 100 100"
                  className="absolute inset-0 h-full w-full"
                  preserveAspectRatio="none"
                >
                  {view === "2d"
                    ? // 2D view: dots only, per spec -- no lines, no line toggle.
                      filtered.map((d, i) => {
                        const cat = dotResultCategory(d.result);
                        const isHr = cat === "hr";
                        return (
                          <circle
                            key={i}
                            cx={d.x}
                            cy={d.y}
                            r={selected === d ? 2.4 : 1.6}
                            fill={DOT_RESULT_COLOR[cat]}
                            stroke={isHr ? "#030A06" : "none"}
                            strokeWidth={isHr ? 0.3 : 0}
                            className="cursor-pointer transition-all"
                            style={{
                              filter: isHr
                                ? selected === d
                                  ? "drop-shadow(0 0 5px #F0C060)"
                                  : "drop-shadow(0 0 3px #F0C060)"
                                : selected === d
                                  ? "drop-shadow(0 0 4px #00FF7F)"
                                  : undefined,
                            }}
                            onClick={() => setSelected(d === selected ? null : d)}
                          />
                        );
                      })
                    : // 3D view: one parabola shape per dot, colored by
                      // hit-type-known category or (hit_type null/bunt) by
                      // result -- see trajectoryCategory above. Each dot's
                      // (x,y) is remapped from the 2D-recorded coordinate
                      // space into field-3d.png's own space via the
                      // calibration homography before it's plotted.
                      visibleIn3d.map((d, i) => {
                        const cat = trajectoryCategory(d);
                        const style = TRAJECTORY_STYLE[cat];
                        const isSelected = selected === d || hovered === d;
                        const home = fieldCalibration3d?.home_plate ?? fieldCalibration.home_plate;
                        const landing = transform3d ? applyHomography({ x: d.x, y: d.y }, transform3d) : { x: d.x, y: d.y };
                        const { d: path, endX, endY } = parabolaPath(home.x, home.y, landing.x, landing.y, style.peakPct, style.overshootFactor);
                        const delayMs = delayMsFor(i);
                        const delaySec = delayMs / 1000;
                        const durationSec = (prefersReducedMotion ? 0 : style.durationMs) / 1000;
                        const strokeW = d.category === "out" ? Math.max(1, style.strokeWidth - 1) : style.strokeWidth;

                        return (
                          <g
                            key={i}
                            onClick={() => setSelected(d === selected ? null : d)}
                            onMouseEnter={() => setHovered(d)}
                            onMouseLeave={() => setHovered((h) => (h === d ? null : h))}
                            className="cursor-pointer"
                          >
                            {/* Ground shadow: a small dark, squashed ellipse
                                sitting just behind/below the landing spot,
                                revealed in lockstep with the ball itself. */}
                            <ellipse
                              cx={endX}
                              cy={endY + 0.6}
                              rx={2.2}
                              ry={0.7}
                              fill="#000000"
                              opacity={revealed ? 0.35 : 0}
                              style={{ transition: `opacity 0.2s ease-out`, transitionDelay: `${delayMs + (prefersReducedMotion ? 0 : style.durationMs)}ms` }}
                            />

                            <path
                              d={path}
                              fill="none"
                              stroke={style.color}
                              strokeWidth={strokeW}
                              strokeLinecap="round"
                              pathLength={1}
                              style={{
                                strokeDasharray: 1,
                                strokeDashoffset: revealed ? 0 : 1,
                                transition: `stroke-dashoffset ${prefersReducedMotion ? 0 : style.durationMs}ms ease-out`,
                                transitionDelay: `${delayMs}ms`,
                                filter: style.glow,
                                opacity: isSelected ? 1 : 0.9,
                              }}
                            />

                            {/* A very short fading trail behind the ball: 3
                                ghost dots tracing the SAME path, each starting
                                a little later than the real ball so at any
                                instant they sit a little behind it, each more
                                transparent than the last. Dropped above
                                SIMPLIFY_ANIMATION_THRESHOLD dots (or reduced
                                motion) -- see that constant's own comment. */}
                            {!simplifyAnimation &&
                              [0.3, 0.17, 0.08].map((ghostOpacity, gi) => {
                                const ghostDelaySec = delaySec + durationSec * (0.06 * (gi + 1));
                                return (
                                  <circle key={`ghost-${gi}`} r={1.6} fill={style.color} opacity={revealed ? ghostOpacity : 0}>
                                    <animateMotion dur={`${durationSec}s`} begin={`${ghostDelaySec}s`} fill="freeze" path={path} />
                                  </circle>
                                );
                              })}

                            {/* The ball itself. Under normal load it travels
                                the path via SMIL animateMotion, freezing at
                                the landing spot. Simplified (large dot
                                counts, or reduced motion): render it
                                statically at the landing spot and just fade
                                it in -- no per-frame path sampling. */}
                            {simplifyAnimation ? (
                              <circle
                                cx={endX}
                                cy={endY}
                                r={isSelected ? 2 : 1.6}
                                fill={style.color}
                                stroke={cat === "hr" ? "#030A06" : "none"}
                                strokeWidth={cat === "hr" ? 0.3 : 0}
                                opacity={revealed ? 1 : 0}
                                style={{
                                  transition: `opacity ${prefersReducedMotion ? 0 : 150}ms ease-out`,
                                  transitionDelay: `${delayMs}ms`,
                                  filter: isSelected ? "drop-shadow(0 0 4px #00FF7F)" : style.glow,
                                }}
                              />
                            ) : (
                              <circle
                                r={isSelected ? 2 : 1.6}
                                fill={style.color}
                                stroke={cat === "hr" ? "#030A06" : "none"}
                                strokeWidth={cat === "hr" ? 0.3 : 0}
                                opacity={revealed ? 1 : 0}
                                style={{
                                  transition: "opacity 0.15s ease-out",
                                  transitionDelay: `${delayMs}ms`,
                                  filter: isSelected ? "drop-shadow(0 0 4px #00FF7F)" : style.glow,
                                }}
                              >
                                <animateMotion dur={`${durationSec}s`} begin={`${delaySec}s`} fill="freeze" path={path} />
                              </circle>
                            )}

                            {/* Home run: an 8-line radiating starburst once it lands. */}
                            {style.starburst &&
                              Array.from({ length: 8 }).map((_, k) => {
                                const angle = (k / 8) * Math.PI * 2;
                                const len = 3.2;
                                return (
                                  <line
                                    key={k}
                                    x1={endX}
                                    y1={endY}
                                    x2={endX + Math.cos(angle) * len}
                                    y2={endY + Math.sin(angle) * len}
                                    stroke="#FF2EC4"
                                    strokeWidth={0.6}
                                    strokeLinecap="round"
                                    style={{
                                      animation:
                                        revealed && !prefersReducedMotion
                                          ? `player-spray-starburst 0.45s ease-out ${delaySec + durationSec}s forwards`
                                          : "none",
                                      opacity: revealed && prefersReducedMotion ? 0.8 : undefined,
                                    }}
                                  />
                                );
                              })}
                          </g>
                        );
                      })}
                </svg>

                {/* Floating tooltip: tap or hover a landing marker. Anchored
                    at the marker's own pixel position inside this same
                    relative container, so no viewport/scroll math is
                    needed -- just the container's own box size. 3D only
                    (2D's existing click-to-select side panel is unchanged). */}
                {view === "3d" && activeTooltipDot && tooltipPoint && containerRef.current && (
                  <div
                    className="pointer-events-none absolute z-10 rounded-md border border-border bg-background/90 px-2 py-1.5 text-[10px] leading-tight text-white shadow-lg backdrop-blur-sm"
                    style={{
                      left: `${tooltipPoint.x}%`,
                      top: `${tooltipPoint.y}%`,
                      transform: "translate(-50%, -130%)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    <p className="font-semibold capitalize">{activeTooltipDot.result.replace("_", " ")}</p>
                    {playerName && <p className="text-foreground/70">{playerName}</p>}
                    <p className="text-foreground/70">Inning {activeTooltipDot.inning}</p>
                  </div>
                )}
              </div>

              {view === "3d" && breakdown.length > 0 && (
                <div className="absolute bottom-1.5 right-1.5 max-h-36 overflow-y-auto rounded-md border border-border bg-background/85 px-2 py-1.5 backdrop-blur-sm">
                  {breakdown.map((row) => {
                    const isHidden = hiddenCategories.has(row.category);
                    return (
                      <button
                        key={row.category}
                        type="button"
                        onClick={() => toggleCategory(row.category)}
                        title={isHidden ? "Hidden -- tap to show" : "Tap to hide"}
                        className={`flex w-full items-center gap-1.5 text-left text-[9px] leading-tight transition ${
                          isHidden ? "text-foreground/30 line-through" : "text-foreground/70"
                        }`}
                      >
                        <svg width="14" height="6" className="shrink-0">
                          <line
                            x1="0"
                            y1="3"
                            x2="14"
                            y2="3"
                            stroke={TRAJECTORY_STYLE[row.category].color}
                            strokeWidth={row.category === "hr" ? 3 : 2}
                            strokeLinecap="round"
                            opacity={isHidden ? 0.35 : 1}
                            style={row.category === "hr" && !isHidden ? { filter: "drop-shadow(0 0 2px #FF2EC4)" } : undefined}
                          />
                        </svg>
                        <span>{TRAJECTORY_CATEGORY_LABEL[row.category]}</span>
                        <span className="ml-auto pl-2 text-white">
                          {row.count} &middot; {Math.round(row.pct)}%
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex-1">
              {view === "2d" && (
                <div className="flex flex-wrap gap-3 text-[11px] text-foreground/50">
                  <LegendDot color={DOT_RESULT_COLOR.hit} label="Hit" />
                  <LegendDot color={DOT_RESULT_COLOR.hr} label="Home Run" />
                  <LegendDot color={DOT_RESULT_COLOR.out} label="Out" />
                  <LegendDot color={DOT_RESULT_COLOR.error} label="Error" />
                </div>
              )}

              {selected ? (
                <div className="mt-3 rounded-md border border-border bg-background/50 p-3 text-sm">
                  <p className="font-heading text-base font-bold capitalize text-white">{selected.result.replace("_", " ")}</p>
                  {playerName && <p className="mt-0.5 text-xs text-foreground/70">{playerName}</p>}
                  <p className="mt-1 text-xs text-foreground/60">
                    Inning {selected.inning} &middot; {selected.gameDate ? formatGameDate(selected.gameDate) : "—"}
                  </p>
                  <p className="text-xs text-foreground/60">vs {selected.opponentName}</p>
                </div>
              ) : (
                <p className="mt-3 text-xs text-foreground/40">Tap a mark to see the play.</p>
              )}
              {filtered.length === 0 && <p className="mt-3 text-xs text-foreground/40">No balls in play match this filter.</p>}
            </div>
          </div>
        </>
      )}

      <style>{`
        @keyframes player-spray-starburst {
          0% { opacity: 0; }
          25% { opacity: 1; }
          100% { opacity: 0; }
        }
      `}</style>
    </section>
  );
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="h-2.5 w-2.5 rounded-full border border-border" style={{ backgroundColor: color }} />
      {label}
    </span>
  );
}
