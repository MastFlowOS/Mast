import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import {
  Eye,
  Layers,
  RotateCcw,
  RefreshCw,
  Sparkles,
  Activity,
  Target,
  Zap,
  CheckCircle2,
  MousePointer,
  Play,
  Wand2,
  Wind,
  Hand,
  PackageOpen,
  Gem,
  Feather,
} from "lucide-react";
import {
  Mascot3DViewer,
  type DiscoveryBeat,
  type MascotAnimation,
  type MascotStats,
  type WritingBeat,
} from "@/components/mast/Mascot3DViewer";
import {
  MASCOT_EXPRESSIONS,
  MASCOT_EXPRESSION_META,
  type MascotExpression,
} from "@/components/mast/mascotExpressions";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/mascot-preview")({
  component: MascotPreviewPage,
});

const DISCOVERY_GOAL = 5;

const DISCOVERY_BEAT_LABELS: Record<DiscoveryBeat, string> = {
  inactive: "Ready",
  jump_in: "Jumping into Box!",
  digging: "Rummaging for Leads...",
  throw_gem: "Throwing Emerald Gem!",
  jump_out: "Goal Hit! Jumping Out!",
  celebrating: "Goal Reached!",
};

const WRITING_BEAT_LABELS: Record<WritingBeat, string> = {
  inactive: "Ready",
  summon: "Hands Up -> Poof!",
  writing: "Thinking & Writing Cursive...",
  finish: "Flipping Letter to Show You!",
  done: "Showing Completed Letter!",
};

export function MascotPreviewPage() {
  const [mode, setMode] = useState<"studio" | "floating">("studio");
  const [expression, setExpression] = useState<MascotExpression>("default");
  const [animation, setAnimation] = useState<MascotAnimation>("idle");
  const [showAccents, setShowAccents] = useState(true);
  const [eyeFollowCursor, setEyeFollowCursor] = useState(true);
  const [cycleDemo, setCycleDemo] = useState(false);

  const [autoRotate, setAutoRotate] = useState(false);
  const [idleMotion, setIdleMotion] = useState(true);
  const [bloomStrength, setBloomStrength] = useState(0);
  const [exposure, setExposure] = useState(1.02);
  const [blinkSignal, setBlinkSignal] = useState(0);
  const [spinSignal, setSpinSignal] = useState(0);
  const [resetSignal, setResetSignal] = useState(0);
  const [discoveryCount, setDiscoveryCount] = useState(0);
  const [discoveryScrapeSignal, setDiscoveryScrapeSignal] = useState(0);
  const [discoveryGoalSignal, setDiscoveryGoalSignal] = useState(0);
  const [discoveryResetSignal, setDiscoveryResetSignal] = useState(0);
  const [discoveryBeat, setDiscoveryBeat] = useState<DiscoveryBeat>("inactive");
  const [discoveryAutoScrape, setDiscoveryAutoScrape] = useState(true);
  const [writingFinishSignal, setWritingFinishSignal] = useState(0);
  const [writingResetSignal, setWritingResetSignal] = useState(0);
  const [writingBeat, setWritingBeat] = useState<WritingBeat>("inactive");
  const [stats, setStats] = useState<MascotStats>({
    triangles: 0,
    fps: 0,
    loaded: false,
    hasBlinkMorph: false,
  });

  // Automatically trigger lead gem throws while digging until the Discovery goal is hit
  useEffect(() => {
    if (animation !== "discovery" || !discoveryAutoScrape || discoveryBeat !== "digging") return;
    if (discoveryCount >= DISCOVERY_GOAL) return;
    const timer = window.setTimeout(() => {
      setDiscoveryScrapeSignal((n) => n + 1);
    }, 1450);
    return () => window.clearTimeout(timer);
  }, [animation, discoveryAutoScrape, discoveryBeat, discoveryCount]);

  // Match mascot visor expression naturally to Discovery beats
  useEffect(() => {
    if (animation !== "discovery") return;
    if (
      discoveryBeat === "jump_in" ||
      discoveryBeat === "jump_out" ||
      discoveryBeat === "celebrating"
    ) {
      setExpression("excited");
    } else if (discoveryBeat === "digging") {
      setExpression("curious");
    } else if (discoveryBeat === "throw_gem") {
      setExpression("happy");
    }
  }, [animation, discoveryBeat]);

  // Match mascot visor expression naturally to Writing beats
  useEffect(() => {
    if (animation !== "writing") return;
    if (writingBeat === "summon") {
      setExpression("wow");
    } else if (writingBeat === "writing") {
      setExpression("thinking");
    } else if (writingBeat === "finish" || writingBeat === "done") {
      setExpression("excited");
    }
  }, [animation, writingBeat]);

  const handleDiscoveryGemImpact = useCallback(() => {
    setDiscoveryCount((prev) => Math.min(DISCOVERY_GOAL, prev + 1));
  }, []);

  const startOrStopDiscovery = useCallback(() => {
    setAnimation((prev) => {
      if (prev === "discovery") {
        setExpression("default");
        return "idle";
      }
      setMode("studio");
      setDiscoveryCount(0);
      setDiscoveryAutoScrape(true);
      setDiscoveryResetSignal((n) => n + 1);
      return "discovery";
    });
  }, []);

  const startOrStopWriting = useCallback(() => {
    setAnimation((prev) => {
      if (prev === "writing") {
        setExpression("default");
        return "idle";
      }
      setMode("studio");
      setWritingResetSignal((n) => n + 1);
      return "writing";
    });
  }, []);

  const startOrStopWave = useCallback(() => {
    setAnimation((prev) => {
      if (prev === "wave") {
        setExpression("default");
        return "idle";
      }
      setMode("studio");
      setExpression("excited");
      return "wave";
    });
  }, []);

  useEffect(() => {
    if (!cycleDemo) return;
    const timer = window.setInterval(() => {
      setExpression((prev) => {
        const idx = MASCOT_EXPRESSIONS.indexOf(prev);
        return MASCOT_EXPRESSIONS[(idx + 1) % MASCOT_EXPRESSIONS.length];
      });
    }, 2200);
    return () => window.clearInterval(timer);
  }, [cycleDemo]);

  const handleStats = useCallback((next: MascotStats) => {
    setStats(next);
  }, []);

  const activeMeta =
    MASCOT_EXPRESSION_META.find((m) => m.id === expression) ?? MASCOT_EXPRESSION_META[0];

  return (
    <div className="min-h-screen bg-[#06070b] text-white font-sans flex flex-col">
      {/* Top Header Bar */}
      <header className="border-b border-white/10 bg-[#0b0d14]/90 backdrop-blur-md px-5 py-3">
        <div className="max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-lg bg-gradient-to-br from-amber-400/25 to-amber-700/10 border border-amber-400/35 flex items-center justify-center text-amber-300 font-bold tracking-tight">
              M
            </div>
            <div>
              <div className="flex items-center gap-2.5 flex-wrap">
                <h1 className="text-base font-semibold tracking-tight text-white">
                  MAST Mascot 3D Web Preview
                </h1>
                <span
                  data-testid="mascot-stats-badge"
                  className={cn(
                    "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium border",
                    stats.error
                      ? "bg-red-500/15 border-red-500/35 text-red-300"
                      : stats.loaded
                        ? "bg-emerald-500/10 border-emerald-400/30 text-emerald-300"
                        : "bg-amber-500/10 border-amber-400/30 text-amber-200",
                  )}
                >
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      stats.error
                        ? "bg-red-400"
                        : stats.loaded
                          ? "bg-emerald-400"
                          : "bg-amber-400 animate-pulse",
                    )}
                  />
                  {stats.error
                    ? `Error: ${stats.error}`
                    : stats.loaded
                      ? `${stats.triangles.toLocaleString()} tris · ${stats.fps} FPS${stats.hasBlinkMorph ? " · Blink ready" : ""}${stats.hasCapeRig ? " · Cape physics" : ""}${stats.hasWalkAnim ? " · Walk clip" : ""}${stats.hasCarryAnim ? " · Carry clip" : ""}${stats.hasDiscoveryAnim ? " · Discovery clips" : ""}${stats.hasWritingAnim ? " · Write clips" : ""}`
                      : "Loading mast-mascot.glb..."}
                </span>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/10 border border-amber-400/25 text-amber-200">
                  Mood: {activeMeta.label} ({activeMeta.shortHint})
                </span>
              </div>
              <p className="text-xs text-white/50">
                Real-time silk cape physics + 11 SDF expressions + cursor eye tracking
              </p>
            </div>
          </div>

          {/* Stage Mode Switch */}
          <div className="inline-flex items-center p-1 rounded-lg bg-white/5 border border-white/10">
            <button
              type="button"
              onClick={() => setMode("studio")}
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-all cursor-pointer",
                mode === "studio"
                  ? "bg-amber-500/20 text-amber-200 border border-amber-400/35 shadow-sm"
                  : "text-white/65 hover:text-white border border-transparent",
              )}
            >
              <Sparkles className="w-3.5 h-3.5" />
              Studio Showcase
            </button>
            <button
              type="button"
              onClick={() => setMode("floating")}
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-all cursor-pointer",
                mode === "floating"
                  ? "bg-amber-500/20 text-amber-200 border border-amber-400/35 shadow-sm"
                  : "text-white/65 hover:text-white border border-transparent",
              )}
            >
              <Layers className="w-3.5 h-3.5" />
              Floating in MAST OS UI
            </button>
          </div>
        </div>
      </header>

      {/* Main Interactive Stage */}
      <main className="flex-1 relative flex flex-col">
        {mode === "studio" ? (
          <div className="relative flex-1 flex min-h-[480px] w-full bg-[#050403]">
            <Mascot3DViewer
              mode="studio"
              expression={expression}
              animation={animation}
              showAccents={showAccents}
              eyeFollowCursor={eyeFollowCursor}
              autoRotate={autoRotate}
              idleMotion={idleMotion}
              bloomStrength={bloomStrength}
              exposure={exposure}
              blinkSignal={blinkSignal}
              spinSignal={spinSignal}
              resetSignal={resetSignal}
              discoveryScrapeSignal={discoveryScrapeSignal}
              discoveryGoalSignal={discoveryGoalSignal}
              discoveryResetSignal={discoveryResetSignal}
              discoveryCount={discoveryCount}
              discoveryGoal={DISCOVERY_GOAL}
              onDiscoveryGemImpact={handleDiscoveryGemImpact}
              onDiscoveryPhaseChange={setDiscoveryBeat}
              writingFinishSignal={writingFinishSignal}
              writingResetSignal={writingResetSignal}
              onWritingPhaseChange={setWritingBeat}
              onStats={handleStats}
              className="absolute inset-0 w-full h-full"
            />
            {animation === "writing" && (
              <div
                data-testid="writing-controls-bar"
                className="absolute top-4 right-5 z-20 flex flex-wrap items-center gap-2 rounded-xl bg-[#110d09]/90 backdrop-blur-md border border-amber-400/30 px-3 py-2 shadow-xl"
              >
                <span
                  data-testid="writing-beat-label"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-200 pr-1"
                >
                  <Feather className="w-3.5 h-3.5 text-amber-400" />
                  {WRITING_BEAT_LABELS[writingBeat]}
                </span>
                <button
                  type="button"
                  data-testid="writing-finish-btn"
                  disabled={writingBeat === "finish" || writingBeat === "done"}
                  onClick={() => setWritingFinishSignal((n) => n + 1)}
                  className="px-2.5 py-1 rounded-md text-[11px] font-semibold bg-amber-500 text-black hover:bg-amber-400 disabled:opacity-40 transition-all cursor-pointer"
                >
                  Finish Letter
                </button>
                <button
                  type="button"
                  data-testid="writing-replay-btn"
                  onClick={() => setWritingResetSignal((n) => n + 1)}
                  className="px-2.5 py-1 rounded-md text-[11px] font-medium bg-white/5 border border-white/10 text-white/80 hover:bg-white/10 transition-all cursor-pointer"
                >
                  Replay Poof
                </button>
              </div>
            )}
            {animation === "discovery" && (
              <div
                data-testid="discovery-controls-bar"
                className="absolute top-4 right-5 z-20 flex flex-wrap items-center gap-2 rounded-xl bg-[#0b101d]/90 backdrop-blur-md border border-emerald-400/25 px-3 py-2 shadow-xl"
              >
                <span
                  data-testid="discovery-beat-label"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-300 pr-1"
                >
                  <Gem className="w-3.5 h-3.5 text-emerald-400" />
                  {DISCOVERY_BEAT_LABELS[discoveryBeat]}
                </span>
                <button
                  type="button"
                  data-testid="discovery-auto-btn"
                  onClick={() => setDiscoveryAutoScrape((v) => !v)}
                  className={cn(
                    "px-2.5 py-1 rounded-md text-[11px] font-medium border transition-all cursor-pointer",
                    discoveryAutoScrape
                      ? "bg-emerald-500/20 border-emerald-400/45 text-emerald-200"
                      : "bg-white/5 border-white/10 text-white/65 hover:bg-white/10",
                  )}
                >
                  Auto Loop: {discoveryAutoScrape ? "On" : "Off"}
                </button>
                <button
                  type="button"
                  data-testid="discovery-scrape-btn"
                  disabled={
                    discoveryCount >= DISCOVERY_GOAL ||
                    discoveryBeat === "jump_out" ||
                    discoveryBeat === "celebrating"
                  }
                  onClick={() => setDiscoveryScrapeSignal((n) => n + 1)}
                  className="px-2.5 py-1 rounded-md text-[11px] font-semibold bg-emerald-500 text-black hover:bg-emerald-400 disabled:opacity-40 transition-all cursor-pointer"
                >
                  +1 Scrape Lead
                </button>
                <button
                  type="button"
                  data-testid="discovery-goal-btn"
                  onClick={() => {
                    setDiscoveryAutoScrape(false);
                    setDiscoveryCount(DISCOVERY_GOAL);
                    setDiscoveryGoalSignal((n) => n + 1);
                  }}
                  className="px-2.5 py-1 rounded-md text-[11px] font-medium bg-amber-500/20 border border-amber-400/45 text-amber-200 hover:bg-amber-500/30 transition-all cursor-pointer"
                >
                  Hit Goal!
                </button>
                <button
                  type="button"
                  data-testid="discovery-replay-btn"
                  onClick={() => {
                    setDiscoveryCount(0);
                    setDiscoveryResetSignal((n) => n + 1);
                  }}
                  className="px-2.5 py-1 rounded-md text-[11px] font-medium bg-white/5 border border-white/10 text-white/80 hover:bg-white/10 transition-all cursor-pointer"
                >
                  Replay
                </button>
              </div>
            )}
            <div className="pointer-events-none absolute bottom-4 left-5 text-[11px] text-white/40 bg-black/50 backdrop-blur-sm border border-white/10 rounded-md px-2.5 py-1">
              Whip-drag fast to fly cape · Move cursor to steer gaze · Scroll to zoom
            </div>
          </div>
        ) : (
          <div className="relative flex-1 flex items-center min-h-[520px] w-full bg-[#0c0f17] overflow-hidden p-6">
            {/* Ambient radial glow matching MAST OS aesthetic */}
            <div
              className="pointer-events-none absolute inset-0"
              style={{
                background:
                  "radial-gradient(circle at 72% 38%, rgba(245, 166, 35, 0.10), transparent 45%), radial-gradient(circle at 20% 15%, rgba(99, 102, 241, 0.08), transparent 40%)",
              }}
            />

            {/* Realistic Dark MAST OS Dashboard Mockup */}
            <div className="relative max-w-[1380px] w-full mx-auto grid grid-cols-1 lg:grid-cols-12 gap-5 items-center">
              {/* Left Dashboard Column */}
              <div className="lg:col-span-6 space-y-4">
                <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-amber-500/10 border border-amber-400/25 text-amber-200 text-xs font-medium">
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                  COMMAND LAYER · FOCUS
                </div>
                <h2 className="text-3xl font-bold tracking-tight text-white">
                  Good morning, <span className="text-amber-300">Command</span>.
                </h2>
                <p className="text-sm text-white/60 max-w-xl">
                  Discover qualified leads, queue AI personalized outreach, and let your MAST OS
                  companion react live across all 11 moods over your workspace.
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5 pt-2">
                  <div className="rounded-xl bg-[#121622]/85 backdrop-blur-md border border-white/10 p-4">
                    <div className="flex items-center justify-between text-white/50 text-xs mb-2">
                      <span>Ready Leads</span>
                      <Target className="w-4 h-4 text-amber-400" />
                    </div>
                    <div className="text-2xl font-bold text-white">148</div>
                    <div className="text-[11px] text-emerald-400 mt-1">+24 verified today</div>
                  </div>
                  <div className="rounded-xl bg-[#121622]/85 backdrop-blur-md border border-white/10 p-4">
                    <div className="flex items-center justify-between text-white/50 text-xs mb-2">
                      <span>Active Replies</span>
                      <Activity className="w-4 h-4 text-indigo-400" />
                    </div>
                    <div className="text-2xl font-bold text-white">19</div>
                    <div className="text-[11px] text-amber-300 mt-1">3 high-intent threads</div>
                  </div>
                  <div className="rounded-xl bg-[#121622]/85 backdrop-blur-md border border-white/10 p-4">
                    <div className="flex items-center justify-between text-white/50 text-xs mb-2">
                      <span>Daily XP</span>
                      <Zap className="w-4 h-4 text-amber-400" />
                    </div>
                    <div className="text-2xl font-bold text-white">375</div>
                    <div className="text-[11px] text-white/50 mt-1">Closer Tier · 75%</div>
                  </div>
                </div>

                {/* Mock Today's Mission Card */}
                <div className="rounded-2xl bg-gradient-to-br from-[#161b29]/90 to-[#10131d]/90 backdrop-blur-md border border-white/10 p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wider text-amber-300/90">
                      Today&apos;s Mission Queue
                    </span>
                    <span className="text-xs text-white/45">Auto-prioritized</span>
                  </div>
                  {[
                    "Follow up with 6 warm SaaS founder replies from yesterday",
                    "Approve 18 enriched design agency prospects in Miami queue",
                    "Review high-score deliverability domain health snapshot",
                  ].map((item) => (
                    <div
                      key={item}
                      className="flex items-center gap-3 rounded-lg bg-white/[0.03] border border-white/[0.06] px-3.5 py-2.5 text-xs text-white/80"
                    >
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                      <span>{item}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Center-Right Column: Transparent Interactive Hero Mascot Stage Floating Over UI */}
              <div className="lg:col-span-4 relative flex flex-col items-center justify-center h-[460px]">
                <div
                  className="pointer-events-none absolute w-72 h-72 rounded-full blur-3xl opacity-35"
                  style={{
                    background:
                      "radial-gradient(circle, rgba(255,186,66,0.55) 0%, rgba(255,140,24,0.12) 55%, transparent 75%)",
                  }}
                />
                <div className="relative w-full h-full drop-shadow-[0_18px_40px_rgba(0,0,0,0.75)]">
                  <Mascot3DViewer
                    mode="floating"
                    expression={expression}
                    animation={animation}
                    showAccents={showAccents}
                    eyeFollowCursor={eyeFollowCursor}
                    autoRotate={autoRotate}
                    idleMotion={idleMotion}
                    bloomStrength={bloomStrength}
                    exposure={exposure}
                    blinkSignal={blinkSignal}
                    spinSignal={spinSignal}
                    resetSignal={resetSignal}
                    onStats={handleStats}
                    className="w-full h-full"
                  />
                </div>
                <div className="pointer-events-none mt-1 px-3 py-1 rounded-full bg-[#151926]/85 border border-amber-400/25 text-[11px] text-amber-200/90 shadow-lg">
                  Transparent Floating Stage · Drag to spin
                </div>
              </div>

              {/* Dedicated Right Corner Companion Dock Card */}
              <div className="lg:col-span-2 flex flex-col items-center lg:items-end justify-end self-end pb-2">
                <div className="flex flex-col items-center rounded-2xl bg-[#111521]/85 backdrop-blur-xl border border-amber-400/25 shadow-2xl p-2.5 w-44">
                  <div className="w-full flex items-center justify-between px-1.5 pt-0.5 pb-1">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                      Corner Pet Dock
                    </span>
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  </div>
                  <div className="w-36 h-36">
                    <Mascot3DViewer
                      mode="floating"
                      expression={expression}
                      animation={animation}
                      showAccents={showAccents}
                      eyeFollowCursor={eyeFollowCursor}
                      autoRotate={autoRotate}
                      idleMotion={idleMotion}
                      exposure={exposure}
                      blinkSignal={blinkSignal}
                      className="w-full h-full"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* 11-Expression Switcher Bar */}
      <section
        aria-label="Mascot expressions"
        className="border-t border-white/10 bg-[#090b12]/95 px-5 py-2.5 z-30"
      >
        <div className="max-w-[1440px] mx-auto flex items-center gap-2 overflow-x-auto">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-white/45 mr-1 shrink-0">
            Expressions:
          </span>
          {MASCOT_EXPRESSION_META.map((item) => {
            const active = expression === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`expr-${item.id}`}
                onClick={() => {
                  setCycleDemo(false);
                  setExpression(item.id);
                }}
                className={cn(
                  "px-3 py-1 rounded-md text-xs font-medium border transition-all cursor-pointer shrink-0",
                  active
                    ? "bg-amber-500 text-black border-amber-400 shadow-[0_0_14px_rgba(245,158,11,0.35)]"
                    : "bg-white/[0.04] border-white/10 text-white/75 hover:bg-white/10 hover:text-white",
                )}
                title={item.shortHint}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </section>

      {/* Bottom Interactive Control Bar */}
      <footer className="border-t border-white/10 bg-[#0b0d14]/95 backdrop-blur-md px-5 py-2.5 z-30">
        <div className="max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setAutoRotate((v) => !v)}
              className={cn(
                "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-all cursor-pointer",
                autoRotate
                  ? "bg-amber-500/20 border-amber-400/40 text-amber-200"
                  : "bg-white/5 border-white/10 text-white/70 hover:bg-white/10",
              )}
            >
              <RefreshCw className={cn("w-3.5 h-3.5", autoRotate && "animate-spin")} />
              Auto-Rotate
            </button>

            <button
              type="button"
              onClick={() => setIdleMotion((v) => !v)}
              className={cn(
                "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-all cursor-pointer",
                idleMotion
                  ? "bg-emerald-500/15 border-emerald-400/35 text-emerald-200"
                  : "bg-white/5 border-white/10 text-white/70 hover:bg-white/10",
              )}
            >
              <Sparkles className="w-3.5 h-3.5" />
              Idle & Blink
            </button>

            <button
              type="button"
              onClick={() => setShowAccents((v) => !v)}
              className={cn(
                "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-all cursor-pointer",
                showAccents
                  ? "bg-amber-500/20 border-amber-400/40 text-amber-200"
                  : "bg-white/5 border-white/10 text-white/70 hover:bg-white/10",
              )}
            >
              <Wand2 className="w-3.5 h-3.5" />
              Accents
            </button>

            <button
              type="button"
              onClick={() => setEyeFollowCursor((v) => !v)}
              className={cn(
                "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-all cursor-pointer",
                eyeFollowCursor
                  ? "bg-amber-500/20 border-amber-400/40 text-amber-200"
                  : "bg-white/5 border-white/10 text-white/70 hover:bg-white/10",
              )}
            >
              <MousePointer className="w-3.5 h-3.5" />
              Eye Track
            </button>

            <button
              type="button"
              onClick={() => setCycleDemo((v) => !v)}
              className={cn(
                "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-all cursor-pointer",
                cycleDemo
                  ? "bg-amber-500/20 border-amber-400/40 text-amber-200"
                  : "bg-white/5 border-white/10 text-white/70 hover:bg-white/10",
              )}
            >
              <Play className="w-3.5 h-3.5" />
              Auto-Cycle
            </button>

            <button
              type="button"
              onClick={() => setBlinkSignal((n) => n + 1)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-amber-500 text-black hover:bg-amber-400 transition-all cursor-pointer"
            >
              <Eye className="w-3.5 h-3.5" />
              Blink Now
            </button>

            <button
              type="button"
              data-testid="spin-flick-btn"
              onClick={() => setSpinSignal((n) => n + 1)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-amber-500/20 border border-amber-400/45 text-amber-200 hover:bg-amber-500/30 transition-all cursor-pointer"
              title="Give him a fast 360° spin impulse to watch the cape fly"
            >
              <Wind className="w-3.5 h-3.5" />
              Spin Flick
            </button>

            <button
              type="button"
              data-testid="walk-anim-btn"
              onClick={() => setAnimation((prev) => (prev === "walk" ? "idle" : "walk"))}
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-all cursor-pointer",
                animation === "walk"
                  ? "bg-emerald-500 text-black border-emerald-400 shadow-[0_0_14px_rgba(16,185,129,0.35)]"
                  : "bg-emerald-500/15 border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/25",
              )}
              title="Toggle playful bouncy Walk animation"
            >
              <Play className="w-3.5 h-3.5" />
              {animation === "walk" ? "Walking (Stop)" : "Walk Pet"}
            </button>

            <button
              type="button"
              data-testid="discovery-anim-btn"
              onClick={startOrStopDiscovery}
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-all cursor-pointer",
                animation === "discovery"
                  ? "bg-emerald-500 text-black border-emerald-400 shadow-[0_0_16px_rgba(16,185,129,0.4)]"
                  : "bg-emerald-500/15 border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/25",
              )}
              title="Preview Discovery cardboard box & emerald gem throwing sequence"
            >
              <PackageOpen className="w-3.5 h-3.5" />
              {animation === "discovery" ? "Discovery (Exit)" : "Discovery Box"}
            </button>

            <button
              type="button"
              data-testid="writing-anim-btn"
              onClick={startOrStopWriting}
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-all cursor-pointer",
                animation === "writing"
                  ? "bg-amber-500 text-black border-amber-400 shadow-[0_0_16px_rgba(245,158,11,0.4)]"
                  : "bg-amber-500/15 border-amber-400/40 text-amber-200 hover:bg-amber-500/25",
              )}
              title="Preview hands-up grey smoke poof -> brown parchment & cursive quill writing"
            >
              <Feather className="w-3.5 h-3.5" />
              {animation === "writing" ? "Writing (Stop)" : "Write Message"}
            </button>

            <button
              type="button"
              data-testid="wave-anim-btn"
              onClick={startOrStopWave}
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-all cursor-pointer",
                animation === "wave"
                  ? "bg-sky-400 text-black border-sky-300 shadow-[0_0_14px_rgba(56,189,248,0.4)]"
                  : "bg-sky-500/15 border-sky-400/40 text-sky-200 hover:bg-sky-500/25",
              )}
              title="Toggle playful bouncy waving-hand greeting animation"
            >
              <Sparkles className="w-3.5 h-3.5" />
              {animation === "wave" ? "Waving (Stop)" : "Wave Hand"}
            </button>

            <button
              type="button"
              data-testid="carry-anim-btn"
              onClick={() => setAnimation((prev) => (prev === "carry" ? "idle" : "carry"))}
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-all cursor-pointer",
                animation === "carry"
                  ? "bg-amber-500 text-black border-amber-400 shadow-[0_0_14px_rgba(245,158,11,0.35)]"
                  : "bg-amber-500/15 border-amber-400/40 text-amber-200 hover:bg-amber-500/25",
              )}
              title="Toggle calm look-down Carry animation (white panties pull)"
            >
              <Hand className="w-3.5 h-3.5" />
              {animation === "carry" ? "Carrying (Drop)" : "Carry Pet"}
            </button>

            <button
              type="button"
              onClick={() => setResetSignal((n) => n + 1)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white/5 border border-white/10 text-white/75 hover:bg-white/10 transition-all cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset View
            </button>
          </div>

          {/* Sliders */}
          <div className="flex flex-wrap items-center gap-5">
            <label className="flex items-center gap-2 text-xs text-white/70">
              <span className="font-medium">Bloom</span>
              <input
                type="range"
                min={0}
                max={0.9}
                step={0.02}
                value={bloomStrength}
                onChange={(e) => setBloomStrength(parseFloat(e.target.value))}
                disabled={mode !== "studio"}
                className="w-24 accent-amber-400 cursor-pointer disabled:opacity-40"
              />
              <span className="w-8 text-right tabular-nums text-white/90">
                {bloomStrength.toFixed(2)}
              </span>
            </label>

            <label className="flex items-center gap-2 text-xs text-white/70">
              <span className="font-medium">Exposure</span>
              <input
                type="range"
                min={0.7}
                max={1.6}
                step={0.02}
                value={exposure}
                onChange={(e) => setExposure(parseFloat(e.target.value))}
                className="w-24 accent-amber-400 cursor-pointer"
              />
              <span className="w-8 text-right tabular-nums text-white/90">
                {exposure.toFixed(2)}
              </span>
            </label>
          </div>
        </div>
      </footer>
    </div>
  );
}
