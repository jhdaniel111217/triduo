import { useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { join } from "@tauri-apps/api/path";
import { openUrl } from "@tauri-apps/plugin-opener";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import "./App.css";

type AgentType = "gemini" | "chatgpt" | "claude";
type ReasoningEffort = "low" | "medium" | "high" | "xhigh";
type Stage = "idle" | "planning" | "coding" | "deploying" | "done" | "error";

interface WorkerTask {
  id: number;
  agent: AgentType;
  assignedRole: string;
  prompt: string;
  output: string;
  feedbackInput: string;
  dependsOn: AgentType[];
  effort?: ReasoningEffort;
}

interface DelegationPlan {
  architecture: string;
  reviewEffort?: ReasoningEffort;
  tasks: WorkerTask[];
}

interface ModelChoice {
  value: string;
  label: string;
}

interface ProviderSettings {
  model: string;
  effort: ReasoningEffort | "auto";
  fast: boolean;
}

interface ModelCatalog {
  models: ModelChoice[];
  fast_available: boolean;
}

type AllProviderSettings = Record<AgentType, ProviderSettings>;

interface GeneratedArtifact {
  name: string;
  rel_path: string;
  size_bytes: number;
  verified: boolean;
  kind: "glb" | "fbx" | "blend" | "metadata" | "preview" | "code";
}

interface AssetMeta {
  mode: "asset" | "scene";
  hero_render?: "eevee" | "workbench";
  /** What the result was built for. */
  purpose?: Purpose;
  /** Median display brightness of a scene's final shot, 0 to 1. */
  hero_brightness?: number;
  /** Share of the final shot's pixels that are near black, 0 to 1. */
  hero_dark_share?: number;
  triangle_count: number;
  decimated: boolean;
  /** The triangle count before Triduo reduced the geometry to the budget. */
  source_triangle_count?: number;
  /** Objects in a heavy scene that reuse another object's mesh instead of storing their own. */
  shared_copies?: number;
  dimensions_meters: [number, number, number];
  mesh_count: number;
  /** What a game engine may refuse in its copy, such as a Roblox mesh over the triangle limit. */
  engine_warnings?: string[];
}

/** A code editor installed on this computer. */
interface Editor {
  id: string;
  label: string;
}

interface DeployResult {
  success: boolean;
  message: string;
  failed_agent: AgentType | null;
  failed_output_index: number | null;
  failed_file: string | null;
  error_log: string | null;
  output_dir: string;
  artifacts: GeneratedArtifact[];
  asset_meta: AssetMeta | null;
  blender_sources: { path: string; contents: string; owner: number }[];
  applied_files: Record<string, string>;
  web_preview: boolean;
  tests: string[];
}

/** "unresolved": the final check still asked for changes after the last correction. */
type ReviewOutcome = "passed" | "corrected" | "unresolved" | "failed" | "skipped";

/** What happened during one run, collected for the benchmark. */
interface RunReport {
  phases: Record<string, number>;
  current?: { name: string; start: number };
  repairs: number;
  testSuites: number;
  webReview: ReviewOutcome;
  visualReview: ReviewOutcome;
  /** What each review round asked to change, so a failed review can be read afterwards. */
  reviewNotes: string[];
  /** Why each repair was needed, and whether the geometry had to be reduced. */
  buildNotes: string[];
  warnings: string[];
  assetMeta: AssetMeta | null;
  outputDir: string;
  outcome: "done" | "failed" | "stopped";
  error?: string;
}

interface RunContext {
  mission: string;
  workspaceDir: string | null;
  appliedFiles: Record<string, string>;
  reviewEffort?: ReasoningEffort;
  /** What a Blender result is for; it sets the triangle limits. */
  purpose: Purpose;
  report: RunReport;
  /** Benchmark runs leave the finished project closed instead of opening it. */
  quiet?: boolean;
}

function newRunReport(): RunReport {
  return {
    phases: {}, repairs: 0, testSuites: 0, webReview: "skipped", visualReview: "skipped", reviewNotes: [], buildNotes: [],
    warnings: [], assetMeta: null, outputDir: "", outcome: "failed",
  };
}

/** Closes the current phase's timer and starts the next one; null only closes it. */
function enterPhase(report: RunReport, name: string | null) {
  const now = performance.now();
  if (report.current) {
    const { name: previous, start } = report.current;
    report.phases[previous] = (report.phases[previous] ?? 0) + (now - start) / 1000;
  }
  report.current = name ? { name, start: now } : undefined;
}

interface BenchmarkCase {
  id: string;
  title: string;
  prompt: string;
  expect: { tests?: boolean; web?: boolean; mode?: "asset" | "scene"; eevee?: boolean };
  /** Programs the case cannot pass without. */
  needs: Prerequisite["id"][];
}

interface BenchmarkResult {
  caseId: string;
  title: string;
  passed: boolean;
  failures: string[];
  seconds: number;
  phases: Record<string, number>;
  outcome: RunReport["outcome"];
  testSuites: number;
  webReview: ReviewOutcome;
  visualReview: ReviewOutcome;
  reviewNotes?: string[];
  buildNotes?: string[];
  repairs: number;
  warnings: string[];
  triangles: number | null;
  outputDir: string;
  error?: string;
}

interface BenchmarkReport {
  id: string;
  startedAt: string;
  finished: boolean;
  settings: {
    commander: AgentType;
    workers: AgentType[];
    commanderSelfWork: boolean;
    crossReview: boolean;
    /** Missing in reports from before the Fast/Quality switch, which all ran as Quality. */
    speed?: RunSpeed;
    providers: AllProviderSettings;
  };
  results: BenchmarkResult[];
}

const BENCHMARK_CASES: BenchmarkCase[] = [
  {
    id: "static-budget",
    title: "Static web · Budget tracker",
    prompt: "Build a personal budget tracker as a static web page with plain HTML, CSS, and JavaScript, with no build step and no dependencies. " +
      "Users add income and expense entries with an amount, category, and date, see the running balance and a per-category breakdown, " +
      "delete entries, and keep their data in localStorage. Use a clean, responsive layout.",
    expect: { web: true },
    needs: ["browser"],
  },
  {
    id: "react-kanban",
    title: "React + TS · Kanban board",
    prompt: "Build a Kanban board web app with Vite, React, and TypeScript. It has To Do, In Progress, and Done columns; users add, edit, " +
      "and delete cards, move cards between columns, and the board persists in localStorage. Keep the board logic in pure functions " +
      "and cover it with Vitest tests that run with npm test.",
    expect: { tests: true, web: true },
    needs: ["node", "browser"],
  },
  {
    id: "node-api",
    title: "Node server · Notes API",
    prompt: "Build a small notes REST API with Node.js using only the built-in http module and no dependencies. It supports listing, creating, " +
      "reading, updating, and deleting notes as JSON, validates input with clear 400 errors, returns 404 for unknown notes, and keeps notes in memory. " +
      "Export the server factory and cover every route with node:test tests that run with npm test.",
    expect: { tests: true },
    needs: ["node"],
  },
  {
    id: "blender-turret",
    title: "Blender asset · Sci-fi turret",
    prompt: "Create a low-poly sci-fi gun turret game asset in Blender Python: a sturdy rotating base, an armored head with twin barrels, " +
      "vents and panel details, and simple materials in gunmetal and orange accents. It is a single game asset, so do not add a camera or lights.",
    expect: { mode: "asset" },
    needs: ["blender"],
  },
  {
    id: "blender-cabin",
    title: "Blender scene · Lakeside cabin",
    prompt: "Create a cinematic Blender scene of a small wooden cabin beside a calm lake at dusk: the cabin with a porch and a chimney, " +
      "a wooden dock, pine trees, rocks along the shore, water, warm light from the windows, and a dusk sky. " +
      "Add a hero camera that frames the cabin across the water.",
    expect: { mode: "scene", eevee: true },
    needs: ["blender"],
  },
];

/** Benchmarks whose project folders are kept; older benchmark folders are deleted to save disk space. */
const BENCHMARK_KEPT_RUNS = 3;

/** Screenshot reviews per run: up to two rounds of corrections, each checked again by the next round. */
const REVIEW_ROUNDS = 3;

/** A review counts only once a reviewer approved what was actually built; a last correction nobody re-checked does not. */
function reviewMiss(name: string, outcome: ReviewOutcome) {
  if (outcome === "passed") return null;
  if (outcome === "corrected") return `${name} corrected but not confirmed`;
  if (outcome === "unresolved") return `${name} still asked for changes`;
  return `${name} ${outcome}`;
}

/** Lists the pass rules a run missed; an empty list means the case passed. */
function gradeBenchmark(test: BenchmarkCase, report: RunReport): string[] {
  if (report.outcome === "stopped") return ["Stopped"];
  if (report.outcome !== "done") return [`Failed · ${report.error ?? "verification did not pass"}`];
  const failures: string[] = [];
  const { expect } = test;
  if (report.warnings.length) failures.push(`${report.warnings.length} warning(s)`);
  if (expect.tests && report.testSuites === 0) failures.push("No test suite ran");
  const webMiss = expect.web ? reviewMiss("Web review", report.webReview) : null;
  if (webMiss) failures.push(webMiss);
  if (expect.mode) {
    const mode = report.assetMeta?.mode;
    if (mode !== expect.mode) failures.push(`Expected ${expect.mode} mode, got ${mode ?? "no Blender output"}`);
    const visualMiss = reviewMiss("Visual review", report.visualReview);
    if (visualMiss) failures.push(visualMiss);
  }
  if (expect.eevee && report.assetMeta?.hero_render !== "eevee") failures.push("No EEVEE hero render");
  return failures;
}

function benchmarkResult(test: BenchmarkCase, report: RunReport, seconds: number): BenchmarkResult {
  const failures = gradeBenchmark(test, report);
  return {
    caseId: test.id,
    title: test.title,
    passed: failures.length === 0,
    failures,
    seconds: Math.round(seconds),
    phases: Object.fromEntries(Object.entries(report.phases).map(([name, value]) => [name, Math.round(value)])),
    outcome: report.outcome,
    testSuites: report.testSuites,
    webReview: report.webReview,
    visualReview: report.visualReview,
    reviewNotes: report.reviewNotes,
    buildNotes: report.buildNotes,
    repairs: report.repairs,
    warnings: report.warnings,
    triangles: report.assetMeta?.triangle_count ?? null,
    outputDir: report.outputDir,
    error: report.error?.slice(0, 600),
  };
}

function signedDuration(seconds: number) {
  return `${seconds > 0 ? "+" : "−"}${formatDuration(Math.abs(seconds))}`;
}

interface Operation {
  id: string;
  registered: Promise<void>;
  stopped: boolean;
  startedAt: number;
  providers: AllProviderSettings;
  speed: RunSpeed;
}

/** Fast trades the extra review rounds and higher effort for a quicker result; Quality keeps them. */
type RunSpeed = "fast" | "quality";
const SPEED_KEY = "triduo.speed";

/** How many times a run screenshots or renders its result and asks for corrections. */
function reviewRounds(operation: Operation) {
  return operation.speed === "fast" ? 1 : REVIEW_ROUNDS;
}

const AGENT_LABELS: Record<AgentType, string> = {
  gemini: "GEMINI",
  chatgpt: "CHATGPT",
  claude: "CLAUDE",
};

const ALL_AGENTS: AgentType[] = ["gemini", "chatgpt", "claude"];
const PROVIDER_SETTINGS_KEY = "triduo.provider-settings";
const SIDEBAR_KEY = "triduo.sidebar-open";
const FIGMA_TOKEN_KEY = "triduo.figma-token";
/** A Figma design link; the run reads its frame and builds to it. */
/** macOS draws its own traffic-light window buttons over the top bar. */
const IS_MAC = /Macintosh|Mac OS X/.test(navigator.userAgent);

const FIGMA_LINK = /figma\.com\/(?:design|file|proto)\/[A-Za-z0-9]+/i;

/** One run in the library, as the sidebar lists it. */
interface RunSummary {
  id: string;
  title: string;
  startedAt: string;
  updatedAt: string;
  outcome?: "running" | "done" | "failed" | "stopped";
}

/** Everything needed to show a past run again and keep refining it. */
/** One message the user sent in a run, and how its work ended once a later message followed. */
interface Turn {
  text: string;
  summary?: string;
  /** The commander's answer when the message was a question rather than a change. */
  reply?: string;
  replyFrom?: AgentType;
}

/** The progress steps a run shows, and the stages each covers. */
const PROGRESS_STEPS: { label: string; stages: Stage[] }[] = [
  { label: "Plan", stages: ["planning"] },
  { label: "Build", stages: ["coding"] },
  { label: "Check", stages: ["deploying", "error"] },
];

interface RunRecord extends RunSummary {
  mission: string;
  purpose: Purpose;
  workspaceDir: string | null;
  appliedFiles: Record<string, string>;
  status: string;
  stage: Stage;
  plan: string;
  tasks: WorkerTask[];
  artifacts: GeneratedArtifact[];
  assetMeta: AssetMeta | null;
  outputDir: string;
  warnings: Notice[];
  error: Notice | null;
  seconds: number | null;
  turns?: Turn[];
}

/** Starting points on the home screen. */
const EXAMPLE_PROMPTS = [
  { label: "Landing page", prompt: "Build a landing page for a small neighborhood bakery: a header with the name and menu, six featured breads with prices, opening hours, a map section, and a reservation form. It must look clean on phones." },
  { label: "React app", prompt: "Build a habit tracker web app with Vite, React, and TypeScript. Users add habits, check them off each day, see a weekly streak chart, and their data stays in localStorage. Cover the habit logic with Vitest tests." },
  { label: "Roblox model", prompt: "Create a cute low-poly spaceship 3D model for a Roblox game: a round body, two wings, a glass cockpit, and engine exhausts at the back, painted bright blue and white." },
  { label: "Cinematic scene", prompt: "Create a cinematic Blender scene of a rainy Japanese alley at night: small shops on both sides, neon signs reflected on the wet ground, power lines, a vending machine, and a camera at eye level looking down the alley." },
];

/** "3 min ago", "Yesterday", or a date, for library entries. */
function formatWhen(iso: string) {
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return "";
  const minutes = Math.round((Date.now() - time) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  if (minutes < 48 * 60) return "Yesterday";
  return new Date(time).toLocaleDateString();
}

/** A short library title: the first sentence of the request, without "make me…" endings or a tool preamble. */
function shortTitle(title: string) {
  let text = title.split(/(?<=[.!?。])\s|\r?\n/)[0].trim();
  text = text.replace(/^(?:blender\s*)?python\s*스크립트로\s*/i, "");
  text = text.replace(/\s*(?:을|를)?\s*(?:만들어\s*줘|만들어\s*주세요|만들어|해\s*줘|해\s*주세요|짜\s*줘)[.!?\s]*$/, "");
  text = text.replace(/^(?:please\s+)?(?:build|create|make)\s+(?:me\s+)?/i, "").replace(/[.!?。]+$/, "");
  return text ? text[0].toUpperCase() + text.slice(1) : title;
}

/** What a run made, read from its request: shown as a small tag beside the time. */
function runKind(title: string) {
  if (/blender|3d|모델|씬|scene|asset|에셋|roblox/i.test(title)) return "3D";
  if (/웹|web|html|react|page|페이지|사이트|site|landing/i.test(title)) return "Web";
  if (/api|server|서버|cli|python|script/i.test(title)) return "Code";
  return "";
}

const OUTCOME_LABELS: Record<NonNullable<RunSummary["outcome"]>, string> = {
  running: "Running", done: "Finished", failed: "Failed", stopped: "Stopped",
};

/** Library groups by when a run last changed: Today, Yesterday, Previous 7 days, Older. */
function libraryGroup(iso: string) {
  const time = new Date(iso);
  if (!Number.isFinite(time.getTime())) return "Older";
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const day = new Date(time);
  day.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - day.getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "Previous 7 days";
  return "Older";
}

/** The time for today's and yesterday's runs, the date for older ones. */
function libraryWhen(iso: string) {
  const time = new Date(iso);
  if (!Number.isFinite(time.getTime())) return "";
  const group = libraryGroup(iso);
  return group === "Today" || group === "Yesterday"
    ? time.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : time.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** A program Triduo uses to build or check a kind of project, as check_prerequisites reports it. */
interface Prerequisite {
  id: "blender" | "node" | "browser" | "python" | "cargo" | "dotnet";
  label: string;
  needed_for: string;
  found: boolean;
  detail: string;
  install_url: string;
}

/** Programs most projects use; a missing one shows on the Setup button. */
const CORE_PREREQUISITES: Prerequisite["id"][] = ["blender", "node", "browser"];

/** Which programs a request will likely need, read from its words. A guess, so the user can still run without them. */
function prerequisitesFor(text: string): Prerequisite["id"][] {
  const words = text.toLowerCase();
  const needs: Prerequisite["id"][] = [];
  if (/blender|블렌더|\b3d\b|3d\s*모델|모델링|에셋|\bassets?\b|\bscene\b|장면|\bmesh/.test(words)) needs.push("blender");
  if (/react|vite|next\.?js|\bnpm\b|node\.?js|\bnode\b|typescript|타입스크립트|express|\bvue\b|svelte|angular|노드/.test(words)) needs.push("node");
  if (/\bweb\b|website|웹|html|landing|랜딩|\bpage\b|페이지|사이트|react|\bvue\b|svelte|dashboard|대시보드/.test(words)) needs.push("browser");
  if (/python|파이썬|flask|django|fastapi|pytest/.test(words)) needs.push("python");
  if (/\brust\b|러스트|\bcargo\b/.test(words)) needs.push("cargo");
  if (/c#|\.net\b|dotnet|닷넷|asp\.net/.test(words)) needs.push("dotnet");
  return needs;
}

/** What a Blender result is for. It sets the triangle limits and how much detail the agents aim for. */
type Purpose = "mobile" | "game" | "film";

const PURPOSES: Record<Purpose, { label: string; description: string; asset: number; scene: number; guidance: string }> = {
  mobile: {
    label: "Roblox & mobile games",
    description: "Kept light so it runs well on phones.",
    asset: 10_000,
    scene: 500_000,
    guidance: "The user builds for Roblox and mobile games: keep shapes simple and readable at small sizes, use few materials, and prefer simple procedural colors to heavy node trees.",
  },
  game: {
    label: "PC & console games",
    description: "Balanced detail for Unity, Godot, and other game engines.",
    asset: 25_000,
    scene: 2_000_000,
    guidance: "The user builds for PC and console games: real-time friendly detail, clean silhouettes, and materials that export well.",
  },
  film: {
    label: "Film & still images",
    description: "As much detail as rendering allows. Too heavy for most games.",
    asset: 500_000,
    scene: 5_000_000,
    guidance: "The user builds for film and still renders: add fine bevels, surface detail, and rich procedural materials where the camera looks.",
  },
};

/** Reads what the result is for from words in the request; null when it names no platform or medium. */
function detectPurpose(text: string): Purpose | null {
  const words = text.toLowerCase();
  if (/roblox|로블록스|mobile|모바일|스마트폰|휴대폰|폰\s*게임/.test(words)) return "mobile";
  if (/unity|유니티|unreal|언리얼|godot|고도\s*엔진|steam|스팀|console|콘솔|pc\s*게임/.test(words)) return "game";
  if (/\bfilm\b|\bmovie|cinematic|시네마틱|영상|렌더링|렌더용|still image|일러스트|포스터|poster|wallpaper|배경화면/.test(words)) return "film";
  return null;
}

/** The commander's account of each purpose, so it can match the request to one. */
function describePurpose(purpose: Purpose) {
  const { label, asset, scene, guidance } = PURPOSES[purpose];
  return `${purpose} (${label}): a single asset up to ${asset.toLocaleString("en-US")} triangles, a scene up to ${scene.toLocaleString("en-US")}. ${guidance}`;
}

/**
 * What the commander reads about the result's purpose: the one a benchmark fixes, or all three to choose
 * from when the request decides it.
 */
function purposeRules(fixed: Purpose | null): string[] {
  if (fixed) return [`A 3D result in this run is for ${describePurpose(fixed)} Pass this purpose and its triangle limits to every 3D worker.`];
  return [
    "For a 3D result, choose what it is for from the request. The purposes and their triangle limits are:",
    ...(Object.keys(PURPOSES) as Purpose[]).map((purpose) => `- ${describePurpose(purpose)}`),
    "Choose mobile when the request names Roblox, phones, or mobile games; film for a cinematic shot, poster, wallpaper, illustration, or anything only meant to be rendered and viewed; " +
      "and game for a game asset or scene on PC, console, or an engine such as Unity or Unreal, and whenever the request does not say. A request written in another language follows the same rules.",
    'Write the choice as "purpose" in the delegation JSON, or for a direct Blender script as its first line: # purpose: <mobile, game, or film>. Pass the chosen purpose, its guidance, and its triangle limits to every 3D worker.',
  ];
}

/** The purpose the commander chose in its plan, if it named one. */
function plannedPurpose(plan: string): Purpose | null {
  const match = plan.match(/"purpose"\s*:\s*"(mobile|game|film)"/i) ?? plan.match(/^[ \t]*#[ \t]*purpose:[ \t]*(mobile|game|film)\b/im);
  return match ? match[1].toLowerCase() as Purpose : null;
}
const PROVIDER_NAMES: Record<AgentType, string> = { gemini: "Gemini", chatgpt: "ChatGPT", claude: "Claude" };

function loadProviderSettings(): AllProviderSettings {
  const defaults: AllProviderSettings = {
    gemini: { model: "", effort: "auto", fast: false },
    chatgpt: { model: "", effort: "auto", fast: false },
    claude: { model: "", effort: "auto", fast: false },
  };
  try {
    const stored: Partial<AllProviderSettings> | null = JSON.parse(localStorage.getItem(PROVIDER_SETTINGS_KEY) ?? "null");
    const legacy: Partial<Record<AgentType, string>> | null = JSON.parse(localStorage.getItem("triduo.provider-models") ?? "null");
    for (const agent of ALL_AGENTS) {
      const saved = stored?.[agent];
      const model = saved?.model ?? legacy?.[agent];
      defaults[agent] = {
        model: typeof model === "string" && /^[a-z0-9][a-z0-9_.:-]{0,120}$/i.test(model) ? model : "",
        effort: parseEffort(saved?.effort) ?? "auto",
        fast: saved?.fast === true,
      };
    }
  } catch {
    // Keep defaults when preferences cannot be read.
  }
  return defaults;
}
const CLAUDE_PLAN_NOTICE = "Claude needs a paid plan (Pro or Max). Free accounts can’t connect.";
/** Shown once before the first run: what Triduo is, and whose rules the AI accounts follow. */
const AI_NOTICE_KEY = "triduo.ai-notice-seen";
const PROVIDER_TERMS: { name: string; url: string }[] = [
  { name: "Google (Gemini)", url: "https://geminicli.com/docs/tos-privacy" },
  { name: "OpenAI (ChatGPT, Codex)", url: "https://openai.com/policies/terms-of-use" },
  { name: "Anthropic (Claude)", url: "https://www.anthropic.com/legal/consumer-terms" },
];
/** Repairs per run. Small slips in generated code nearly always clear within four tries. */
const MAX_RETRIES = 4;
/** Repairs by the same agent before another connected agent takes over the failing file. */
const REPAIRS_BEFORE_HANDOFF = 2;

const FOLLOWUP_RULE = [
  "You are the commander who planned this project and assigned its tasks. The user sent a follow-up message after the run.",
  "Decide whether the message asks a question about the result, such as what was built, why, or how to use it, or asks for a change to the code.",
  "For a question, answer it yourself from the [Plan], the [Tasks] and their code, in the language the user wrote in. Keep it short and do not write code blocks.",
  "For a change, pick the task whose files the change concerns, and rewrite the message as one clear instruction for that task's worker, naming the files and what to change.",
  'Reply with only JSON: {"mode":"answer","answer":"..."} or {"mode":"change","task_id":0,"instruction":"..."}.',
].join("\n");

/** What the commander decided to do with a follow-up message. */
type FollowUp =
  | { mode: "answer"; answer: string }
  | { mode: "change"; taskId: number; instruction: string }
  | { mode: "unclear" };

function parseFollowUp(reply: string, taskIds: number[]): FollowUp {
  const json = reply.match(/\{[\s\S]*\}/)?.[0];
  if (!json) return { mode: "unclear" };
  let value: { mode?: unknown; answer?: unknown; task_id?: unknown; instruction?: unknown };
  try {
    value = JSON.parse(json);
  } catch {
    return { mode: "unclear" };
  }
  if (value.mode === "answer" && typeof value.answer === "string" && value.answer.trim()) {
    return { mode: "answer", answer: value.answer.trim() };
  }
  const taskId = Number(value.task_id);
  if (value.mode === "change" && taskIds.includes(taskId)) {
    return { mode: "change", taskId, instruction: typeof value.instruction === "string" ? value.instruction.trim() : "" };
  }
  return { mode: "unclear" };
}

/** A problem shown in plain words, with the raw log kept for "Technical details". */
interface Notice {
  summary: string;
  detail?: string;
}

/** Explains a final verification failure in plain words. */
function failureSummary(message: string, file: string | null, repairs: number) {
  const where = file ? ` in ${file}` : "";
  const tries = repairs ? ` after ${repairs} automatic fix${repairs === 1 ? "" : "es"}` : "";
  if (/blender/i.test(message)) return `The 3D script${where} still had a bug${tries}, so Triduo could not build the model.`;
  if (/invalid generated output|correction/i.test(message)) return `The AI's reply could not be turned into files${tries}.`;
  if (/test/i.test(message)) return `The project's tests still failed${tries}.`;
  if (/build|compile|install|npm|cargo|dotnet/i.test(message)) return `The project still did not build${where}${tries}.`;
  return `Triduo could not finish this run${tries}: ${message}`;
}

/** The generated file at `path`, read from the workers' fenced output blocks. */
function generatedFile(tasks: WorkerTask[], path: string): string | null {
  const wanted = path.replace(/\\/g, "/").toLowerCase();
  for (const { output } of tasks) {
    for (const block of output.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
      const [first, ...rest] = block[1].replace(/^(?:[ \t]*\r?\n)+/, "").split("\n");
      const header = first.match(/file(?:path)?:[ \t]*([^\s*]+)/);
      if (header && header[1].replace(/^[`"]|[`"]$/g, "").replace(/\\/g, "/").toLowerCase() === wanted) return rest.join("\n");
    }
  }
  return null;
}

/**
 * The lines around the failing line of `file`, numbered, so the repairing agent sees the exact code
 * the error points at. Reads Python ("line 12"), TypeScript ("(12,5)"), and compiler (":12:5") styles.
 */
function errorExcerpt(tasks: WorkerTask[], file: string | null, log: string | null) {
  if (!file || !log) return "";
  const contents = generatedFile(tasks, file);
  const name = file.replace(/\\/g, "/").split("/").pop() ?? "";
  // A search-and-replace patch does not hold the whole file, so its line numbers would not match.
  if (!contents || !name || contents.includes("<<<<<<< SEARCH")) return "";
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hits = [...log.matchAll(new RegExp(`${escaped}["']?(?:, line |\\(|:)(\\d+)`, "g"))];
  const line = Number(hits[hits.length - 1]?.[1]);
  if (!line) return "";
  const lines = contents.split("\n");
  const start = Math.max(1, line - 10);
  const end = Math.min(lines.length, line + 10);
  const excerpt = lines.slice(start - 1, end)
    .map((text, index) => `${start + index === line ? ">>" : "  "} ${String(start + index).padStart(5)} | ${text}`).join("\n");
  return `[Code Around Line ${line} of ${file}]\n${excerpt}`;
}
const CORRECTION_FORMAT_ERROR_PREFIX = "Invalid correction response: ";
const FILE_RULE = [
  "Return one Markdown code block per file and leave file writes to Triduo.",
  "Start every block with a workspace-relative path header, such as // file: src/main.ts, # file: scripts/model.py, or /* file: src/styles.css */.",
  "For a new file, return its full contents. For an existing workspace file, return one or more blocks in this exact format under the path header:",
  "<<<<<<< SEARCH\nexact, unique existing lines\n=======\nreplacement lines\n>>>>>>> REPLACE",
  "Match the current on-disk source. Later SEARCH blocks can match changes from earlier blocks in the same file. Omit placeholder comments.",
].join("\n");
/**
 * The bar every result is built to, so a one-line request still comes back as something people would
 * keep using or build on, not a bare demo with the model's default look.
 */
const QUALITY_RULE = [
  "Quality bar: treat a short request as the start of a real product, not a demo. Build what a thoughtful developer would ship from it: " +
    "the features and small conveniences a user would expect, input validation, and empty, loading, and error states. When the request is specific, follow it exactly; add to it, never against it.",
  "Anything with a screen gets a deliberate visual design that suits its subject and audience: a palette, a type hierarchy, a spacing scale, and one or two signature details, written as CSS custom properties. " +
    "Never fall back on the generic default look: a flat gray page with one centered white card, a stock blue button, and system text with no hierarchy.",
  "Finish the details: hover, focus, and active states, short transitions, a friendly empty state, comfortable layouts from 375px phones to wide screens, and real, specific text in the user's language instead of placeholders.",
].join("\n");
const REVIEW_RULE =
  "Inspect all worker outputs for cross-file import mismatches, missing types, or runtime bugs. " +
  "If no changes are needed, return exactly APPROVED on a single line. Otherwise, return only complete corrected file blocks. " +
  "When correcting a worker's pending edit, return the full set of intended changes against the current on-disk file.\n" + FILE_RULE;
const WEB_REVIEW_CHECKS =
  "Review the web page Triduo built and opened in a browser. Compare the attached screenshot and the browser console with the mission. " +
  "Check that the requested content and features are visible; the layout is polished and readable; nothing overlaps, overflows, or is cut off; " +
  "styles, fonts, and images loaded; and the console shows no errors. " +
  "Also judge the design: the page must look deliberately designed for its subject. If it reads as a generic template, such as a flat gray page with one centered white card and a stock blue button, " +
  "treat that as a problem and give it a distinct palette, typography, and detail without changing what it does. Judge what the screenshot and console show. " +
  "If the page meets the mission, return exactly VISUAL_OK on a single line.";
const WEB_REVIEW_RULE = `${WEB_REVIEW_CHECKS} Otherwise, return only corrected file blocks.\n${FILE_RULE}`;
/** The last round only judges the corrected page, so every correction is checked once more. */
const WEB_FINAL_RULE = `${WEB_REVIEW_CHECKS} This is the final check of a page that was already corrected, so do not write code. ` +
  "Otherwise reply with ONE line that starts with CHANGES: and names the remaining problems in one sentence.";

/** Where users report problems: the public releases repository, so no Triduo server is needed. */
const ISSUES_URL = "https://github.com/jhdaniel111217/triduo-releases/issues/new";

/**
 * Opens a GitHub issue form filled with the error, for the user to read and submit themselves.
 * The user's home folder is replaced with ~ so the report does not carry their account name.
 */
async function reportProblem(notice: Notice, request: string) {
  const version = await getVersion().catch(() => "unknown");
  const hide = (text: string) => text.replace(/[A-Za-z]:\\Users\\[^\\\s"']+/gi, "~").replace(/\/(?:Users|home)\/[^/\s"']+/g, "~");
  const detail = hide(notice.detail ?? "").slice(-4000);
  const body = [
    `**Triduo version:** ${version}`,
    `**System:** ${navigator.userAgent.match(/Windows NT [\d.]+|Mac OS X [\d_]+|Linux/)?.[0] ?? "unknown"}`,
    "", "**What I asked for:**", hide(request).slice(0, 600) || "(not recorded)",
    "", "**What happened:**", hide(notice.summary),
    ...(detail ? ["", "<details><summary>Technical details</summary>", "", "```", detail, "```", "</details>"] : []),
  ].join("\n");
  const url = `${ISSUES_URL}?${new URLSearchParams({ title: hide(notice.summary).slice(0, 120), body })}`;
  await openUrl(url);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function isAgent(value: unknown): value is AgentType {
  return typeof value === "string" && ALL_AGENTS.some((agent) => agent === value);
}

function parseEffort(value: unknown): ReasoningEffort | undefined {
  const effort = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh") return effort;
  if (effort === "extra") return "xhigh";
}

function parseDelegation(plan: string, participants: AgentType[], mission: string): DelegationPlan | null {
  const json = plan.trim().match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i)?.[1] ?? plan.trim();
  let parsed: { mode?: unknown; architecture?: unknown; review_effort?: unknown; tasks?: unknown };
  try {
    parsed = JSON.parse(json);
  } catch {
    if (/"mode"\s*:\s*"delegate"/.test(json)) throw new Error("The Commander returned invalid delegation JSON.");
    return null;
  }
  if (parsed?.mode !== "delegate") return null;
  if (!Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
    throw new Error("The Commander must assign at least one delegation task.");
  }
  const assigned = new Set<AgentType>();
  const tasks = parsed.tasks.map((task: unknown, id: number): WorkerTask => {
    if (!task || typeof task !== "object") throw new Error(`Delegation task ${id + 1} is invalid.`);
    const fields = task as { agent?: unknown; role?: unknown; prompt?: unknown; depends_on?: unknown; effort?: unknown };
    const agent = typeof fields.agent === "string" ? fields.agent.trim().toLowerCase() : "";
    if (!isAgent(agent) || !participants.includes(agent)) {
      throw new Error(`Delegation task ${id + 1} requires an enabled agent.`);
    }
    if (assigned.has(agent)) throw new Error(`The Commander assigned more than one task to ${agent}.`);
    assigned.add(agent);
    const dependencies = fields.depends_on === undefined ? [] : fields.depends_on;
    if (!Array.isArray(dependencies)) throw new Error(`Task ${agent} needs a depends_on array.`);
    const dependsOn = dependencies.map((value: unknown) => {
      const dependency = typeof value === "string" ? value.trim().toLowerCase() : "";
      if (!isAgent(dependency) || dependency === agent) {
        throw new Error(`Task ${agent} has an invalid dependency.`);
      }
      return dependency;
    });
    return {
      id, agent, dependsOn: [...new Set(dependsOn)], effort: parseEffort(fields.effort),
      assignedRole: typeof fields.role === "string" && fields.role.trim() ? fields.role : "Implementation",
      prompt: typeof fields.prompt === "string" && fields.prompt.trim() ? fields.prompt : mission,
      output: "",
      feedbackInput: "",
    };
  });
  const architecture = typeof parsed.architecture === "string" ? parsed.architecture.trim() : "";
  return { architecture, tasks, reviewEffort: parseEffort(parsed.review_effort) };
}

function orderTasks(tasks: WorkerTask[]): WorkerTask[] {
  const agents = new Set(tasks.map(({ agent }) => agent));
  for (const task of tasks) {
    const missing = task.dependsOn.find((agent) => !agents.has(agent));
    if (missing) throw new Error(`Task ${task.agent} depends on unassigned agent ${missing}.`);
  }
  const ordered: WorkerTask[] = [];
  const finished = new Set<AgentType>();
  let pending = tasks;
  while (pending.length) {
    const ready = pending.filter((task) => task.dependsOn.every((agent) => finished.has(agent)));
    if (ready.length === 0) {
      throw new Error(`The Commander created a dependency cycle involving ${pending.map(({ agent }) => agent).join(", ")}.`);
    }
    ordered.push(...ready);
    ready.forEach(({ agent }) => finished.add(agent));
    pending = pending.filter(({ agent }) => !finished.has(agent));
  }
  return ordered;
}

async function executeTasks(
  tasks: WorkerTask[],
  stopped: () => boolean,
  execute: (task: WorkerTask, upstream: { agent: AgentType; output: string }[]) => Promise<string>,
  updateProgress: (running: AgentType[], completed: WorkerTask[]) => void,
): Promise<WorkerTask[]> {
  const ordered = orderTasks(tasks);
  const pending = new Map<AgentType, Promise<void>>();
  const running = new Set<AgentType>();
  const outputs = new Map<AgentType, string>();
  let failure: Error | undefined;

  const currentTasks = () => tasks.map((task) => ({ ...task, output: outputs.get(task.agent) ?? "" }));
  function reportProgress() {
    if (!stopped()) updateProgress([...running], currentTasks());
  }

  async function runTask(task: WorkerTask) {
    await Promise.all(task.dependsOn.map((agent) => pending.get(agent)));
    if (stopped() || failure) return;
    running.add(task.agent);
    reportProgress();
    try {
      const upstream = task.dependsOn.map((agent) => ({ agent, output: outputs.get(agent)! }));
      const output = await execute(task, upstream);
      if (!stopped()) outputs.set(task.agent, output);
    } catch (error) {
      failure ??= new Error(`${AGENT_LABELS[task.agent]} · ${errorMessage(error)}`);
    } finally {
      running.delete(task.agent);
      reportProgress();
    }
  }

  for (const task of ordered) pending.set(task.agent, runTask(task));
  await Promise.all(pending.values());
  if (failure) throw failure;
  return currentTasks();
}

function payloadOf(tasks: WorkerTask[]): [AgentType, string][] {
  return tasks.map(({ agent, output }) => [agent, output]);
}

function settingsFor(operation: Operation, agent: AgentType, plannedEffort?: ReasoningEffort) {
  const { model, effort, fast } = operation.providers[agent];
  const chosen = effort === "auto" ? (operation.speed === "fast" ? "low" : plannedEffort) : effort;
  return { model: model || undefined, effort: chosen, fast };
}

function requestAgent(
  operation: Operation,
  agent: AgentType,
  roleInstruction: string,
  mission: string,
  workspaceDir: string | null,
  previousOutput: string | null = null,
  effort?: ReasoningEffort,
): Promise<string> {
  return invoke<string>("execute_cli_step", {
    runId: operation.id, agent, roleInstruction, mission, workspaceDir, previousOutput,
    modelSettings: settingsFor(operation, agent, effort),
  });
}

async function mergeCorrections(tasks: WorkerTask[], corrections: string, fallbackIndex: number): Promise<WorkerTask[]> {
  const merged = await invoke<[AgentType, string][]>("merge_output_files", {
    outputs: payloadOf(tasks), corrections, fallbackIndex,
  });
  return tasks.map((task, index) => ({ ...task, output: merged[index][1] }));
}

function reviewApproved(reply: string, token = "APPROVED"): boolean {
  const text = reply.trim();
  const body = text.match(/^```(?:text|plaintext)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i)?.[1] ?? text;
  return new RegExp(`^(?:${token}\\.?|\\*\\*${token}\\.?\\*\\*)$`, "i").test(body.trim());
}

/**
 * True when every file the workers wrote is a Blender Python script. Such runs are built in Blender
 * and their renders are reviewed, which catches integration mistakes more reliably than a code read.
 */
function blenderOnly(tasks: WorkerTask[]) {
  const paths = tasks.flatMap(({ output }) => [...output.matchAll(/^[ \t]*(?:#|\/\/|\/\*|--)[ \t]*file(?:path)?:[ \t]*([^\s*]+)/gm)]
    .map((match) => match[1].replace(/^[`"]|[`"]$/g, "")));
  return paths.length > 0 && paths.every((path) => path.toLowerCase().endsWith(".py"))
    && tasks.some(({ output }) => /^[ \t]*(?:import bpy\b|from bpy\b)/m.test(output));
}

/** Paths named in file headers of outputs that a correction changed. */
function changedFiles(before: WorkerTask[], after: WorkerTask[]) {
  const header = /^[ \t]*(?:#|\/\/|\/\*|--|<!--)[ \t]*file(?:path)?:[ \t]*([^\s*]+)/gm;
  return [...new Set(after.flatMap((task, index) => task.output === before[index]?.output
    ? [] : [...task.output.matchAll(header)].map((match) => match[1])))].slice(0, 6);
}

function lastErrorLine(log: string | null) {
  const lines = (log ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? "").slice(0, 300);
}

/** Asks an agent, by default the one that wrote the failing file, to fix a verification error. */
function repairRequest(
  operation: Operation, context: { mission: string; workspaceDir: string | null }, tasks: WorkerTask[], task: WorkerTask, result: DeployResult,
  agent: AgentType = task.agent,
) {
  // Long files are fixed with SEARCH/REPLACE edits: writing a 4,000-line script out again takes minutes.
  // A malformed output has nothing to match, so it is still regenerated whole.
  const malformed = result.message === "Invalid generated output";
  const editRule = malformed ? "" :
    "Fix generated files with SEARCH/REPLACE blocks too, under the file's path header: copy each SEARCH exactly from the current file " +
    "with just enough lines to match one place, and change only what the fix needs. Return a whole file only when it is under 150 lines. ";
  // Every worker's full output is only sent while it is small; otherwise the failing task's files are enough.
  const allOutputs = tasks.map(({ agent, assignedRole, output }) => ({ agent, assignedRole, output }));
  const fullContext = JSON.stringify(allOutputs);
  const previousOutput = malformed || fullContext.length <= 60_000
    ? fullContext
    : JSON.stringify(allOutputs.filter((_, index) => tasks[index] === task));
  return (retryNote = "") => requestAgent(
    operation, agent,
    `Fix the reported verification error. ${FILE_RULE}\n${editRule}Return the changed file blocks only. If the entire output was malformed, regenerate every file block for the affected task. ` +
      `Fix the cause, and check the rest of the file for the same mistake.${retryNote}`,
    [
      context.mission,
      result.failed_file ? `[Affected File]\n${result.failed_file}` : "",
      `[Verification Error]\n${result.error_log}`,
      errorExcerpt(tasks, result.failed_file, result.error_log),
    ].filter(Boolean).join("\n\n"),
    context.workspaceDir,
    previousOutput,
    task.effort ?? "medium",
  );
}

async function requestFormattedCorrection(
  operation: Operation,
  tasks: WorkerTask[],
  fallbackIndex: number,
  request: (retryNote?: string) => Promise<string>,
): Promise<WorkerTask[]> {
  const reply = await request();
  if (operation.stopped) return tasks;
  try {
    return await mergeCorrections(tasks, reply, fallbackIndex);
  } catch (error) {
    if (operation.stopped) return tasks;
    const message = errorMessage(error);
    if (!message.startsWith(CORRECTION_FORMAT_ERROR_PREFIX)) throw error;
    const retry = await request(`\nYour previous correction was rejected. ${message} Regenerate the changed files in complete fenced blocks, with a file header inside each block and a closing fence. If a SEARCH block did not match, return that file whole instead of editing it.`);
    if (operation.stopped) return tasks;
    return mergeCorrections(tasks, retry, fallbackIndex);
  }
}

function LightningIcon() {
  return (
    <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13 2.5 4.8 13.6H11l-1 7.9 9.2-11.1h-6.4l.2-7.9Z" />
    </svg>
  );
}

function App() {
  const [mission, setMission] = useState("");
  const [speed, setSpeed] = useState<RunSpeed>(() => {
    try { return localStorage.getItem(SPEED_KEY) === "fast" ? "fast" : "quality"; } catch { return "quality"; }
  });
  const [workspacePath, setWorkspacePath] = useState("");
  const [pickingWorkspace, setPickingWorkspace] = useState(false);
  const [cliReady, setCliReady] = useState<Record<AgentType, boolean>>({
    gemini: false, chatgpt: false, claude: false,
  });
  const [status, setStatus] = useState("Ready");
  const [providers, setProviders] = useState(loadProviderSettings);
  const [modelProvider, setModelProvider] = useState<AgentType>("gemini");
  const [modelsOpen, setModelsOpen] = useState(false);
  const [modelReload, setModelReload] = useState(0);
  const [modelCatalogs, setModelCatalogs] = useState<Partial<Record<AgentType, { model: string; catalog: ModelCatalog }>>>({});
  const [modelLoadErrors, setModelLoadErrors] = useState<Partial<Record<AgentType, string>>>({});
  const modelDialog = useRef<HTMLDialogElement>(null);
  const [geminiStartup, setGeminiStartup] = useState<"checking" | "failed" | null>("checking");
  const [connectingAgent, setConnectingAgent] = useState<AgentType | null>(null);
  const [claudeSignInStarted, setClaudeSignInStarted] = useState(false);
  const [stepStage, setStepStage] = useState<Stage>("idle");
  const [commander, setCommander] = useState<AgentType>("gemini");

  const [enabledWorkers, setEnabledWorkers] = useState<Record<AgentType, boolean>>({
    gemini: false, chatgpt: true, claude: false,
  });
  const [commanderPlanLog, setCommanderPlanLog] = useState("Enter a goal to see the plan and assigned tasks.");
  const [workerTasks, setWorkerTasks] = useState<WorkerTask[]>([]);
  const [deployArtifacts, setDeployArtifacts] = useState<GeneratedArtifact[]>([]);
  const [assetMeta, setAssetMeta] = useState<AssetMeta | null>(null);
  const [outputDir, setOutputDir] = useState("");
  const [editors, setEditors] = useState<Editor[]>([]);
  const [pushing, setPushing] = useState(false);
  const [githubNote, setGithubNote] = useState<{ text: string; url?: string; failed?: boolean } | null>(null);
  const [deployErrorLog, setDeployErrorLog] = useState<Notice | null>(null);
  const [reviewWarnings, setReviewWarnings] = useState<Notice[]>([]);
  const [isRunning, setIsRunning] = useState(false);
  const [totalSeconds, setTotalSeconds] = useState<number | null>(null);
  const [copiedAgent, setCopiedAgent] = useState<number | null>(null);
  const benchmarkDialog = useRef<HTMLDialogElement>(null);
  const setupDialog = useRef<HTMLDialogElement>(null);
  const aiNoticeDialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    let seen = false;
    try { seen = localStorage.getItem(AI_NOTICE_KEY) === "1"; } catch { /* storage unavailable */ }
    if (!seen) aiNoticeDialog.current?.showModal();
  }, []);
  const [prerequisites, setPrerequisites] = useState<Prerequisite[] | null>(null);
  const [checkingSetup, setCheckingSetup] = useState(false);
  /** Programs a run is about to need but cannot find, and how to go on without them. */
  const [setupPrompt, setSetupPrompt] = useState<{ missing: Prerequisite[]; proceed: () => void } | null>(null);
  const missingCore = (prerequisites ?? []).filter(({ id, found }) => !found && CORE_PREREQUISITES.includes(id));
  const [benchmarkSelection, setBenchmarkSelection] = useState<Record<string, boolean>>(
    () => Object.fromEntries(BENCHMARK_CASES.map(({ id }) => [id, true])),
  );
  const [benchmarking, setBenchmarking] = useState(false);
  const [benchmarkCurrent, setBenchmarkCurrent] = useState<string | null>(null);
  const [benchmarkQueue, setBenchmarkQueue] = useState<string[]>([]);
  const [benchmarkRun, setBenchmarkRun] = useState<BenchmarkReport | null>(null);
  const [benchmarkHistory, setBenchmarkHistory] = useState<BenchmarkReport[]>([]);
  const benchmarkStopped = useRef(false);

  const activeOperation = useRef<Operation | null>(null);
  const lastContext = useRef<RunContext | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    try { return localStorage.getItem(SIDEBAR_KEY) !== "false"; } catch { return true; }
  });
  const [teamOpen, setTeamOpen] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [elapsed, setElapsed] = useState(0);
  const threadRef = useRef<HTMLDivElement>(null);
  /** A newer Triduo release, found when the app opens. */
  const [update, setUpdate] = useState<Update | null>(null);
  const [updating, setUpdating] = useState(false);
  const teamAnchor = useRef<HTMLDivElement>(null);
  const [library, setLibrary] = useState<RunSummary[]>([]);
  const [currentRunId, setCurrentRunId] = useState<string | null>(null);
  /** The library entry the current run saves into; null for benchmark runs and before the first run. */
  const runIdentity = useRef<{ id: string; startedAt: string } | null>(null);
  const wasRunning = useRef(false);
  const otherWorkers = ALL_AGENTS.filter((agent) => agent !== commander && enabledWorkers[agent]);
  // The commander always works too: it can take a share of the work or do a small task itself.
  const participants = [commander, ...otherWorkers];
  // Quality runs have a second agent read each worker's code; Fast runs skip that pass.
  const crossReview = speed === "quality" && participants.length >= 2;
  const hasStarted = isRunning || totalSeconds !== null;
  const isHome = !hasStarted && currentRunId === null;
  const [figmaToken, setFigmaToken] = useState(() => {
    try { return localStorage.getItem(FIGMA_TOKEN_KEY) ?? ""; } catch { return ""; }
  });
  const [figmaDraft, setFigmaDraft] = useState("");
  const needsFigmaToken = FIGMA_LINK.test(mission) && !figmaToken;

  function saveFigmaToken() {
    const token = figmaDraft.trim();
    if (!token) return;
    try { localStorage.setItem(FIGMA_TOKEN_KEY, token); } catch {
      // Keep it for this window.
    }
    setFigmaToken(token);
    setFigmaDraft("");
  }
  /** The lead agent plans every run, so a new user connects it before anything else. */
  const needsLeadAccount = !cliReady[commander] && !(commander === "gemini" && geminiStartup === "checking");
  const teamSummary = [commander, ...otherWorkers.filter((agent) => agent !== commander)]
    .map((agent) => PROVIDER_NAMES[agent]).join(" + ");

  // The run timer ticks while work is in progress.
  useEffect(() => {
    if (!isRunning) return;
    const tick = () => {
      const started = activeOperation.current?.startedAt;
      if (started !== undefined) setElapsed(Math.floor((performance.now() - started) / 1000));
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  // A new message scrolls the conversation to its end, as in a chat.
  useEffect(() => {
    const thread = threadRef.current;
    if (thread) thread.scrollTop = thread.scrollHeight;
  }, [turns]);

  // Installed builds look for a newer release once at startup. Offline or a missing release is not an error.
  useEffect(() => {
    if (!import.meta.env.PROD) return;
    let mounted = true;
    check().then((found) => { if (mounted && found) setUpdate(found); }).catch(() => {});
    return () => { mounted = false; };
  }, []);

  async function installUpdate() {
    if (!update || isRunning || updating) return;
    setUpdating(true);
    setStatus(`Downloading Triduo ${update.version}… Triduo restarts when it is installed.`);
    try {
      await update.downloadAndInstall();
      await relaunch();
    } catch (error) {
      setUpdating(false);
      setStatus(`The update could not be installed: ${errorMessage(error)}`);
    }
  }

  useEffect(() => {
    if (!teamOpen) return;
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !teamAnchor.current?.contains(event.target)) setTeamOpen(false);
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setTeamOpen(false);
    }
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [teamOpen]);

  useEffect(() => {
    try { localStorage.setItem(SIDEBAR_KEY, String(sidebarOpen)); } catch {
      // Keep the choice for this window.
    }
  }, [sidebarOpen]);

  useEffect(() => {
    void loadLibrary();
  }, []);

  // Saves the current run to the library when it starts and again when it ends, so the
  // library shows a run in progress and later its result.
  useEffect(() => {
    const started = isRunning && !wasRunning.current;
    const ended = !isRunning && wasRunning.current;
    wasRunning.current = isRunning;
    if ((started || ended) && runIdentity.current && !benchmarking) void saveRunRecord(started ? "running" : undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRunning]);

  async function loadLibrary() {
    try {
      setLibrary(await invoke<RunSummary[]>("list_run_records"));
    } catch {
      // The library is optional; runs still work without it.
    }
  }

  async function saveRunRecord(outcome?: RunSummary["outcome"]) {
    const identity = runIdentity.current;
    const context = lastContext.current;
    if (!identity || !context) return;
    const record: RunRecord = {
      id: identity.id,
      title: context.mission.split(/\r?\n/)[0].slice(0, 80) || "Untitled run",
      startedAt: identity.startedAt,
      updatedAt: new Date().toISOString(),
      outcome: outcome ?? (stepStage === "error" ? "failed" : stepStage === "done" ? "done" : "stopped"),
      mission: context.mission,
      purpose: context.purpose,
      workspaceDir: context.workspaceDir,
      appliedFiles: context.appliedFiles,
      status,
      stage: stepStage,
      plan: commanderPlanLog,
      tasks: workerTasks.map((task) => ({ ...task, feedbackInput: "" })),
      artifacts: deployArtifacts,
      assetMeta,
      outputDir,
      warnings: reviewWarnings,
      error: deployErrorLog,
      seconds: totalSeconds,
      turns,
    };
    try {
      await invoke("save_run_record", { record });
      await loadLibrary();
    } catch (error) {
      setStatus(`The run was not saved to the library · ${errorMessage(error)}`);
    }
  }

  /** Clears the screen back to the home composer. */
  function startNewTask() {
    if (activeOperation.current) return;
    runIdentity.current = null;
    lastContext.current = null;
    setCurrentRunId(null);
    setMission("");
    setTurns([]);
    setWorkerTasks([]);
    setDeployArtifacts([]);
    setAssetMeta(null);
    setOutputDir("");
    setReviewWarnings([]);
    setDeployErrorLog(null);
    setTotalSeconds(null);
    setStepStage("idle");
    setStatus("Ready");
    setCommanderPlanLog("Enter a goal to see the plan and assigned tasks.");
  }

  /** Shows a past run as it ended, ready to refine. */
  async function openRunRecord(id: string) {
    if (activeOperation.current) return;
    try {
      const record = await invoke<RunRecord>("load_run_record", { id });
      runIdentity.current = { id: record.id, startedAt: record.startedAt };
      lastContext.current = {
        mission: record.mission, workspaceDir: record.workspaceDir ?? (record.outputDir || null),
        appliedFiles: record.appliedFiles ?? {}, purpose: record.purpose ?? "game", report: newRunReport(),
      };
      setCurrentRunId(record.id);
      setMission("");
      setTurns(record.turns?.length ? record.turns : [{ text: record.mission }]);
      setWorkerTasks(record.tasks ?? []);
      setDeployArtifacts(record.artifacts ?? []);
      setAssetMeta(record.assetMeta ?? null);
      setOutputDir(record.outputDir ?? "");
      setReviewWarnings(record.warnings ?? []);
      setDeployErrorLog(record.error ?? null);
      setTotalSeconds(record.seconds ?? 0);
      setStepStage(record.stage === "error" || record.stage === "done" ? record.stage : "idle");
      setStatus(record.status || "Ready");
      setCommanderPlanLog(record.plan ?? "");
    } catch (error) {
      setStatus(errorMessage(error));
    }
  }

  async function deleteRunRecord(id: string) {
    try {
      await invoke("delete_run_record", { id });
      if (id === currentRunId) startNewTask();
      await loadLibrary();
    } catch (error) {
      setStatus(errorMessage(error));
    }
  }
  const benchmarkStep = `${Math.max(1, benchmarkQueue.indexOf(benchmarkCurrent ?? "") + 1)}/${benchmarkQueue.length}`;

  function handleSelectCommander(nextCommander: AgentType) {
    setCommander(nextCommander);
    setEnabledWorkers((previous) => ({ ...previous, [nextCommander]: false }));
  }

  function toggleWorker(agent: AgentType) {
    setEnabledWorkers((previous) => ({ ...previous, [agent]: !previous[agent] }));
  }

  async function handleSetupCli(agent: AgentType) {
    if (activeOperation.current || connectingAgent) return;
    setConnectingAgent(agent);
    setStatus(`Connecting ${PROVIDER_NAMES[agent]}… The first time may download a component.`);
    try {
      setStatus(await invoke<string>("setup_cli_agent", { agent }));
    } catch (error) {
      const message = errorMessage(error);
      if (agent === "claude") {
        setStatus(message === "Claude sign-in canceled." ? message : `${message.replace(/\s*$/, "")} ${CLAUDE_PLAN_NOTICE}`);
      } else {
        setStatus(`Account connection failed · ${message}`);
      }
    } finally {
      setConnectingAgent(null);
      setClaudeSignInStarted(false);
    }
  }

  function cancelClaudeSignIn() {
    void invoke("cancel_claude_sign_in").catch((error) => setStatus(errorMessage(error)));
  }

  async function handlePickWorkspace() {
    if (activeOperation.current || pickingWorkspace) return;
    setPickingWorkspace(true);
    try {
      const path = await invoke<string | null>("pick_workspace_folder", {
        currentPath: workspacePath.trim() || null,
      });
      if (path) setWorkspacePath(path);
    } catch (error) {
      setStatus(errorMessage(error));
    } finally {
      setPickingWorkspace(false);
    }
  }

  function handleOpenOutput() {
    void openFolder(outputDir);
  }

  async function handleOpenInEditor(editor: Editor) {
    try {
      await invoke("open_in_editor", { editor: editor.id, folderPath: outputDir });
    } catch (error) {
      setGithubNote({ text: errorMessage(error), failed: true });
    }
  }

  async function handleOpenInBlender() {
    try {
      await invoke("open_in_blender", { folderPath: outputDir });
    } catch (error) {
      setGithubNote({ text: errorMessage(error), failed: true });
    }
  }

  // The push reports on the results card, so the run's own status and history stay as they were.
  async function handlePushToGithub() {
    setPushing(true);
    setGithubNote(null);
    try {
      const url = await invoke<string>("publish_to_github", {
        folderPath: outputDir,
        nameHint: turns[0]?.text ?? "",
        message: turns[turns.length - 1]?.text ?? "",
      });
      setGithubNote({ text: "Pushed to GitHub", url });
      void openUrl(url).catch(() => {});
    } catch (error) {
      setGithubNote({ text: errorMessage(error), failed: true });
    } finally {
      setPushing(false);
    }
  }

  // A new result starts without the previous one's push note.
  useEffect(() => setGithubNote(null), [outputDir]);

  // The editors offered next to Open Folder.
  useEffect(() => {
    invoke<Editor[]>("installed_editors").then(setEditors).catch(() => {});
  }, []);

  useEffect(() => {
    let mounted = true;
    const authListener = listen<string>("agent-auth-status", ({ payload }) => {
      const [agent, ready] = payload.split(":");
      if (!mounted || !isAgent(agent)) return;
      if (agent === "gemini" && ready !== "cached") {
        setGeminiStartup(ready === "error" ? "failed" : null);
      }
      setCliReady((previous) => ({ ...previous, [agent]: ready === "1" || ready === "cached" }));
    });
    void authListener.then(() => {
      if (mounted) return invoke("check_auth_status");
    }).catch(() => {
      if (mounted) setGeminiStartup("failed");
    });
    const setupListener = listen<string>("agent-setup-status", ({ payload }) => setStatus(payload));
    const claudeListener = listen("claude-sign-in-started", () => setClaudeSignInStarted(true));
    return () => {
      mounted = false;
      void authListener.then((unlisten) => unlisten());
      void setupListener.then((unlisten) => unlisten());
      void claudeListener.then((unlisten) => unlisten());
    };
  }, []);

  const providerSettings = providers[modelProvider];
  const selectedModel = providerSettings.model;
  const canLoadGeminiModels = cliReady.gemini && geminiStartup !== "checking";
  const canLoadModels = modelProvider !== "gemini" || canLoadGeminiModels;
  const modelLoadError = modelLoadErrors[modelProvider];
  const geminiModel = providers.gemini.model;
  const chatgptModel = providers.chatgpt.model;
  const claudeModel = providers.claude.model;
  const providerCatalog = modelCatalogs[modelProvider];
  const catalogForModel = providerCatalog?.model === selectedModel ? providerCatalog.catalog : undefined;
  const modelChoices = providerCatalog?.catalog.models ?? [];
  const modelStatus = !canLoadModels
    ? geminiStartup === "checking" ? "Checking connection…" : "Connect Gemini to list models."
    : modelLoadError ? "Could not load model settings."
    : !catalogForModel ? "Loading model settings…"
    : modelChoices.length === 0 ? "This account returned no selectable models." : "";

  useEffect(() => {
    if (!modelsOpen) return;
    let mounted = true;
    const knownModels = { gemini: geminiModel, chatgpt: chatgptModel, claude: claudeModel };
    for (const agent of [modelProvider]) {
      if (agent === "gemini" && !canLoadGeminiModels) continue;
      const model = knownModels[agent];
      setModelLoadErrors((previous) => ({ ...previous, [agent]: undefined }));
      void invoke<ModelCatalog>("agent_models", { agent, model: model || null }).then((catalog) => {
        if (mounted) setModelCatalogs((previous) => ({ ...previous, [agent]: { model, catalog } }));
      }).catch((error) => {
        if (mounted) setModelLoadErrors((previous) => ({ ...previous, [agent]: errorMessage(error) }));
      });
    }
    return () => { mounted = false; };
  }, [modelsOpen, modelProvider, geminiModel, chatgptModel, claudeModel, canLoadGeminiModels, modelReload]);

  function openModelSettings() {
    setModelProvider(commander);
    setModelsOpen(true);
    modelDialog.current?.showModal();
  }

  // A missing Blender or Node.js shows on the Setup button as soon as Triduo opens.
  useEffect(() => {
    invoke<Prerequisite[]>("check_prerequisites").then(setPrerequisites).catch(() => {});
  }, []);

  useEffect(() => {
    try { localStorage.setItem(SPEED_KEY, speed); } catch {
      // Keep the choice for this window.
    }
  }, [speed]);

  useEffect(() => {
    try { localStorage.setItem(PROVIDER_SETTINGS_KEY, JSON.stringify(providers)); } catch {
      // Keep the selection active in this window.
    }
  }, [providers]);

  function updateProviderSettings(agent: AgentType, update: Partial<ProviderSettings>) {
    setProviders((current) => ({ ...current, [agent]: { ...current[agent], ...update } }));
  }

  function startOperation(stage: Stage): Operation {
    const id = crypto.randomUUID();
    const operation = {
      id,
      registered: invoke<void>("begin_run", { runId: id }),
      stopped: false,
      startedAt: performance.now(),
      providers,
      speed,
    };
    activeOperation.current = operation;
    setTotalSeconds(null);
    setIsRunning(true);
    setStepStage(stage);
    setDeployErrorLog(null);
    setReviewWarnings([]);
    return operation;
  }

  function finishOperation(operation: Operation) {
    if (activeOperation.current !== operation) return;
    activeOperation.current = null;
    void operation.registered.then(() => invoke("end_run", { runId: operation.id })).catch((error) => {
      if (operation.stopped && activeOperation.current === null) {
        setStatus("Run stopped · " + errorMessage(error));
      }
    });
    setTotalSeconds(Math.floor((performance.now() - operation.startedAt) / 1000));
    setIsRunning(false);
    if (operation.stopped) {
      setStepStage("idle");
      setStatus("Run stopped.");
    }
  }

  /** Records a step that did not complete; the user sees the summary and can open the details. */
  function warn(context: RunContext, summary: string, error?: unknown) {
    const detail = error === undefined ? undefined : errorMessage(error);
    context.report.warnings.push(detail ? `${summary} ${detail}` : summary);
    setReviewWarnings((warnings) => [...warnings, { summary, detail }]);
  }

  function showError(error: unknown, summary?: string) {
    const message = errorMessage(error);
    setStepStage("error");
    setDeployErrorLog({ summary: summary ?? `Triduo could not finish this run: ${message.split(/\r?\n/)[0].slice(0, 200)}`, detail: message });
    setStatus(summary ?? message);
  }

  function deploy(operation: Operation, context: RunContext, tasks: WorkerTask[], visualRevision = false) {
    return invoke<DeployResult>("auto_deploy_outputs", {
      runId: operation.id,
      mission: context.mission,
      outputs: payloadOf(tasks),
      workspaceDir: context.workspaceDir,
      appliedFiles: context.appliedFiles,
      visualRevision,
      purpose: context.purpose,
    });
  }

  async function critiqueAsset(
    context: RunContext, tasks: WorkerTask[], result: DeployResult, operation: Operation, feedback?: string,
    roundsLeft = reviewRounds(operation),
  ): Promise<string> {
    const sources = result.blender_sources;
    const owner = tasks[sources[0].owner];
    const rounds = reviewRounds(operation);
    const recheck = roundsLeft < rounds;
    // The last round only judges the corrected build, so every rebuild is checked once more.
    const finalCheck = recheck && roundsLeft === 1;
    const round = rounds - roundsLeft + 1;
    enterPhase(context.report, "visual");
    setStatus(finalCheck
      ? `Visual review · ${AGENT_LABELS[owner.agent]} is making the final check of the corrected Blender views…`
      : recheck
        ? `Visual review · ${AGENT_LABELS[owner.agent]} is re-checking the corrected Blender views…`
        : `Visual review · ${AGENT_LABELS[owner.agent]} is checking the three Blender views…`);
    const previewPath = await join(result.output_dir, "preview_sheet.png");
    if (operation.stopped) return "";
    const ask = (retryNote?: string) => invoke<string | null>("critique_3d_render", {
      runId: operation.id,
      agent: owner.agent,
      modelSettings: settingsFor(operation, owner.agent, context.reviewEffort ?? "low"),
      mission: [
        ...new Set([context.mission, ...sources.map((source) => tasks[source.owner].prompt)]),
        feedback ? `[Refinement Request]\n${feedback}` : "",
      ].filter(Boolean).join("\n\n"),
      previewPath,
      assetMetaJson: JSON.stringify(result.asset_meta),
      bpyCode: sources.map(({ path, contents }) => `# file: ${path}\n${contents}`).join("\n\n"),
      finalCheck,
      retryNote: retryNote ?? null,
    });
    let revision = await ask();
    if (operation.stopped) return "";
    // The reviewer answers with small SEARCH/REPLACE edits rather than a rewritten script, which keeps a
    // correction quick. Edits that do not match the scripts go back to the reviewer once.
    let edited: { path: string; contents: string }[] | null = null;
    for (let attempt = 0; revision !== null && !finalCheck && revision.includes("<<<<<<< SEARCH"); attempt += 1) {
      try {
        edited = await invoke<{ path: string; contents: string }[]>("apply_script_edits", {
          sources: sources.map(({ path, contents }) => ({ path, contents })),
          reply: revision,
        });
        break;
      } catch (error) {
        if (attempt > 0 || operation.stopped) throw new Error(`The visual review's edits did not match the scripts: ${errorMessage(error)}`);
        setStatus(`Visual review · ${AGENT_LABELS[owner.agent]} is redoing edits that did not match the scripts…`);
        revision = await ask(
          ` Your previous edits could not be applied:\n${errorMessage(error)}\nCopy every SEARCH block exactly from the current script, with enough lines to match only one place.`,
        );
        if (operation.stopped) return "";
      }
    }
    if (revision === null) {
      context.report.visualReview = "passed";
      context.report.reviewNotes.push(`Visual round ${round}: approved`);
      return `${result.message} · Visual review passed${recheck ? " after correction" : ""}`;
    }
    if (finalCheck) {
      const note = revision.replace(/^CHANGES:\s*/, "");
      context.report.visualReview = "unresolved";
      context.report.reviewNotes.push(`Visual round ${round}: still asked for ${note}`);
      return `${result.message} · Visual review still asked for changes: ${note}`;
    }
    const reason = revision.match(/^[ \t]*#[ \t]*review:[ \t]*(.+)$/im)?.[1].trim() ?? "changes without a stated reason";
    const editedPaths = edited && edited.length > 1 ? ` (${edited.map(({ path }) => path).join(" and ")})` : "";
    context.report.reviewNotes.push(`Visual round ${round}: corrected ${reason}${editedPaths}`);

    const fence = "```";
    let correction: string;
    let file: DeployResult["blender_sources"][number] | undefined;
    if (edited) {
      const first = edited[0].path;
      file = sources.find(({ path }) => path === first);
      correction = edited.map(({ path, contents }) => `${fence}python\n# file: ${path}\n${contents}\n${fence}`).join("\n\n");
    } else {
      // A whole corrected script, which a reviewer may still send.
      const fenceEnd = revision.indexOf("\n");
      const body = revision.slice(fenceEnd + 1).trimStart();
      const header = body.match(/^(?:#|\/\/|--)\s*file(?:path)?:[ \t]*([^\r\n]+)\r?\n/);
      file = header
        ? sources.find(({ path }) => path === header[1].trim().replace(/^[`"]|[`"]$/g, "").replace(/\\/g, "/"))
        : sources.length === 1 ? sources[0] : undefined;
      correction = `${revision.slice(0, fenceEnd + 1)}# file: ${file?.path}\n${body.slice(header?.[0].length ?? 0)}`;
    }
    if (!file) throw new Error("Visual review did not identify an existing Blender script.");
    let revisedTasks = await mergeCorrections(tasks, correction, file.owner);
    if (operation.stopped) return "";
    setStatus("Rebuilding the Blender asset with the visual correction…");
    let revised = await deploy(operation, context, revisedTasks, true);
    if (operation.stopped) return "";
    // A correction that does not build gets one repair from its author. If that fails too, the
    // previous build, which already passed verification, stays in place.
    if (!revised.success && revised.error_log) {
      const repairIndex = revised.failed_output_index ?? file.owner;
      const task = revisedTasks[repairIndex];
      if (task) {
        context.report.repairs += 1;
        context.report.buildNotes.push(`Visual correction repair (round ${round}): ${lastErrorLine(revised.error_log)}`);
        enterPhase(context.report, "repair");
        setStatus(`Repairing the visual correction · ${AGENT_LABELS[task.agent]} is addressing the build error…`);
        revisedTasks = await requestFormattedCorrection(
          operation, revisedTasks, repairIndex, repairRequest(operation, context, revisedTasks, task, revised),
        );
        if (operation.stopped) return "";
        enterPhase(context.report, "visual");
        setStatus("Rebuilding the Blender asset with the repaired visual correction…");
        revised = await deploy(operation, context, revisedTasks, true);
        if (operation.stopped) return "";
      }
    }
    if (!revised.success) {
      context.report.visualReview = "unresolved";
      context.report.reviewNotes.push(`Visual round ${round}: the correction did not build (${lastErrorLine(revised.error_log) || revised.message}); kept the previous build`);
      return `${result.message} · The visual correction did not build, so the previous verified build was kept`;
    }
    context.appliedFiles = revised.applied_files;
    setWorkerTasks(revisedTasks);
    setDeployArtifacts(revised.artifacts);
    setAssetMeta(revised.asset_meta);
    context.report.visualReview = "corrected";
    context.report.assetMeta = revised.asset_meta;
    if (roundsLeft > 1 && revised.asset_meta && revised.blender_sources.length) {
      return critiqueAsset(context, revisedTasks, revised, operation, feedback, roundsLeft - 1);
    }
    return `${revised.message} · Rebuilt with the visual correction (not re-checked)`;
  }

  /**
   * Screenshots the page and asks the commander to judge it. Returns null when it passes, corrected tasks
   * for a correction, or, on the final check, the remaining problems as text.
   */
  async function reviewWebPage(
    context: RunContext, tasks: WorkerTask[], operation: Operation, feedback?: string, recheck = false, finalCheck = false,
  ): Promise<WorkerTask[] | string | null> {
    const reviewer = commander;
    setStatus(finalCheck
      ? `Web review · ${AGENT_LABELS[reviewer]} is making the final check of the corrected page…`
      : recheck
        ? `Web review · ${AGENT_LABELS[reviewer]} is re-checking the corrected page…`
        : `Web review · ${AGENT_LABELS[reviewer]} is checking the page in a browser…`);
    const request = (retryNote = "") => invoke<string>("review_web_ui", {
      runId: operation.id,
      agent: reviewer,
      workspaceDir: context.workspaceDir,
      modelSettings: settingsFor(operation, reviewer, context.reviewEffort ?? "low"),
      prompt: [
        (finalCheck ? WEB_FINAL_RULE : WEB_REVIEW_RULE) + retryNote,
        `[Mission]\n${context.mission}`,
        feedback ? `[Refinement Request]\n${feedback}` : "",
        `[Current Files]\n${JSON.stringify(tasks.map(({ agent, assignedRole, output }) => ({ agent, assignedRole, output })))}`,
      ].filter(Boolean).join("\n\n"),
    });
    const reply = await request();
    if (operation.stopped || reviewApproved(reply, "VISUAL_OK")) return null;
    if (finalCheck) {
      const line = reply.split(/\r?\n/).map((text) => text.trim()).find((text) => text && !text.startsWith("```"));
      return (line ?? "The reviewer did not approve the corrected page.").replace(/^CHANGES:\s*/i, "").slice(0, 400);
    }
    const fallbackIndex = Math.max(0, tasks.findIndex((task) => task.agent === reviewer));
    return requestFormattedCorrection(operation, tasks, fallbackIndex, (retryNote) => retryNote ? request(retryNote) : Promise.resolve(reply));
  }

  async function runAutoDeploy(
    context: RunContext, initialTasks: WorkerTask[], operation: Operation, feedback?: string,
    webReviewsLeft = reviewRounds(operation),
  ): Promise<void> {
    let tasks = initialTasks;
    const { report } = context;
    const repairsByTask = new Map<number, number>();
    for (let attempt = 0; attempt <= MAX_RETRIES && !operation.stopped; attempt += 1) {
      enterPhase(report, "verify");
      setStepStage("deploying");
      setDeployErrorLog(null);
      setStatus(attempt === 0 ? "Writing files and verifying the workspace…" : `Checking the fix (${attempt}/${MAX_RETRIES})…`);
      let result = await deploy(operation, context, tasks);
      context.appliedFiles = result.applied_files;

      if (result.output_dir) context.workspaceDir = report.outputDir = result.output_dir;
      report.assetMeta = result.asset_meta;
      if (operation.stopped) return;
      if (result.output_dir) setOutputDir(result.output_dir);
      setDeployArtifacts(result.artifacts);
      setAssetMeta(result.asset_meta);
      if (result.success) {
        let summary = result.message;
        report.testSuites = result.tests.length;
        const meta = result.asset_meta;
        if (meta?.decimated) {
          report.buildNotes.push(`Reduced to ${meta.triangle_count.toLocaleString("en-US")} triangles` +
            (meta.source_triangle_count ? ` from ${meta.source_triangle_count.toLocaleString("en-US")}` : ""));
        }
        if (meta?.shared_copies) {
          report.buildNotes.push(`${meta.shared_copies.toLocaleString("en-US")} repeated objects share one stored shape`);
        }
        if (result.asset_meta && result.blender_sources.length) {
          try {
            summary = await critiqueAsset(context, tasks, result, operation, feedback);
          } catch (error) {
            if (!operation.stopped) {
              report.visualReview = "failed";
              warn(context, "The visual check could not finish, so the last verified build was kept.", error);
            }
          }
        } else if (webReviewsLeft > 0 && result.web_preview) {
          // A correction goes through the usual verification and repair loop, then the next round
          // screenshots the corrected page, so a fix that breaks the layout is caught too.
          enterPhase(report, "visual");
          const recheck = webReviewsLeft < reviewRounds(operation);
          const finalCheck = recheck && webReviewsLeft === 1;
          const round = reviewRounds(operation) - webReviewsLeft + 1;
          try {
            const revised = await reviewWebPage(context, tasks, operation, feedback, recheck, finalCheck);
            if (operation.stopped) return;
            if (typeof revised === "string") {
              report.webReview = "unresolved";
              report.reviewNotes.push(`Web round ${round}: still asked for ${revised}`);
              summary = `${summary} · Web review still asked for changes: ${revised}`;
            } else if (revised) {
              report.webReview = "corrected";
              report.reviewNotes.push(`Web round ${round}: corrected ${changedFiles(tasks, revised).join(", ") || "the page"}`);
              setWorkerTasks(revised);
              setStatus("Applying the web review corrections…");
              return runAutoDeploy(context, revised, operation, feedback, webReviewsLeft - 1);
            } else {
              report.webReview = "passed";
              report.reviewNotes.push(`Web round ${round}: approved`);
              summary = `${summary} · Web review passed${recheck ? " after correction" : ""}`;
            }
          } catch (error) {
            if (!operation.stopped) {
              report.webReview = "failed";
              warn(context, "The page check in the browser could not finish; the page itself was built.", error);
            }
          }
        }
        if (operation.stopped) return;
        report.outcome = "done";
        setStepStage("done");
        setStatus(summary);
        return;
      }

      const repairIndex = result.failed_output_index ?? tasks.findIndex((task) => task.agent === result.failed_agent);
      const task = tasks[repairIndex];
      if (!task || !result.error_log || attempt === MAX_RETRIES) {
        report.outcome = "failed";
        report.error = [result.message, result.failed_file, result.error_log].filter(Boolean).join(" · ");
        showError(result.error_log || result.message, failureSummary(result.message, result.failed_file, attempt));
        return;
      }

      // The same slip can stump the agent that made it, so after two tries another connected agent takes over.
      const triesOnFile = (repairsByTask.get(repairIndex) ?? 0) + 1;
      repairsByTask.set(repairIndex, triesOnFile);
      const helper = triesOnFile > REPAIRS_BEFORE_HANDOFF
        ? [commander, ...participants].find((agent) => agent !== task.agent && cliReady[agent]) ?? task.agent
        : task.agent;
      report.repairs += 1;
      report.buildNotes.push(`Repair ${attempt + 1}${result.failed_file ? ` (${result.failed_file})` : ""}` +
        `${helper !== task.agent ? ` by ${AGENT_LABELS[helper]}` : ""}: ${result.message} · ${lastErrorLine(result.error_log)}`);
      enterPhase(report, "repair");
      setStepStage("coding");
      setStatus(`Polishing · ${AGENT_LABELS[helper]} is fixing a small bug${result.failed_file ? ` in ${result.failed_file}` : ""} (${attempt + 1}/${MAX_RETRIES})…`);
      const requestRepair = repairRequest(operation, context, tasks, task, result, helper);
      if (result.message === "Invalid generated output") {
        const correction = await requestRepair();
        if (operation.stopped) return;
        tasks = tasks.map((item, index) => index === repairIndex ? { ...item, output: correction } : item);
      } else {
        tasks = await requestFormattedCorrection(operation, tasks, repairIndex, requestRepair);
      }
      if (!operation.stopped) setWorkerTasks(tasks);
    }
  }

  async function reviewTasks(context: RunContext, tasks: WorkerTask[], plan: string, operation: Operation) {
    setStatus(`Review · ${AGENT_LABELS[commander]} is checking cross-file integration…`);
    try {
      const reply = await requestAgent(
        operation, commander, REVIEW_RULE, context.mission, context.workspaceDir,
        JSON.stringify(tasks.map(({ agent, assignedRole, output }) => ({ agent, assignedRole, output }))),
        context.reviewEffort ?? "low",
      );
      if (operation.stopped) return tasks;
      setCommanderPlanLog(`${plan}\n\n[Review]\n${reply.trim()}`);
      if (reviewApproved(reply)) return tasks;
      const reviewTask: WorkerTask = {
        id: Math.max(...tasks.map(({ id }) => id)) + 1,
        agent: commander,
        assignedRole: "Cross-review additions",
        effort: context.reviewEffort ?? "low",
        prompt: context.mission,
        output: "",
        feedbackInput: "",
        dependsOn: [],
      };
      const reviewed = await mergeCorrections([...tasks, reviewTask], reply, tasks.length);
      return reviewed.filter((task) => task.id !== reviewTask.id || task.output.trim());
    } catch (error) {
      if (!operation.stopped) warn(context, "The cross-check between agents could not finish; the build went on without it.", error);
      return tasks;
    }
  }

  async function checkSetup() {
    setCheckingSetup(true);
    try {
      const found = await invoke<Prerequisite[]>("check_prerequisites");
      setPrerequisites(found);
      return found;
    } catch (error) {
      setStatus(`Could not check installed programs · ${errorMessage(error)}`);
      return null;
    } finally {
      setCheckingSetup(false);
    }
  }

  function openSetup() {
    setSetupPrompt(null);
    setupDialog.current?.showModal();
    void checkSetup();
  }

  /**
   * Checks again for the programs a run needs, right before it starts, so a missing Blender or Node.js
   * is reported now instead of after the agents spent minutes writing code. Returns true to go on.
   */
  async function setupReady(needs: Prerequisite["id"][], proceed: () => void) {
    if (needs.length === 0) return true;
    const found = await checkSetup();
    const missing = (found ?? []).filter(({ id, found: installed }) => needs.includes(id) && !installed);
    if (missing.length === 0) return true;
    setSetupPrompt({ missing, proceed });
    setupDialog.current?.showModal();
    return false;
  }

  function continueWithoutSetup() {
    const proceed = setupPrompt?.proceed;
    setupDialog.current?.close();
    setSetupPrompt(null);
    proceed?.();
  }

  async function handleStartCommand(skipSetupCheck = false) {
    if (activeOperation.current || connectingAgent || pickingWorkspace) return;
    const goal = mission.trim();
    if (!goal) {
      setStatus("Enter a project goal.");
      return;
    }
    if (participants.length === 0) {
      setStatus("Select at least one agent to implement the task.");
      return;
    }
    // Without the lead agent the run would fail at planning; connect it first and keep the request.
    if (needsLeadAccount) {
      await handleSetupCli(commander);
      return;
    }
    if (needsFigmaToken) {
      setStatus("Add a Figma access token above so Triduo can read the linked design.");
      return;
    }
    if (!skipSetupCheck && !await setupReady(prerequisitesFor(goal), () => void handleStartCommand(true))) return;
    setMission("");
    await runMission(goal, workspacePath.trim() || null, null);
  }

  /** Plans, builds, verifies, and reviews one mission, and reports what happened. */
  async function runMission(
    goal: string, workspaceDir: string | null, purpose: Purpose | null, quiet = false,
  ): Promise<RunReport> {
    const report = newRunReport();
    setTurns([{ text: goal }]);
    // Without a fixed purpose the commander chooses one in its plan; the request's own words are the fallback.
    const context: RunContext = {
      mission: goal, workspaceDir, appliedFiles: {}, purpose: purpose ?? detectPurpose(goal) ?? "game", report, quiet,
    };
    // Each run from the composer is a new library entry; benchmark runs stay out of the library.
    const identity = quiet ? null : { id: `run-${Date.now()}`, startedAt: new Date().toISOString() };
    runIdentity.current = identity;
    setCurrentRunId(identity?.id ?? null);
    setTeamOpen(false);
    lastContext.current = context;
    const operation = startOperation("planning");
    enterPhase(report, "plan");
    setCommanderPlanLog(`${AGENT_LABELS[commander]} is planning the task…`);
    setWorkerTasks([]);
    setDeployArtifacts([]);
    setAssetMeta(null);
    setOutputDir("");
    setStatus(`Plan · ${AGENT_LABELS[commander]} is preparing the task…`);
    try {
      await operation.registered;
      if (operation.stopped) return report;
      // A linked Figma frame becomes a written spec in the mission, so every worker and reviewer builds to it.
      if (FIGMA_LINK.test(goal) && !context.mission.includes("[Figma Design]")) {
        setStatus(`Plan · ${AGENT_LABELS[commander]} is reading the Figma design…`);
        const spec = await invoke<string>("read_figma_design", {
          runId: operation.id, agent: commander, request: goal, token: figmaToken,
          modelSettings: settingsFor(operation, commander, "low"),
        });
        if (operation.stopped) return report;
        context.mission = `${goal}\n\n[Figma Design]\n${spec.trim()}`;
        setStatus(`Plan · ${AGENT_LABELS[commander]} is preparing the task…`);
      }
      const brief = context.mission;
      const instructions = [
        "You are the architecture commander. Choose a direct implementation for a simple task or delegate a multi-file or mixed-stack task.",
        "Users often describe what they want in one line. Before you plan, expand the request into what a strong product would include, by the quality bar below. " +
          "For anything with a screen, decide one design direction: palette with hex values, fonts, layout concept, tone, and signature details. " +
          "When delegating, put that design direction and the expected features in architecture so every worker builds the same product; when implementing directly, build to it yourself.",
        QUALITY_RULE,

        `Allowed implementation agents and run settings: ${participants.map((agent) => {
          const { model, effort, fast } = operation.providers[agent];
          return `${agent} (${model || "provider default"}, ${effort === "auto" ? "choose effort" : `fixed ${effort} effort`}${fast ? ", Fast requested" : ""})`;
        }).join(", ")}.`,
        `For direct implementation, output code blocks only. ${FILE_RULE} Use import bpy for Blender Python.`,
        "For delegation, output only one JSON object with this shape: " +
          '{"mode":"delegate","architecture":"shared design and concrete integration contract","review_effort":"low","tasks":[{"agent":"allowed agent","role":"implementation role","prompt":"specific instructions","effort":"medium","depends_on":[]}]}.',
        "Assign at most one task per agent and one owner per file. Design work to start in parallel by default. Split along boundaries that can be agreed in this plan.",
        "Put the shared integration contract in architecture. Triduo sends it to every worker at the start. Include relevant paths, interfaces, conventions, or fixed layout coordinates. Each worker prompt should define what that worker owns.",
        "Use depends_on only if a worker needs another assigned worker’s actual completed output as input and you cannot specify the needed information in the shared contract. Shared interfaces, shared coordinates, final assembly, and final review alone do not require a wait. Use [] whenever the worker can start from the plan. Avoid dependency cycles.",
        "For a 3D worker, request complete Blender Python code using import bpy. Coordinate units, placement, connection points, and scene ownership up front so workers can model independently whenever possible.",
        "Tell every 3D worker to keep each script compact, at most about 800 lines: build repeated things such as trees, rocks, windows, furniture, and lights " +
          "with functions, loops, and small data tables with seeded random variation instead of writing each one out. A long script takes minutes to write and to repair.",
        "Triduo installs dependencies, builds, and runs each project's standard test command (npm test, cargo test, pytest, or dotnet test), and sends failures back for repair. For software, have the owning worker include focused automated tests for the core behavior.",
        "Triduo opens a web page (an index.html, built first when package.json has a build script) in a browser and reviews a screenshot and the console. For a web project, have the owning worker include the page entry and its styling.",
        "Users open a web page without a build step by double-clicking index.html, and browsers block ES modules and local fetches on file://. " +
          "For such a page, tell every worker that writes browser JavaScript to use classic <script src> tags loaded in dependency order, no type=\"module\", no import or export, and no fetch of local files, " +
          "and to share code through one global object such as window.App. Tests load those scripts with require(): each script ends with " +
          "if (typeof module === \"object\" && module.exports) module.exports = { ... }; and package.json has no \"type\": \"module\". Triduo sends a page that uses module scripts back for repair.",
        "When the request mentions Docker, containers, or deploying a server or backend, have the owning worker add a Dockerfile and a .dockerignore at the project root " +
          "that build and run the app with a small official base image, copy the dependency manifest before the source so installs are cached, and EXPOSE the port the app listens on. " +
          "When Docker is running on the user's computer, Triduo builds the image and sends a failed build back for repair.",
        ...purposeRules(purpose),
        "Triduo treats Blender output that defines a camera as a cinematic scene: it keeps its layout up to the purpose's scene limit, and previews through that camera with the scene lighting. " +
          "Output without a camera is a single asset: Triduo centers it on the floor and reduces it to the purpose's asset limit. For an environment or shot, assign one worker to create the camera.",
        "The triangle limit is shared by every Blender script in the run. Above it, Triduo decimates every mesh evenly, which blurs the hero subject along with the fill. " +
          "For a scene, aim for about half the purpose's scene limit in total: give each worker an explicit share in its prompt, spend most of it where the camera looks, " +
          "and keep repeated fill such as trees, rocks, and grass low-poly. " +
          "Tell each worker that places repeated objects to build only 3 to 5 shape variants of each kind and place every copy as a linked duplicate of a variant, " +
          "bpy.data.objects.new(name, variant_mesh) with its own location, rotation, and scale, never a copied or rebuilt mesh per copy. " +
          "In a scene above 700,000 triangles Triduo keeps such copies sharing one mesh, so each variant is stored once.",
        "For a Blender scene, ask each worker for production-level detail in what the camera sees: facades with windows, frames, trims, and fixtures rather than plain boxes; " +
          "a filled background so the view does not end at a blank wall or empty space; procedural node materials with surface variation such as brick, tile, wood grain, wear, and grime instead of flat colors; " +
          "and set dressing that tells the mission's story. Spend detail where the camera looks and keep distant fill simple but not blank. " +
          "Triduo's visual review checks the camera view in flat gray, so plain shapes hidden by darkness or fog will be sent back.",
        "Choose effort for each worker and review_effort for cross-file and visual review. Use low for routine work and quick drafts, medium for standard implementation, high for genuinely complex work, and xhigh only when the mission calls for unusually deep reasoning. Avoid raising effort across the whole run for a single hard task.",
        "Balance parallel tasks by expected completion time, accounting for the selected models and requested effort. Treat Gemini as the usual fast choice for large output and start Claude with a smaller, clearly bounded task. Give the largest or most complex task to the fastest suitable agent.",
        operation.speed === "fast"
          ? "This is a Fast run: the user wants a good result quickly rather than the most polished one. Use low effort and review_effort. " +
            "Spread the work across every allowed agent in parallel with depends_on [], keep each worker's output compact, and for Blender prefer simple procedural materials and fewer, well-placed details over exhaustive set dressing."
          : "",
      ].filter(Boolean).join("\n");
      const plan = await requestAgent(operation, commander, instructions, brief, context.workspaceDir, null, "medium");
      if (operation.stopped) return report;
      setCommanderPlanLog(plan);
      if (!purpose) context.purpose = plannedPurpose(plan) ?? context.purpose;

      const delegation = parseDelegation(plan, participants, goal);
      context.reviewEffort = delegation?.reviewEffort;
      let tasks: WorkerTask[];
      if (!delegation) {
        // The commander wrote the code in its planning reply, so that time is implementation, not planning.
        if (report.current) report.current.name = "execute";
        tasks = [{ id: 0, agent: commander, assignedRole: "Direct implementation", prompt: goal, output: plan, feedbackInput: "", dependsOn: [] }];
      } else {
        tasks = delegation?.tasks ?? [{ id: 0, agent: participants[0], assignedRole: "Implementation", prompt: goal, output: "", feedbackInput: "", dependsOn: [] }];
        enterPhase(report, "execute");
        setStepStage("coding");
        setWorkerTasks(tasks);
        tasks = await executeTasks(
          tasks,
          () => operation.stopped,
          (task, upstream) => requestAgent(
            operation, task.agent, `Assigned role: ${task.assignedRole}\n${QUALITY_RULE}\nFollow the design direction and features in the shared plan.\n${FILE_RULE}\nOutput code blocks only.`,
            [
              brief,
              delegation?.architecture ? `[Shared Implementation Plan]\n${delegation.architecture}` : "",
              task.prompt !== goal ? `[Assigned Task]\n${task.prompt}` : "",
            ].filter(Boolean).join("\n\n"),
            context.workspaceDir, upstream.length ? JSON.stringify(upstream) : null,
            task.effort ?? "medium",
          ),
          (running, current) => {
            setWorkerTasks(current);
            if (running.length) {
              const completed = current.filter(({ output }) => Boolean(output)).length;
              setStatus(`Execute ${completed}/${current.length} complete · ${running.map((agent) => AGENT_LABELS[agent]).join(", ")} working…`);
            }
          },
        );
        if (operation.stopped) return report;
        if (operation.speed === "quality" && participants.length >= 2 && !blenderOnly(tasks)) {
          enterPhase(report, "review");
          tasks = await reviewTasks(context, tasks, plan, operation);
        }
      }
      if (operation.stopped) return report;
      setWorkerTasks(tasks);
      await runAutoDeploy(context, tasks, operation);
    } catch (error) {
      if (!operation.stopped) {
        report.outcome = "failed";
        report.error = errorMessage(error);
        showError(error);
      }
    } finally {
      if (operation.stopped) report.outcome = "stopped";
      enterPhase(report, null);
      finishOperation(operation);
    }
    return report;
  }

  async function loadBenchmarkHistory() {
    try {
      const reports = await invoke<BenchmarkReport[]>("list_benchmark_reports", { limit: 10 });
      setBenchmarkHistory(reports.filter((item) => typeof item?.id === "string" && Array.isArray(item.results)));
    } catch (error) {
      setStatus(errorMessage(error));
    }
  }

  async function saveBenchmark(report: BenchmarkReport) {
    try {
      await invoke("save_benchmark_report", { report });
    } catch (error) {
      setStatus(`Benchmark report not saved · ${errorMessage(error)}`);
    }
  }

  /** Runs the selected cases one after another in fresh workspaces and saves a report after each one. */
  async function runBenchmark(skipSetupCheck = false) {
    if (activeOperation.current || benchmarking || connectingAgent || pickingWorkspace) return;
    const cases = BENCHMARK_CASES.filter(({ id }) => benchmarkSelection[id]);
    if (cases.length === 0) return;
    if (participants.length === 0) {
      setStatus("Select at least one agent to implement the task.");
      return;
    }
    if (!skipSetupCheck) {
      const needs = [...new Set(cases.flatMap((test) => test.needs))];
      if (!await setupReady(needs, () => void runBenchmark(true))) return;
    }
    const startedAt = new Date();
    const report: BenchmarkReport = {
      id: `bench-${startedAt.toISOString().replace(/[:.]/g, "-")}`,
      startedAt: startedAt.toISOString(),
      finished: false,
      settings: { commander, workers: participants, commanderSelfWork: true, crossReview, speed, providers },
      results: [],
    };
    benchmarkStopped.current = false;
    setBenchmarkQueue(cases.map(({ id }) => id));
    setBenchmarking(true);
    setBenchmarkRun(report);
    try {
      for (const test of cases) {
        if (benchmarkStopped.current) break;
        setBenchmarkCurrent(test.id);
        setMission(test.prompt);
        const started = performance.now();
        // Every case runs with the same limits, so scores stay comparable between benchmarks.
        const run = await runMission(test.prompt, null, "game", true);
        report.results = [...report.results, benchmarkResult(test, run, (performance.now() - started) / 1000)];
        setBenchmarkRun({ ...report });
        await saveBenchmark(report);
      }
      report.finished = !benchmarkStopped.current;
      setBenchmarkRun({ ...report });
      await saveBenchmark(report);
      const passed = report.results.filter((result) => result.passed).length;
      let cleanup = "";
      try {
        const removed = await invoke<number>("prune_benchmark_outputs", { keep: BENCHMARK_KEPT_RUNS });
        if (removed) cleanup = ` · deleted ${removed} old benchmark folder${removed === 1 ? "" : "s"}`;
      } catch (error) {
        cleanup = ` · old benchmark folders not deleted: ${errorMessage(error)}`;
      }
      setStatus(`Benchmark ${report.finished ? "finished" : "stopped"} · ${passed}/${report.results.length} passed${cleanup}`);
    } finally {
      setBenchmarkCurrent(null);
      setBenchmarking(false);
      void loadBenchmarkHistory();
    }
  }

  async function openFolder(folderPath: string) {
    try {
      await invoke("open_folder_in_explorer", { folderPath });
    } catch (error) {
      setStatus(errorMessage(error));
    }
  }

  async function handleSendFeedback(taskId: number, text: string) {
    if (activeOperation.current || connectingAgent) return;
    const index = workerTasks.findIndex(({ id }) => id === taskId);
    const task = workerTasks[index];
    const context = lastContext.current;
    const feedback = text.trim();
    if (!task || !feedback || !context) return;

    context.report = newRunReport();
    context.quiet = false;
    const operation = startOperation("coding");
    try {
      await operation.registered;
      if (operation.stopped) return;
      setStatus(`Refine · ${AGENT_LABELS[task.agent]} is applying your feedback…`);
      const requestRefinement = (retryNote = "") => requestAgent(
        operation, task.agent, `Apply the feedback. ${FILE_RULE} Return only the changed file blocks.${retryNote}`,
        [`[Original Mission]\n${context.mission}`, `[Refinement Request]\n${feedback}`].join("\n\n"),
        context.workspaceDir, task.output, task.effort ?? "medium",
      );
      const updated = await requestFormattedCorrection(operation, workerTasks, index, requestRefinement);
      if (operation.stopped) return;
      const tasks = updated.map((item) => item.id === taskId ? { ...item, feedbackInput: "" } : item);
      setWorkerTasks(tasks);
      await runAutoDeploy(context, tasks, operation, feedback);
    } catch (error) {
      if (!operation.stopped) showError(error);
    } finally {
      finishOperation(operation);
    }
  }

  function handleStop() {
    benchmarkStopped.current = true;
    const operation = activeOperation.current;
    if (!operation) return;
    operation.stopped = true;
    finishOperation(operation);
  }

  async function handleCopyCode(taskId: number, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedAgent(taskId);
      setTimeout(() => setCopiedAgent((copied) => copied === taskId ? null : copied), 1500);
    } catch (error) {
      setStatus(`Could not copy the output · ${errorMessage(error)}`);
    }
  }

  /** The worker whose task a follow-up message most likely concerns, by the words they share. */
  function taskForMessage(text: string) {
    const words = new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
    let best = workerTasks.findIndex(({ agent }) => agent === commander);
    let bestScore = 0;
    workerTasks.forEach((task, index) => {
      const score = (`${task.assignedRole} ${task.prompt}`.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
        .filter((word) => words.has(word)).length;
      if (score > bestScore) { best = index; bestScore = score; }
    });
    return workerTasks[Math.max(0, best)];
  }

  const canRefine = !isHome && !isRunning && lastContext.current !== null && workerTasks.some(({ output }) => output);

  function handleComposerSend() {
    if (isRunning) return;
    const text = mission.trim();
    if (!canRefine) {
      void handleStartCommand();
      return;
    }
    if (sendChange(text)) setMission("");
  }

  /**
   * Adds a follow-up message as a new turn of the thread. The commander reads it first, since only it
   * knows the whole plan: it answers a question itself, or hands a change to the worker that built
   * that part. `direct` skips the commander and sends the change straight to the matching worker.
   */
  function sendChange(text: string, direct = false) {
    const task = taskForMessage(text);
    if (!text || !task || activeOperation.current || connectingAgent) return false;
    setTurns((previous) => [
      ...previous.map((turn, index) => index === previous.length - 1 ? { ...turn, summary: status } : turn),
      { text },
    ]);
    void (direct ? handleSendFeedback(task.id, text) : handleFollowUp(text));
    return true;
  }

  /** Asks the commander whether a follow-up is a question or a change; null when it was stopped or failed. */
  async function routeFollowUp(text: string): Promise<FollowUp | null> {
    const context = lastContext.current;
    if (!context) return null;
    const operation = startOperation("planning");
    setStatus(`Reply · ${AGENT_LABELS[commander]} is reading your message…`);
    try {
      await operation.registered;
      if (operation.stopped) return null;
      const earlier = turns.slice(1).filter(({ reply }) => reply).map(({ text: asked, reply }) => `User: ${asked}\nCommander: ${reply}`);
      const reply = await requestAgent(
        operation, commander, FOLLOWUP_RULE,
        [
          `[Original Mission]\n${context.mission}`,
          `[Plan]\n${commanderPlanLog.slice(0, 12000)}`,
          `[Tasks]\n${JSON.stringify(workerTasks.map(({ id, agent, assignedRole, output }) => ({ task_id: id, agent, role: assignedRole, output: output.slice(0, 12000) })))}`,
          earlier.length ? `[Earlier Questions]\n${earlier.join("\n\n")}` : "",
          `[Message]\n${text}`,
        ].filter(Boolean).join("\n\n"),
        context.workspaceDir, null, "low",
      );
      if (operation.stopped) return null;
      return parseFollowUp(reply, workerTasks.map(({ id }) => id));
    } catch (error) {
      if (!operation.stopped) showError(error, "The commander could not read your message.");
      return null;
    } finally {
      finishOperation(operation);
    }
  }

  async function handleFollowUp(text: string) {
    const route = await routeFollowUp(text);
    if (!route) return;
    if (route.mode === "answer") {
      setTurns((previous) => previous.map((turn, index) =>
        index === previous.length - 1 ? { ...turn, reply: route.answer, replyFrom: commander } : turn));
      setStepStage("done");
      setStatus(`${AGENT_LABELS[commander]} answered your question.`);
      return;
    }
    if (route.mode === "change") {
      const instruction = route.instruction && route.instruction !== text ? `${text}\n\n[Commander's Instruction]\n${route.instruction}` : text;
      await handleSendFeedback(route.taskId, instruction);
      return;
    }
    await handleSendFeedback(taskForMessage(text).id, text);
  }

  /** Takes back one earlier change while keeping every change made before and after it. */
  function undoChange(change: string) {
    sendChange(`Undo the earlier change "${change}" and keep every other change.`, true);
  }

  const folderName = workspacePath.trim().replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";

  const composer = (
    <>
      <div className="mission-box">
          <textarea
            className="mission-input"
            rows={2}
            placeholder={canRefine ? "Describe a change to this result" : "For example: a to-do app with a dark theme, or a low-poly spaceship"}
            value={mission}
            onChange={(e) => setMission(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !isRunning) {
                e.preventDefault();
                handleComposerSend();
              }
            }}
          />
        <div className="composer-toolbar">
          <div className="composer-options" ref={teamAnchor}>
            <button type="button" className="composer-plus" aria-label="Options" aria-expanded={teamOpen} disabled={isRunning}
              title={`Folder, team, and speed · ${teamSummary}`} onClick={() => setTeamOpen((open) => !open)}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <line x1="8" y1="3" x2="8" y2="13" />
                <line x1="3" y1="8" x2="13" y2="8" />
              </svg>
            </button>
            {teamOpen && (
              <div className="team-menu composer-menu" role="group" aria-label="Run options">
                {isHome && (
                  <>
                    <span className="team-row-label">Folder</span>
                    <div className="composer-folder">
                      <input
                        id="workspace-path"
                        className="feedback-input"
                        type="text"
                        aria-label="Workspace folder"
                        placeholder="New folder"
                        value={workspacePath}
                        onChange={(event) => setWorkspacePath(event.target.value)}
                        disabled={isRunning || pickingWorkspace}
                      />
                      <button type="button" className="btn" onClick={handlePickWorkspace} disabled={isRunning || pickingWorkspace}>
                        Browse
                      </button>
                    </div>
                  </>
                )}
                <span className="team-row-label" id="run-speed">Speed</span>
                <div className="team-options speed-options" role="radiogroup" aria-labelledby="run-speed">
                  {(["fast", "quality"] as const).map((choice) => (
                    <button key={choice} type="button" role="radio" aria-checked={speed === choice} className="team-option" disabled={isRunning}
                      title={choice === "fast"
                        ? "Fast: no code cross-review, one review round, and lighter effort, for a quicker result"
                        : "Quality: a second agent reads the code, up to three review rounds and the effort each task needs"}
                      onClick={() => setSpeed(choice)}>
                      {choice === "fast" ? "Fast" : "Quality"}
                    </button>
                  ))}
                </div>
                <span className="team-row-label" id="team-commander">Commander</span>
                <div className="team-options" role="radiogroup" aria-labelledby="team-commander">
                  {ALL_AGENTS.map((agent) => (
                    <button key={agent} type="button" role="radio" aria-checked={commander === agent}
                      className="team-option" disabled={isRunning} onClick={() => handleSelectCommander(agent)}>
                      {PROVIDER_NAMES[agent]}
                    </button>
                  ))}
                </div>
                <span className="team-row-label" id="team-helpers">Helpers</span>
                <div className="team-options" role="group" aria-labelledby="team-helpers">
                  {ALL_AGENTS.map((agent) => (
                    <button key={agent} type="button" aria-pressed={agent === commander || enabledWorkers[agent]}
                      className="team-option" disabled={isRunning || agent === commander}
                      title={agent === commander ? "Already on the team as the commander" : undefined}
                      onClick={() => toggleWorker(agent)}>
                      {PROVIDER_NAMES[agent]}
                    </button>
                  ))}
                </div>
                <p className="team-note">The commander plans the work and builds part of it. Helpers build the rest at the same time.</p>
              </div>
            )}
          </div>
          {(folderName || speed === "fast") && (
            <div className="composer-chips">
              {folderName && (
                <span className="composer-chip" title={workspacePath}>
                  {folderName}
                  {isHome && !isRunning && (
                    <button type="button" aria-label="Use a new folder instead" onClick={() => setWorkspacePath("")}>×</button>
                  )}
                </span>
              )}
              {speed === "fast" && <span className="composer-chip">Fast</span>}
            </div>
          )}
          <div className="composer-spacer" />
          {!isRunning ? (
            <button type="button" className="composer-send" onClick={handleComposerSend}
              aria-label={canRefine ? "Send" : "Run"} title={canRefine ? "Send" : "Run"}
              disabled={connectingAgent !== null || pickingWorkspace || (!isHome && !mission.trim())}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="8" y1="13" x2="8" y2="3" />
                <polyline points="3.5 7.5 8 3 12.5 7.5" />
              </svg>
            </button>
          ) : (
            <button type="button" className="composer-send stop" onClick={handleStop} aria-label="Stop" title="Stop">
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="1" y="1" width="10" height="10" rx="2" fill="currentColor" /></svg>
            </button>
          )}
        </div>
      </div>
    </>
  );

  return (
    <div className="app-shell">
      <header className={`topbar${IS_MAC ? " mac" : ""}`} data-tauri-drag-region>
        <div className="brand-group">
          <button type="button" className="win-btn sidebar-toggle" aria-label={sidebarOpen ? "Hide the sidebar" : "Show the sidebar"}
            aria-expanded={sidebarOpen} onClick={() => setSidebarOpen((open) => !open)}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
              <line x1="6" y1="2.5" x2="6" y2="13.5" />
            </svg>
          </button>
          <div className="brand-logo" aria-label="Triduo">
            <span aria-hidden="true">tr</span>
            <span className="brand-i" aria-hidden="true">
              ı
              <svg className="brand-dots" viewBox="0 0 10 9" aria-hidden="true">
                <circle cx="5" cy="2.2" r="2.2" />
                <circle cx="2" cy="7" r="1.7" />
                <circle cx="8" cy="7" r="1.7" />
              </svg>
            </span>
            <span aria-hidden="true">duo</span>
          </div>
          <div className={`status-pill ${isRunning ? "active" : ""}${!isRunning && stepStage === "idle" && status === "Ready" ? " idle" : ""}`} role="status" title={status}>
            <span
              className="pulse-dot"
              style={
                stepStage === "error"
                  ? { backgroundColor: "#f43f5e", boxShadow: "0 0 8px #f43f5e" }
                  : stepStage === "done"
                  ? { backgroundColor: "#10b981", boxShadow: "0 0 8px #10b981" }
                  : undefined
              }
            />
            <span className="status-text" style={stepStage === "error" ? { color: "#fda4af" } : undefined}>
              {status}
            </span>
          </div>
          {update && (
            <button type="button" className="update-button" disabled={isRunning || updating} onClick={() => void installUpdate()}
              title={isRunning ? "Available when the current run ends" : `Install Triduo ${update.version} and restart`}>
              {updating ? "Updating…" : `Update to ${update.version}`}
            </button>
          )}
        </div>

        <div className="topbar-actions">
          {!IS_MAC && <div className="win-controls">
            <button
              className="win-btn"
              onClick={() => invoke("window_control", { action: "minimize" })}
              title="Minimize"
            >
              <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4">
                <line x1="2" y1="6" x2="10" y2="6" />
              </svg>
            </button>
            <button
              className="win-btn"
              onClick={() => invoke("window_control", { action: "maximize" })}
              title="Maximize"
            >
              <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4">
                <rect x="2" y="2" width="8" height="8" rx="1" />
              </svg>
            </button>
            <button
              className="win-btn close"
              onClick={() => invoke("window_control", { action: "close" })}
              title="Close"
            >
              <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4">
                <line x1="2.5" y1="2.5" x2="9.5" y2="9.5" />
                <line x1="9.5" y1="2.5" x2="2.5" y2="9.5" />
              </svg>
            </button>
          </div>}
        </div>
      </header>

      {connectingAgent === "claude" && (
        <div className="connect-card" role="status">
          <span className="connect-spinner" aria-hidden="true" />
          <div className="connect-text">
            <strong>{claudeSignInStarted ? "Finish signing in to Claude in your browser" : "Opening Claude sign-in…"}</strong>
            <span>{CLAUDE_PLAN_NOTICE}</span>
          </div>
          {claudeSignInStarted && <button type="button" className="btn" onClick={cancelClaudeSignIn}>Cancel</button>}
        </div>
      )}

      <dialog className="model-settings ai-notice" ref={aiNoticeDialog} aria-labelledby="ai-notice-title"
        onClose={() => { try { localStorage.setItem(AI_NOTICE_KEY, "1"); } catch { /* storage unavailable */ } }}>
        <h2 id="ai-notice-title">Before you start</h2>
        <p>Triduo is built on generative AI: Gemini, ChatGPT, and Claude plan, write, and check your project. AI can be wrong, so review the code and files before you run, ship, or publish them.</p>
        <p>Triduo signs in with your own AI accounts. Each one follows its provider’s terms, and how you use your accounts is up to you. Providers can change what third-party apps may do with a subscription.</p>
        <ul className="ai-notice-terms">
          {PROVIDER_TERMS.map(({ name, url }) => (
            <li key={url}><button type="button" className="result-link" onClick={() => void openUrl(url).catch(() => {})}>{name} terms</button></li>
          ))}
        </ul>
        <form method="dialog"><button className="btn btn-primary" value="ok">Got it</button></form>
      </dialog>

      <dialog className="model-settings" ref={modelDialog} aria-labelledby="model-settings-title"
        onClose={() => setModelsOpen(false)}>
        <div className="model-settings-header">
          <h2 id="model-settings-title">Models</h2>
          <form method="dialog"><button className="btn" value="close">Done</button></form>
        </div>
        <div className="model-provider-tabs" role="group" aria-label="Provider">
          {ALL_AGENTS.map((agent) => (
            <button key={agent} type="button" aria-pressed={modelProvider === agent} onClick={() => setModelProvider(agent)}>
              {PROVIDER_NAMES[agent]}
            </button>
          ))}
        </div>
        <fieldset className="model-settings-fields" disabled={isRunning}>
          <div className="model-setting">
            <label htmlFor="model-setting-model">Model</label>
            <select id="model-setting-model" value={selectedModel} onChange={(event) => {
              updateProviderSettings(modelProvider, { model: event.target.value, fast: false });
            }}>
              <option value="">Provider default</option>
              {selectedModel && !modelChoices.some(({ value }) => value === selectedModel) && (
                <option value={selectedModel}>{selectedModel}</option>
              )}
              {modelChoices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
            {modelStatus && (
              <div className="model-setting-note" role="status" title={modelLoadError ?? undefined}>
                {modelStatus}
                {canLoadModels && (modelLoadError || catalogForModel?.models.length === 0) && (
                  <button type="button" className="model-setting-retry" onClick={() => setModelReload((count) => count + 1)}>Retry</button>
                )}
              </div>
            )}
          </div>
          <div className="model-setting">
            <label htmlFor="model-setting-effort">Reasoning</label>
            <select id="model-setting-effort" value={providerSettings.effort} onChange={(event) => {
              updateProviderSettings(modelProvider, { effort: parseEffort(event.target.value) ?? "auto" });
            }}>
              <option value="auto">Auto · Commander</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="xhigh">XHigh</option>
            </select>
          </div>
          <div className="model-setting model-setting-speed">
            <div>
              <label htmlFor="model-setting-fast">Faster responses</label>
              <p className="model-setting-note" id="model-fast-note">
                {catalogForModel?.fast_available ? providerSettings.fast ? "The provider answers faster; this may use more of your plan allowance." : "Off uses the provider's normal speed."
                  : catalogForModel ? "Unavailable for this model." : "Availability depends on the model."}
              </p>
            </div>
            <button id="model-setting-fast" type="button" className="btn fast-bolt" aria-label="Faster responses"
              aria-pressed={providerSettings.fast} aria-describedby="model-fast-note"
              disabled={!catalogForModel?.fast_available && !providerSettings.fast}
              onClick={() => updateProviderSettings(modelProvider, { fast: !providerSettings.fast })}>
              <LightningIcon />
            </button>
          </div>
        </fieldset>
        {isRunning && <p className="model-setting-note">Settings can be edited after the run ends.</p>}
      </dialog>

      <dialog className="model-settings setup" ref={setupDialog} aria-labelledby="setup-title" onClose={() => setSetupPrompt(null)}>
        <div className="model-settings-header">
          <h2 id="setup-title">{setupPrompt ? "Missing programs" : "Setup"}</h2>
          <div className="benchmark-actions">
            <button type="button" className="btn" disabled={checkingSetup} onClick={() => void checkSetup().then((found) => {
              // Once everything the run needs is installed, the run goes on by itself.
              if (setupPrompt && found && setupPrompt.missing.every(({ id }) => found.find((item) => item.id === id)?.found)) continueWithoutSetup();
            })}>
              {checkingSetup ? "Checking…" : "Check again"}
            </button>
            <form method="dialog"><button className="btn" value="close">{setupPrompt ? "Cancel" : "Done"}</button></form>
          </div>
        </div>
        <p className="model-setting-note">
          {setupPrompt
            ? "This task needs programs that are not installed, so it would fail after the agents write the code. Install them, then select Check again."
            : "Triduo uses these programs to build and check what the agents make. Install only the ones for the kinds of projects you build."}
        </p>
        <ul className="setup-list">
          {(setupPrompt?.missing ?? prerequisites ?? []).map((item) => (
            <li key={item.id} className={item.found ? "setup-found" : "setup-absent"}>
              <span className="setup-mark" aria-hidden="true">{item.found ? "✓" : "✕"}</span>
              <div>
                <strong>{item.label}</strong>
                <small>For {item.needed_for}{item.found && item.detail ? ` · ${item.detail}` : item.found ? "" : " · Not installed"}</small>
              </div>
              {!item.found && (
                <button type="button" className="btn" onClick={() => void openUrl(item.install_url).catch((error) => setStatus(errorMessage(error)))}>
                  Install
                </button>
              )}
            </li>
          ))}
          {!setupPrompt && !prerequisites && <li className="setup-found"><small>Checking installed programs…</small></li>}
        </ul>
        {setupPrompt && (
          <div className="benchmark-run">
            <button type="button" className="btn" onClick={continueWithoutSetup}>Run anyway</button>
          </div>
        )}
      </dialog>

      <dialog className="model-settings benchmark" ref={benchmarkDialog} aria-labelledby="benchmark-title">
        <div className="model-settings-header">
          <h2 id="benchmark-title">Benchmark</h2>
          <div className="benchmark-actions">
            <button type="button" className="btn" onClick={() => void invoke("open_benchmark_folder").catch((error) => setStatus(errorMessage(error)))}>
              Reports folder
            </button>
            <form method="dialog"><button className="btn" value="close">Done</button></form>
          </div>
        </div>
        <p className="model-setting-note benchmark-note">
          Runs each case in a new workspace with the current commander, workers, and models, then checks it against its pass rules.
          Project folders are kept for the last {BENCHMARK_KEPT_RUNS} benchmarks; older ones are deleted and only their scores stay.
        </p>
        <fieldset className="benchmark-cases" disabled={isRunning}>
          <legend>Cases</legend>
          {BENCHMARK_CASES.map((test) => (
            <label key={test.id} className="checkbox-label" title={test.prompt}>
              <input type="checkbox" checked={benchmarkSelection[test.id] ?? false}
                onChange={(event) => setBenchmarkSelection((current) => ({ ...current, [test.id]: event.target.checked }))} />
              {test.title}
            </label>
          ))}
        </fieldset>
        <div className="benchmark-run">
          {benchmarking ? (
            <>
              <span role="status">
                Running {benchmarkStep} · {BENCHMARK_CASES.find(({ id }) => id === benchmarkCurrent)?.title ?? "…"} · {status}
              </span>
              <button type="button" className="btn" onClick={handleStop}>Stop</button>
            </>
          ) : (
            <>
              <span>{participants.length === 0 ? "Select at least one worker first." : `Commander ${AGENT_LABELS[commander]} · Workers ${participants.map((agent) => AGENT_LABELS[agent]).join(", ")}`}</span>
              <button type="button" className="btn btn-primary" onClick={() => void runBenchmark()}
                disabled={isRunning || participants.length === 0 || !BENCHMARK_CASES.some(({ id }) => benchmarkSelection[id])}>
                Run benchmark
              </button>
            </>
          )}
        </div>
        {(() => {
          const shown = benchmarkRun ?? benchmarkHistory[0];
          if (!shown) return <p className="model-setting-note">No benchmark has run yet.</p>;
          const previous = benchmarkHistory.find((item) => item.id < shown.id);
          const passed = shown.results.filter((result) => result.passed).length;
          const total = shown.results.reduce((sum, result) => sum + result.seconds, 0);
          const previousPassed = previous?.results.filter((result) => result.passed).length;
          return (
            <div className="benchmark-report">
              <p className="benchmark-summary">
                <strong>{passed}/{shown.results.length} passed</strong> · {formatDuration(total)}
                {" · "}{new Date(shown.startedAt).toLocaleString()}{shown.finished ? "" : benchmarking && shown === benchmarkRun ? " · in progress" : " · incomplete"}
                {previous && <span> · previous {previousPassed}/{previous.results.length}</span>}
              </p>
              {shown.results.length > 0 && (
                <table>
                  <thead>
                    <tr><th>Case</th><th>Result</th><th>Time</th><th>Tests</th><th>Review</th><th>Repairs</th><th /></tr>
                  </thead>
                  <tbody>
                    {shown.results.map((result) => {
                      const before = previous?.results.find(({ caseId }) => caseId === result.caseId);
                      const review = result.webReview !== "skipped" ? result.webReview : result.visualReview;
                      return (
                        <tr key={result.caseId}>
                          <td>{result.title}</td>
                          <td className={result.passed ? "benchmark-pass" : "benchmark-fail"} title={result.failures.join("\n") || undefined}>
                            {result.passed ? "Pass" : "Fail"}
                            {before && before.passed !== result.passed && <small>{before.passed ? "was Pass" : "was Fail"}</small>}
                            {!result.passed && <small>{result.failures[0]}</small>}
                          </td>
                          <td>
                            {formatDuration(result.seconds)}
                            {before && before.seconds !== result.seconds && (
                              <small className={result.seconds < before.seconds ? "benchmark-pass" : "benchmark-fail"}>
                                {signedDuration(result.seconds - before.seconds)}
                              </small>
                            )}
                          </td>
                          <td>{result.testSuites || "—"}</td>
                          <td title={result.reviewNotes?.join("\n") || undefined}>{review === "skipped" ? "—" : review}</td>
                          <td title={result.buildNotes?.join("\n") || undefined}>
                            {result.repairs}
                            {result.buildNotes?.some((note) => note.startsWith("Reduced")) && <small>decimated</small>}
                          </td>
                          <td>
                            {result.outputDir && (
                              <button type="button" className="model-setting-retry" onClick={() => void openFolder(result.outputDir)}>Open</button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          );
        })()}
      </dialog>

      <div className="app-body">
        {sidebarOpen && (
          <aside className="sidebar" aria-label="Library and settings">
            <button type="button" className="sidebar-new" onClick={startNewTask} disabled={isRunning}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <path d="M11.5 2.5l2 2L6 12H4v-2z" />
                <line x1="2" y1="14.5" x2="14" y2="14.5" />
              </svg>
              New task
            </button>
            <ul className="library-list">
              {library.length === 0 && <li className="library-empty">Finished runs appear here.</li>}
              {library.map((item, index) => {
                const group = libraryGroup(item.updatedAt);
                const kind = runKind(item.title);
                const outcome = item.outcome ?? "stopped";
                return [
                  (index === 0 || libraryGroup(library[index - 1].updatedAt) !== group) && (
                    <li key={`group-${group}`} className="library-group" aria-hidden="true">{group}</li>
                  ),
                <li key={item.id} className={item.id === currentRunId ? "active" : undefined}>
                  <button type="button" className="library-item" disabled={isRunning} title={`${item.title}\n${OUTCOME_LABELS[outcome]} · ${formatWhen(item.updatedAt)}`}
                    onClick={() => void openRunRecord(item.id)}>
                    <span className="library-title">{shortTitle(item.title)}</span>
                    <small>
                      <span className={`library-dot ${outcome}`} aria-label={OUTCOME_LABELS[outcome]} />
                      {outcome === "failed" || outcome === "stopped" ? `${OUTCOME_LABELS[outcome]} · ` : ""}
                      {kind && `${kind} · `}{libraryWhen(item.updatedAt)}
                    </small>
                  </button>
                  <button type="button" className="library-delete" aria-label={`Remove ${item.title} from the library`}
                    disabled={isRunning} onClick={() => void deleteRunRecord(item.id)}>
                    ×
                  </button>
                </li>,
                ];
              })}
            </ul>
            <div className="sidebar-footer">
              <div className="sidebar-accounts" role="group" aria-label="AI accounts">
                {ALL_AGENTS.map((agent) => {
                  const connected = cliReady[agent];
                  const checking = agent === "gemini" && geminiStartup === "checking";
                  const checkFailed = agent === "gemini" && geminiStartup === "failed";
                  const state = agent === connectingAgent || checking ? "pending" : connected ? "on" : "off";
                  return (
                    <button
                      key={agent}
                      type="button"
                      className={`account-chip ${state}`}
                      disabled={isRunning || connectingAgent !== null}
                      onClick={() => handleSetupCli(agent)}
                      title={checking ? "Checking saved Gemini connection"
                        : checkFailed ? "Gemini connection check failed. Click to retry."
                        : agent === connectingAgent ? `Connecting ${PROVIDER_NAMES[agent]}…`
                        : connected ? `${PROVIDER_NAMES[agent]} connected`
                        : agent === "claude" ? CLAUDE_PLAN_NOTICE : `Connect ${PROVIDER_NAMES[agent]}`}
                    >
                      <span className="account-dot" aria-hidden="true" />
                      {PROVIDER_NAMES[agent]}
                    </button>
                  );
                })}
              </div>
              <div className="sidebar-tools">
                <button type="button" className="sidebar-tool" aria-haspopup="dialog" onClick={openModelSettings}>
                  Models
                </button>
                {missingCore.length > 0 && (
                  <button type="button" className="sidebar-tool setup-missing" aria-haspopup="dialog" onClick={openSetup}
                    title={`Not installed: ${missingCore.map(({ label }) => label).join(", ")}`}>
                    {missingCore.length === 1 ? "1 program missing" : `${missingCore.length} programs missing`}
                  </button>
                )}
              </div>
            </div>
          </aside>
        )}
        <div className={`main-column${isHome ? " home" : ""}`}>
          {isHome ? (
            <div className="home-hero">
              <h1>What do you want to build?</h1>
              <p>Describe an app, a web page, or a 3D model. Your AI team plans it, builds it, and checks the result.</p>
              {needsLeadAccount && (
                <div className="home-connect">
                  <span>{commander === "gemini"
                    ? "First, connect Gemini. It is free with a Google account."
                    : `First, connect ${PROVIDER_NAMES[commander]}, the agent that leads your team.`}</span>
                  <button type="button" className="btn btn-primary" disabled={connectingAgent !== null}
                    onClick={() => void handleSetupCli(commander)}>
                    {connectingAgent === commander ? "Connecting…" : `Connect ${PROVIDER_NAMES[commander]}`}
                  </button>
                </div>
              )}
              {needsFigmaToken && (
                <form className="home-connect" onSubmit={(event) => { event.preventDefault(); saveFigmaToken(); }}>
                  <span>
                    To read the Figma design, paste a personal access token from Figma{" "}
                    <button type="button" className="result-link" onClick={() => void openUrl("https://www.figma.com/settings").catch(() => {})}>
                      Settings › Security
                    </button>.
                  </span>
                  <input type="password" className="figma-token" aria-label="Figma access token" placeholder="figd_…"
                    value={figmaDraft} onChange={(event) => setFigmaDraft(event.target.value)} />
                  <button type="submit" className="btn btn-primary" disabled={!figmaDraft.trim()}>Save</button>
                </form>
              )}
              {composer}
              <div className="home-examples">
                {EXAMPLE_PROMPTS.map(({ label, prompt }) => (
                  <button key={label} type="button" className="example-chip" onClick={() => setMission(prompt)}>{label}</button>
                ))}
              </div>
              <p className="home-note">Triduo uses generative AI (Gemini, ChatGPT, and Claude). Results can be wrong, so review the code before you run or publish it.</p>
            </div>
          ) : (
            <>
              <div className="thread" ref={threadRef}>
                <div className="thread-inner">
                  {turns.map((turn, index) => (
                    <div key={index} className="thread-turn">
                      <div className="user-bubble">{turn.text}</div>
                      {turn.reply && (
                        <div className="commander-reply">
                          <span className="commander-reply-from">{AGENT_LABELS[turn.replyFrom ?? commander]} · Commander</span>
                          {turn.reply}
                        </div>
                      )}
                      {index > 0 && canRefine && !turn.reply && !turn.text.startsWith("Undo the earlier change") && (
                        <button type="button" className="turn-undo" onClick={() => undoChange(turn.text)}>Undo this change</button>
                      )}
                      {index < turns.length - 1 && turn.summary && <p className="turn-summary">{turn.summary}</p>}
                    </div>
                  ))}
                  <section className="run-progress" aria-label="Progress">
                    <ol className="progress-steps">
                      {PROGRESS_STEPS.map((step, index) => {
                        const current = PROGRESS_STEPS.findIndex(({ stages }) => stages.includes(stepStage));
                        const state = stepStage === "done" || (current >= 0 && index < current) ? "done"
                          : index === current ? (stepStage === "error" ? "failed" : "active") : "waiting";
                        return (
                          <li key={step.label} className={`progress-step ${state}`}>
                            <span className="progress-icon" aria-hidden="true">{state === "done" ? "✓" : state === "failed" ? "!" : ""}</span>
                            <span>{step.label}</span>
                          </li>
                        );
                      })}
                    </ol>
                    <p className="progress-status" role="status">{status}</p>
                    {workerTasks.length > 0 && (
                      <ul className="progress-workers">
                        {workerTasks.map((task) => (
                          <li key={task.id}>
                            <strong>{PROVIDER_NAMES[task.agent]}</strong>
                            <span>{task.assignedRole}</span>
                            <span className="progress-worker-state">{task.output ? "Written" : isRunning ? "Writing…" : "Not written"}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <p className="progress-time">
                      {isRunning ? `${formatDuration(elapsed)} so far` : totalSeconds !== null ? `Took ${formatDuration(totalSeconds)}` : ""}
                    </p>
                  </section>
                {(deployArtifacts.length > 0 || deployErrorLog || reviewWarnings.length > 0) && (
                  <section className="results-card" aria-labelledby="results-heading">
                    <div className="results-header">
                      <div>
                        <h2 id="results-heading">Workspace results</h2>
                        {assetMeta && (
                          <p className="result-meta" title={`${assetMeta.triangle_count.toLocaleString("en-US")} triangles · ${assetMeta.mesh_count} meshes`}>
                            {assetMeta.mode === "scene" ? "Scene" : "Single asset"} for {PURPOSES[assetMeta.purpose ?? "game"]?.label ?? PURPOSES.game.label}
                            {" · "}{assetMeta.dimensions_meters.map((value) => value.toFixed(2)).join(" × ")} m
                            {assetMeta.decimated && " · Simplified to fit this use"}
                          </p>
                        )}
                        {assetMeta?.engine_warnings?.map((warning) => (
                          <p key={warning} className="result-note failed">{warning}</p>
                        ))}
                      </div>
                      {outputDir && (
                        <div className="result-actions">
                          {assetMeta ? (
                            <button type="button" className="btn" onClick={() => void handleOpenInBlender()}>
                              Open in Blender
                            </button>
                          ) : editors.map((editor) => (
                            <button key={editor.id} type="button" className="btn" onClick={() => void handleOpenInEditor(editor)}>
                              Open in {editor.label}
                            </button>
                          ))}
                          <button type="button" className="btn" disabled={pushing || isRunning} onClick={() => void handlePushToGithub()}
                            title="Commit this folder and push it to a private repository on your GitHub account">
                            {pushing ? "Pushing…" : "Push to GitHub"}
                          </button>
                          <button type="button" className="btn btn-primary" onClick={handleOpenOutput}>
                            Open Folder
                          </button>
                        </div>
                      )}
                    </div>

                    {deployArtifacts.length > 0 && (
                      <ul className="artifact-list" aria-label="Generated files">
                        {deployArtifacts.map((art) => (
                          <li key={art.rel_path} className="artifact-item">
                            <span className="artifact-kind">{art.kind.toUpperCase()}</span>
                            <span className="artifact-name">{art.rel_path}</span>
                            <span className="artifact-meta">
                              {Math.max(1, Math.round(art.size_bytes / 1024))} KB · {art.verified ? "Verified" : "Saved"}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                    {outputDir && <p className="result-path" title={outputDir}>{outputDir}</p>}
                    {githubNote && (
                      <p className={githubNote.failed ? "result-note failed" : "result-note"} role="status">
                        {githubNote.text}
                        {githubNote.url && (
                          <>
                            {" · "}
                            <button type="button" className="result-link" onClick={() => void openUrl(githubNote.url!).catch(() => {})}>
                              {githubNote.url.replace(/^https:\/\//, "")}
                            </button>
                          </>
                        )}
                      </p>
                    )}
                    {reviewWarnings.map((warning, index) => (
                      <div className="result-warning" role="status" key={`${index}-${warning.summary}`}>
                        {warning.summary}
                        {warning.detail && (
                          <details>
                            <summary>Technical details</summary>
                            <pre className="code-viewer">{warning.detail}</pre>
                          </details>
                        )}
                      </div>
                    ))}
                    {deployErrorLog && (
                      <div className="result-error" role="alert">
                        <strong>{deployErrorLog.summary}</strong>
                        <span className="result-error-hint">Describe what to change below and select Refine, or select Run to try again.</span>
                        {deployErrorLog.detail && (
                          <details>
                            <summary>Technical details</summary>
                            <pre className="code-viewer">{deployErrorLog.detail}</pre>
                          </details>
                        )}
                        <button type="button" className="result-link result-report"
                          onClick={() => void reportProblem(deployErrorLog, turns[0]?.text ?? "").catch((error) => setStatus(errorMessage(error)))}>
                          Report this problem
                        </button>
                      </div>
                    )}
                  </section>
                )}

                {hasStarted && (
                  <details className="code-details">
                    <summary>Plan and generated code</summary>
                    <section className="worker-card">
                      <div className="panel-header">
                        <h2 className="panel-title">PLAN · {AGENT_LABELS[commander]}</h2>
                      </div>
                      <pre className="code-viewer">{commanderPlanLog}</pre>
                    </section>

                    {workerTasks.map((task) => (
                      <section key={task.id} className="worker-card">
                        <div className="panel-header">
                          <h2 className="panel-title">
                            {task.agent === commander ? "COMMANDER" : "WORKER"} · {AGENT_LABELS[task.agent]}
                            <span className="role-tag">{task.assignedRole}</span>
                          </h2>
                          <button
                            type="button"
                            className="copy-btn"
                            disabled={!task.output}
                            onClick={() => handleCopyCode(task.id, task.output)}
                          >
                            {copiedAgent === task.id ? "Copied" : "Copy"}
                          </button>
                        </div>
                        <pre className="code-viewer">{task.output}</pre>
                      </section>
                    ))}
                  </details>
                )}
                </div>
              </div>
              <div className="thread-composer">{composer}</div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default App;
