import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { join } from "@tauri-apps/api/path";
import "./App.css";

type AgentType = "gemini" | "chatgpt" | "claude";
type Stage = "idle" | "planning" | "coding" | "deploying" | "done" | "error";

interface WorkerTask {
  id: number;
  agent: AgentType;
  assignedRole: string;
  prompt: string;
  output: string;
  feedbackInput: string;
  dependsOn: AgentType[];
}

interface GeneratedArtifact {
  name: string;
  rel_path: string;
  size_bytes: number;
  verified: boolean;
  kind: "glb" | "fbx" | "blend" | "metadata" | "preview" | "code";
}

interface AssetMeta {
  triangle_count: number;
  decimated: boolean;
  dimensions_meters: [number, number, number];
  mesh_count: number;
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
}

interface RunContext {
  mission: string;
  workspaceDir: string | null;
  appliedFiles: Record<string, string>;
}

interface Operation {
  stopped: boolean;
}

const AGENT_LABELS: Record<AgentType, string> = {
  gemini: "GEMINI",
  chatgpt: "CHATGPT",
  claude: "CLAUDE",
};

const ALL_AGENTS: AgentType[] = ["gemini", "chatgpt", "claude"];
const CLAUDE_PLAN_NOTICE = "Claude Code requires an eligible plan. Free plans can’t connect.";
const MAX_RETRIES = 2;
const FILE_RULE = [
  "Return one Markdown code block per file and leave file writes to Triduo.",
  "Start every block with a workspace-relative path header, such as // file: src/main.ts or # file: scripts/model.py.",
  "For a new file, return its full contents. For an existing workspace file, return one or more blocks in this exact format under the path header:",
  "<<<<<<< SEARCH\nexact, unique existing lines\n=======\nreplacement lines\n>>>>>>> REPLACE",
  "Match the current on-disk source. Later SEARCH blocks can match changes from earlier blocks in the same file. Omit placeholder comments.",
].join("\n");
const REVIEW_RULE =
  "Inspect all worker outputs for cross-file import mismatches, missing types, or runtime bugs. " +
  "If everything is consistent, reply ONLY with APPROVED. " +
  "When correcting a worker's pending edit, return the full set of intended changes against the current on-disk file. " +
  "Output only corrected file blocks.\n" + FILE_RULE;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAgent(value: unknown): value is AgentType {
  return typeof value === "string" && ALL_AGENTS.some((agent) => agent === value);
}

function delegatedTasks(plan: string, participants: AgentType[], mission: string): WorkerTask[] {
  const json = plan.trim().match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i)?.[1] ?? plan.trim();
  let parsed: { mode?: unknown; tasks?: unknown };
  try {
    parsed = JSON.parse(json);
  } catch {
    if (/"mode"\s*:\s*"delegate"/.test(json)) throw new Error("The Commander returned invalid delegation JSON.");
    return [];
  }
  if (parsed?.mode !== "delegate") return [];
  if (!Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
    throw new Error("The Commander must assign at least one delegation task.");
  }
  const assigned = new Set<AgentType>();
  return parsed.tasks.map((task: unknown, id: number): WorkerTask => {
    if (!task || typeof task !== "object") throw new Error(`Delegation task ${id + 1} is invalid.`);
    const fields = task as { agent?: unknown; role?: unknown; prompt?: unknown; depends_on?: unknown };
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
      id, agent, dependsOn: [...new Set(dependsOn)],
      assignedRole: typeof fields.role === "string" && fields.role.trim() ? fields.role : "Implementation",
      prompt: typeof fields.prompt === "string" && fields.prompt.trim() ? fields.prompt : mission,
      output: "",
      feedbackInput: "",
    };
  });
}

function taskWaves(tasks: WorkerTask[]): WorkerTask[][] {
  const agents = new Set(tasks.map(({ agent }) => agent));
  for (const task of tasks) {
    const missing = task.dependsOn.find((agent) => !agents.has(agent));
    if (missing) throw new Error(`Task ${task.agent} depends on unassigned agent ${missing}.`);
  }
  const waves: WorkerTask[][] = [];
  const finished = new Set<AgentType>();
  let pending = tasks;
  while (pending.length) {
    const ready = pending.filter((task) => task.dependsOn.every((agent) => finished.has(agent)));
    if (ready.length === 0) {
      throw new Error(`The Commander created a dependency cycle involving ${pending.map(({ agent }) => agent).join(", ")}.`);
    }
    waves.push(ready);
    ready.forEach(({ agent }) => finished.add(agent));
    pending = pending.filter(({ agent }) => !finished.has(agent));
  }
  return waves;
}

function payloadOf(tasks: WorkerTask[]): [AgentType, string][] {
  return tasks.map(({ agent, output }) => [agent, output]);
}

function requestAgent(
  agent: AgentType,
  roleInstruction: string,
  mission: string,
  workspaceDir: string | null,
  previousOutput: string | null = null,
): Promise<string> {
  return invoke<string>("execute_cli_step", {
    agent, roleInstruction, mission, workspaceDir, previousOutput,
  });
}

async function mergeCorrections(tasks: WorkerTask[], corrections: string, fallbackIndex: number): Promise<WorkerTask[]> {
  const merged = await invoke<[AgentType, string][]>("merge_output_files", {
    outputs: payloadOf(tasks), corrections, fallbackIndex,
  });
  return tasks.map((task, index) => ({ ...task, output: merged[index][1] }));
}

function App() {
  const [mission, setMission] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [pickingWorkspace, setPickingWorkspace] = useState(false);
  const [cliReady, setCliReady] = useState<Record<AgentType, boolean>>({
    gemini: false, chatgpt: false, claude: false,
  });
  const [status, setStatus] = useState("Ready");
  const [connectingAgent, setConnectingAgent] = useState<AgentType | null>(null);
  const [claudeSignInStarted, setClaudeSignInStarted] = useState(false);
  const [stepStage, setStepStage] = useState<Stage>("idle");
  const [commander, setCommander] = useState<AgentType>("gemini");
  const [commanderSelfWork, setCommanderSelfWork] = useState(true);
  const [crossReview, setCrossReview] = useState(true);
  const [enabledWorkers, setEnabledWorkers] = useState<Record<AgentType, boolean>>({
    gemini: false, chatgpt: true, claude: false,
  });
  const [commanderPlanLog, setCommanderPlanLog] = useState("Enter a goal to see the plan and assigned tasks.");
  const [workerTasks, setWorkerTasks] = useState<WorkerTask[]>([]);
  const [deployArtifacts, setDeployArtifacts] = useState<GeneratedArtifact[]>([]);
  const [assetMeta, setAssetMeta] = useState<AssetMeta | null>(null);
  const [outputDir, setOutputDir] = useState("");
  const [deployErrorLog, setDeployErrorLog] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [copiedAgent, setCopiedAgent] = useState<number | null>(null);

  const activeOperation = useRef<Operation | null>(null);
  const lastContext = useRef<RunContext | null>(null);
  const otherWorkers = ALL_AGENTS.filter((agent) => agent !== commander && enabledWorkers[agent]);
  const participants = commanderSelfWork ? [commander, ...otherWorkers] : otherWorkers;
  const canCrossReview = participants.length >= 2;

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
    setStatus(`Connecting ${AGENT_LABELS[agent]}… Initial setup may download a component.`);
    try {
      setStatus(await invoke<string>("setup_cli_agent", { agent }));
    } catch (error) {
      const message = errorMessage(error);
      if (agent === "claude") {
        setStatus(message === "Claude sign-in canceled." ? message : `${message} ${CLAUDE_PLAN_NOTICE}`);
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

  async function handleLaunchTool(tool: string) {
    try {
      setStatus(await invoke<string>("launch_local_tool", { tool }));
    } catch (error) {
      setStatus(errorMessage(error));
    }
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

  async function handleOpenOutput() {
    try {
      await invoke("open_folder_in_explorer", { folderPath: outputDir });
    } catch (error) {
      setStatus(errorMessage(error));
    }
  }

  useEffect(() => {
    const authListener = listen<string>("agent-auth-status", ({ payload }) => {
      const [agent, ready] = payload.split(":");
      if (isAgent(agent)) setCliReady((previous) => ({ ...previous, [agent]: ready === "1" }));
    });
    void authListener.then(() => invoke("check_auth_status")).catch(() => {});
    const setupListener = listen<string>("agent-setup-status", ({ payload }) => setStatus(payload));
    const claudeListener = listen("claude-sign-in-started", () => setClaudeSignInStarted(true));
    return () => {
      void authListener.then((unlisten) => unlisten());
      void setupListener.then((unlisten) => unlisten());
      void claudeListener.then((unlisten) => unlisten());
    };
  }, []);

  function startOperation(stage: Stage): Operation {
    const operation = { stopped: false };
    activeOperation.current = operation;
    setIsRunning(true);
    setStepStage(stage);
    setDeployErrorLog(null);
    return operation;
  }

  function finishOperation(operation: Operation) {
    if (activeOperation.current !== operation) return;
    activeOperation.current = null;
    setIsRunning(false);
    if (operation.stopped) {
      setStepStage("idle");
      setStatus("Run stopped.");
    }
  }

  function showError(error: unknown) {
    const message = errorMessage(error);
    setStepStage("error");
    setDeployErrorLog(message);
    setStatus(message);
  }

  function deploy(context: RunContext, tasks: WorkerTask[], visualRevision = false) {
    return invoke<DeployResult>("auto_deploy_outputs", {
      mission: context.mission,
      outputs: payloadOf(tasks),
      workspaceDir: context.workspaceDir,
      appliedFiles: context.appliedFiles,
      visualRevision,
      openTools: false,
    });
  }

  async function critiqueAsset(
    context: RunContext, tasks: WorkerTask[], result: DeployResult, operation: Operation, feedback?: string,
  ) {
    const sources = result.blender_sources;
    const owner = tasks[sources[0].owner];
    setStatus(`Visual review · ${AGENT_LABELS[owner.agent]} is checking the three Blender views…`);
    const revision = await invoke<string | null>("critique_3d_render", {
      agent: owner.agent,
      mission: [
        ...new Set([context.mission, ...sources.map((source) => tasks[source.owner].prompt)]),
        feedback ? `[Refinement Request]\n${feedback}` : "",
      ].filter(Boolean).join("\n\n"),
      previewPath: await join(result.output_dir, "preview_sheet.png"),
      assetMetaJson: JSON.stringify(result.asset_meta),
      bpyCode: sources.map(({ path, contents }) => `# file: ${path}\n${contents}`).join("\n\n"),
    });
    if (operation.stopped) return "";
    if (revision === null) return `${result.message} · Visual review passed`;

    const fenceEnd = revision.indexOf("\n");
    const body = revision.slice(fenceEnd + 1).trimStart();
    const header = body.match(/^(?:#|\/\/|--)\s*file(?:path)?:[ \t]*([^\r\n]+)\r?\n/);
    const file = header
      ? sources.find(({ path }) => path === header[1].trim().replace(/^[`"]|[`"]$/g, "").replace(/\\/g, "/"))
      : sources.length === 1 ? sources[0] : undefined;
    if (!file) throw new Error("Visual review did not identify an existing Blender script.");

    const correction = `${revision.slice(0, fenceEnd + 1)}# file: ${file.path}\n${body.slice(header?.[0].length ?? 0)}`;
    const revisedTasks = await mergeCorrections(tasks, correction, file.owner);
    if (operation.stopped) return "";
    setStatus("Rebuilding the Blender asset with the visual correction…");
    const revised = await deploy(context, revisedTasks, true);
    if (!revised.success) throw new Error(revised.error_log || revised.message);
    context.appliedFiles = revised.applied_files;
    setWorkerTasks(revisedTasks);
    setDeployArtifacts(revised.artifacts);
    setAssetMeta(revised.asset_meta);
    if (operation.stopped) return "";
    return `${revised.message} · Rebuilt with the visual correction`;
  }

  async function runAutoDeploy(context: RunContext, initialTasks: WorkerTask[], operation: Operation, feedback?: string) {
    let tasks = initialTasks;
    for (let attempt = 0; attempt <= MAX_RETRIES && !operation.stopped; attempt += 1) {
      setStepStage("deploying");
      setDeployErrorLog(null);
      setStatus(attempt === 0 ? "Writing files and verifying the workspace…" : `Verifying repair ${attempt}/${MAX_RETRIES}…`);
      const result = await deploy(context, tasks);
      context.appliedFiles = result.applied_files;

      if (result.output_dir) {
        context.workspaceDir = result.output_dir;
        setOutputDir(result.output_dir);
      }
      if (operation.stopped) return;
      setDeployArtifacts(result.artifacts);
      setAssetMeta(result.asset_meta);
      if (result.success) {
        let summary = result.message;
        if (result.asset_meta && result.blender_sources.length) {
          try {
            summary = await critiqueAsset(context, tasks, result, operation, feedback);
          } catch (error) {
            summary += ` · Visual review or rebuild failed: ${errorMessage(error)}`;
          }
        }
        if (operation.stopped) return;
        void invoke("open_deployed_workspace", {
          workspaceDir: result.output_dir, blender: result.asset_meta !== null,
        }).catch(() => {});
        setStepStage("done");
        setStatus(summary);
        return;
      }

      const repairIndex = result.failed_output_index ?? tasks.findIndex((task) => task.agent === result.failed_agent);
      const task = tasks[repairIndex];
      if (!task || !result.error_log || attempt === MAX_RETRIES) {
        showError(result.error_log || result.message);
        setStatus(result.message);
        return;
      }

      setStepStage("coding");
      setStatus(`Repair ${attempt + 1}/${MAX_RETRIES} · ${AGENT_LABELS[task.agent]} is addressing verification errors…`);
      const correction = await requestAgent(
        task.agent,
        `Fix the reported verification error. ${FILE_RULE}\nReturn the changed file blocks only. If the entire output was malformed, regenerate every file block for the affected task.`,
        [context.mission, result.failed_file ? `[Affected File]\n${result.failed_file}` : "", `[Verification Error]\n${result.error_log}`]
          .filter(Boolean).join("\n\n"),
        context.workspaceDir,
        JSON.stringify(tasks.map(({ agent, assignedRole, output }) => ({ agent, assignedRole, output }))),
      );
      if (operation.stopped) return;
      tasks = result.message === "Invalid generated output"
        ? tasks.map((item, index) => index === repairIndex ? { ...item, output: correction } : item)
        : await mergeCorrections(tasks, correction, repairIndex);
      if (!operation.stopped) setWorkerTasks(tasks);
    }
  }

  async function reviewTasks(context: RunContext, tasks: WorkerTask[], plan: string, operation: Operation) {
    setStatus(`Review · ${AGENT_LABELS[commander]} is checking cross-file integration…`);
    const reply = await requestAgent(
      commander, REVIEW_RULE, context.mission, context.workspaceDir,
      JSON.stringify(tasks.map(({ agent, assignedRole, output }) => ({ agent, assignedRole, output }))),
    );
    if (operation.stopped) return tasks;
    setCommanderPlanLog(`${plan}\n\n[Review]\n${reply.trim()}`);
    if (reply.trim() === "APPROVED") return tasks;
    const reviewTask: WorkerTask = {
      id: Math.max(...tasks.map(({ id }) => id)) + 1,
      agent: commander,
      assignedRole: "Cross-review additions",
      prompt: context.mission,
      output: "",
      feedbackInput: "",
      dependsOn: [],
    };
    const reviewed = await mergeCorrections([...tasks, reviewTask], reply, tasks.length);
    return reviewed.filter((task) => task.id !== reviewTask.id || task.output.trim());
  }

  async function handleStartCommand() {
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

    const context: RunContext = { mission: goal, workspaceDir: workspacePath.trim() || null, appliedFiles: {} };
    lastContext.current = context;
    const operation = startOperation("planning");
    setCommanderPlanLog(`${AGENT_LABELS[commander]} is planning the task…`);
    setWorkerTasks([]);
    setDeployArtifacts([]);
    setAssetMeta(null);
    setOutputDir("");
    setStatus(`Plan · ${AGENT_LABELS[commander]} is preparing the task…`);
    try {
      const instructions = [
        "You are the architecture commander. Choose a direct implementation for a simple task or delegate a multi-file or mixed-stack task.",
        commanderSelfWork ? "" : "The commander is excluded from implementation. Always delegate.",
        `Allowed implementation agents: ${participants.join(", ")}.`,
        `For direct implementation, output code blocks only. ${FILE_RULE} Use import bpy for Blender Python.`,
        "For delegation, output only one JSON object with this shape: " +
          '{"mode":"delegate","architecture":"one-line design","tasks":[{"agent":"allowed agent","role":"implementation role","prompt":"specific instructions","depends_on":[]}]}.',
        "Assign at most one task per agent and one owner per file. In depends_on, list only assigned agents whose outputs this task needs. Use [] for independent tasks. Avoid dependency cycles.",
        "For a 3D worker, request complete Blender Python code using import bpy.",
      ].filter(Boolean).join("\n");
      const plan = await requestAgent(commander, instructions, goal, context.workspaceDir);
      if (operation.stopped) return;
      setCommanderPlanLog(plan);

      let tasks = delegatedTasks(plan, participants, goal);
      const delegated = tasks.length > 0 || !commanderSelfWork;
      if (!delegated) {
        tasks = [{ id: 0, agent: commander, assignedRole: "Direct implementation", prompt: goal, output: plan, feedbackInput: "", dependsOn: [] }];
      } else {
        if (tasks.length === 0) {
          tasks = [{ id: 0, agent: participants[0], assignedRole: "Implementation", prompt: goal, output: "", feedbackInput: "", dependsOn: [] }];
        }
        setStepStage("coding");
        setWorkerTasks(tasks);
        const completed = new Map<AgentType, string>();
        for (const wave of taskWaves(tasks)) {
          if (operation.stopped) return;
          setStatus(`Execute ${completed.size}/${tasks.length} complete · ${wave.map(({ agent }) => AGENT_LABELS[agent]).join(", ")} working…`);
          const replies = await Promise.all(wave.map(async (task) => {
            const upstream = task.dependsOn.map((agent) => ({ agent, output: completed.get(agent) }));
            try {
              const output = await requestAgent(
                task.agent, `Assigned role: ${task.assignedRole}\n${FILE_RULE}\nOutput code blocks only.`,
                task.prompt === goal ? goal : `${goal}\n\n[Assigned Task]\n${task.prompt}`,
                context.workspaceDir, upstream.length ? JSON.stringify(upstream) : null,
              );
              return { agent: task.agent, output };
            } catch (error) {
              return { agent: task.agent, error: errorMessage(error) };
            }
          }));
          if (operation.stopped) return;
          for (const reply of replies) {
            if (reply.error !== undefined) throw new Error(`${AGENT_LABELS[reply.agent]} · ${reply.error}`);
            completed.set(reply.agent, reply.output);
          }
          tasks = tasks.map((task) => ({ ...task, output: completed.get(task.agent) ?? "" }));
          setWorkerTasks(tasks);
        }
        if (crossReview && canCrossReview) tasks = await reviewTasks(context, tasks, plan, operation);
      }
      if (operation.stopped) return;
      setWorkerTasks(tasks);
      await runAutoDeploy(context, tasks, operation);
    } catch (error) {
      if (!operation.stopped) showError(error);
    } finally {
      finishOperation(operation);
    }
  }

  async function handleSendFeedback(taskId: number) {
    if (activeOperation.current || connectingAgent) return;
    const index = workerTasks.findIndex(({ id }) => id === taskId);
    const task = workerTasks[index];
    const context = lastContext.current;
    if (!task || !task.feedbackInput.trim() || !context) return;

    const operation = startOperation("coding");
    setStatus(`Refine · ${AGENT_LABELS[task.agent]} is applying your feedback…`);
    try {
      const updatedCode = await requestAgent(
        task.agent, `Apply the feedback. ${FILE_RULE} Return only the changed file blocks.`,
        `[Original Mission]\n${context.mission}\n\n[Refinement Request]\n${task.feedbackInput.trim()}`,
        context.workspaceDir, task.output,
      );
      if (operation.stopped) return;
      const updated = await mergeCorrections(workerTasks, updatedCode, index);
      if (operation.stopped) return;
      const tasks = updated.map((item) => item.id === taskId ? { ...item, feedbackInput: "" } : item);
      setWorkerTasks(tasks);
      await runAutoDeploy(context, tasks, operation, task.feedbackInput.trim());
    } catch (error) {
      if (!operation.stopped) showError(error);
    } finally {
      finishOperation(operation);
    }
  }

  function handleStop() {
    if (!activeOperation.current) return;
    activeOperation.current.stopped = true;
    setStatus("Stopping after the current step…");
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

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-group">
          <div className="brand-logo">
            <span className="brand-mark" />
            TRIDUO
          </div>
          <div className={`status-pill ${isRunning ? "active" : ""}`}>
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
            <span style={stepStage === "error" ? { color: "#fda4af" } : undefined}>{status}</span>
          </div>
        </div>

        <div className="topbar-actions">
          <button className="btn" onClick={() => handleLaunchTool("blender")}>
            Blender
          </button>
          <button className="btn" onClick={() => handleLaunchTool("vscode")}>
            VS Code
          </button>

          <span style={{ color: "rgba(255,255,255,0.08)" }}>|</span>

          {ALL_AGENTS.map((agent) => {
            const connected = cliReady[agent];
            return (
              <button
                key={agent}
                className="btn"
                disabled={isRunning || connectingAgent !== null}
                onClick={() => handleSetupCli(agent)}
                title={connected ? `${AGENT_LABELS[agent]} connected`
                  : agent === "claude" ? CLAUDE_PLAN_NOTICE : `Connect ${AGENT_LABELS[agent]}`}
              >
                <span
                  style={{
                    width: "6px",
                    height: "6px",
                    borderRadius: "50%",
                    backgroundColor: connected ? "#10b981" : "#f59e0b",
                    boxShadow: connected ? "0 0 6px rgba(16, 185, 129, 0.7)" : "none",
                  }}
                />
                {agent === connectingAgent ? `${AGENT_LABELS[agent]} connecting…` : AGENT_LABELS[agent]}
              </button>
            );
          })}

          <div className="win-controls">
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
          </div>
        </div>
      </header>

      {connectingAgent === "claude" && (
        <div className="feedback-bar">
          <span role="status">{CLAUDE_PLAN_NOTICE}</span>
          {claudeSignInStarted && <button type="button" className="btn" onClick={cancelClaudeSignIn}>Cancel</button>}
        </div>
      )}

      <div className="control-bar">
        <div className="agent-group">
          <span className="group-label">Commander</span>
          <div className="agent-pills">
            {ALL_AGENTS.map((agent) => (
              <button
                key={agent}
                className={`agent-chip ${commander === agent ? "selected-commander" : ""}`}
                onClick={() => handleSelectCommander(agent)}
                disabled={isRunning}
              >
                {AGENT_LABELS[agent]}
              </button>
            ))}
          </div>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={commanderSelfWork}
              onChange={(e) => setCommanderSelfWork(e.target.checked)}
              disabled={isRunning}
            />
            Include Commander
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={canCrossReview && crossReview}
              onChange={(event) => setCrossReview(event.target.checked)}
              disabled={isRunning || !canCrossReview}
            />
            Cross-Review
          </label>

          <span style={{ color: "rgba(255,255,255,0.08)" }}>|</span>

          <span className="group-label">Workers</span>
          <div className="agent-pills">
            {ALL_AGENTS.filter((a) => a !== commander).map((agent) => (
              <button
                key={agent}
                className={`agent-chip ${enabledWorkers[agent] ? "selected-worker" : ""}`}
                onClick={() => toggleWorker(agent)}
                disabled={isRunning}
              >
                {AGENT_LABELS[agent]}
              </button>
            ))}
          </div>
        </div>

        <div className="pipeline-steps">
          <span className={`step-badge ${stepStage === "planning" ? "active" : ["coding", "deploying", "done", "error"].includes(stepStage) ? "done" : ""}`}>
            01 · Plan
          </span>
          <span>→</span>
          <span className={`step-badge ${stepStage === "coding" ? "active" : ["deploying", "done", "error"].includes(stepStage) ? "done" : ""}`}>
            02 · Execute
          </span>
          <span>→</span>
          <span
            className={`step-badge ${stepStage === "deploying" ? "active" : stepStage === "done" ? "done" : ""}`}
            style={
              stepStage === "error"
                ? { borderColor: "rgba(244, 63, 94, 0.5)", color: "#fda4af", background: "rgba(244, 63, 94, 0.1)" }
                : undefined
            }
          >
            {stepStage === "error"
              ? "03 · Failed"
              : stepStage === "done" && !deployArtifacts.some((item) => item.verified)
                ? "03 · Saved"
                : "03 · Verified"}
          </span>
        </div>
      </div>

      <div className="feedback-bar">
        <label htmlFor="workspace-path">Workspace</label>
        <input
          id="workspace-path"
          className="feedback-input"
          type="text"
          placeholder="Existing folder path or leave blank for a new workspace"
          value={workspacePath}
          onChange={(event) => setWorkspacePath(event.target.value)}
          disabled={isRunning || pickingWorkspace}
        />
        <button className="btn" onClick={handlePickWorkspace} disabled={isRunning || pickingWorkspace}>
          Browse
        </button>
      </div>

      <div className="mission-box">
        <textarea
          className="mission-input"
          rows={2}
          placeholder="Describe the software change or 3D asset you want to build."
          value={mission}
          onChange={(e) => setMission(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !isRunning) {
              e.preventDefault();
              handleStartCommand();
            }
          }}
        />
        {!isRunning ? (
          <button className="btn btn-primary mission-submit" onClick={handleStartCommand} disabled={connectingAgent !== null || pickingWorkspace}>
            Run
          </button>
        ) : (
          <button className="btn btn-danger mission-submit" onClick={handleStop}>
            Stop
          </button>
        )}
      </div>

      <div className="workspace-grid">
        <section className="panel commander-panel">
          <div className="panel-header">
            <div className="panel-title">
              <span>PLAN · {AGENT_LABELS[commander]}</span>
            </div>
            <span className="role-tag">Architecture</span>
          </div>
          <pre className="code-viewer">{commanderPlanLog}</pre>
        </section>

        <section className="workers-column">
          {(deployArtifacts.length > 0 || deployErrorLog) && (
            <div
              className="worker-card"
              style={{
                borderColor: deployErrorLog ? "rgba(244, 63, 94, 0.4)" : "rgba(16, 185, 129, 0.35)",
              }}
            >
              <div className="panel-header">
                <div className="panel-title">
                  <span style={{ color: deployErrorLog ? "#fda4af" : "#6ee7b7" }}>
                    {deployErrorLog ? "VERIFICATION FAILED" : "WORKSPACE ARTIFACTS"}
                  </span>
                  {outputDir && <span className="role-tag">{outputDir}</span>}
                  {assetMeta && (
                    <span className="role-tag" title={`${assetMeta.mesh_count} meshes${assetMeta.decimated ? " · decimated" : ""}`}>
                      {assetMeta.triangle_count.toLocaleString("en-US")} triangles · {assetMeta.dimensions_meters.map((value) => value.toFixed(2)).join(" × ")} m
                    </span>
                  )}
                </div>
                {outputDir && (
                  <button
                    className="btn btn-primary"
                    style={{ height: "24px", fontSize: "11px" }}
                    onClick={handleOpenOutput}
                  >
                    Open Folder
                  </button>
                )}
              </div>

              {deployErrorLog ? (
                <pre className="code-viewer" style={{ color: "#fda4af", maxHeight: "140px" }}>
                  {deployErrorLog}
                </pre>
              ) : (
                <div style={{ padding: "10px 14px", display: "flex", flexWrap: "wrap", gap: "8px" }}>
                  {deployArtifacts.map((art) => (
                    <div
                      key={art.rel_path}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        padding: "6px 10px",
                        borderRadius: "7px",
                        backgroundColor: "#111116",
                        border: "1px solid rgba(255,255,255,0.08)",
                        fontSize: "12px",
                      }}
                    >
                      <span
                        style={{
                          padding: "1px 6px",
                          borderRadius: "4px",
                          fontSize: "10px",
                          fontWeight: 600,
                          backgroundColor: art.kind === "glb" ? "rgba(16, 185, 129, 0.16)" : "rgba(59, 130, 246, 0.16)",
                          color: art.kind === "glb" ? "#6ee7b7" : "#93c5fd",
                        }}
                      >
                        {art.kind.toUpperCase()}
                      </span>
                      <span style={{ color: "#f4f4f6", fontFamily: "'JetBrains Mono', monospace" }}>
                        {art.rel_path}
                      </span>
                      <span style={{ color: "#71717a", fontSize: "11px" }}>
                        ({Math.max(1, Math.round(art.size_bytes / 1024))} KB)
                      </span>
                      <span style={{ color: "#a1a1aa", fontSize: "11px" }}>
                        {art.verified ? "Verified" : "Saved"}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {workerTasks.length === 0 ? (
            <div className="empty-state">
              <strong style={{ color: "#a1a1aa", fontSize: "13px" }}>Ready to Orchestrate</strong>
              <span>Connect your agents, choose a workspace, and select Run.</span>
            </div>
          ) : (
            workerTasks.map((task) => {
              const isCommanderCard = task.agent === commander;
              return (
                <div
                  key={task.id}
                  className={`worker-card ${isCommanderCard ? "is-commander" : ""}`}
                >
                  <div className="panel-header">
                    <div className="panel-title">
                      <span>
                        {isCommanderCard
                          ? `COMMANDER · ${AGENT_LABELS[task.agent]}`
                          : `WORKER · ${AGENT_LABELS[task.agent]}`}
                      </span>
                      <span className="role-tag">{task.assignedRole}</span>
                    </div>
                    <button
                      className="copy-btn"
                      onClick={() => handleCopyCode(task.id, task.output)}
                    >
                      {copiedAgent === task.id ? "Copied" : "Copy"}
                    </button>
                  </div>

                  <pre className="code-viewer">{task.output}</pre>

                  <div className="feedback-bar">
                    <input
                      className="feedback-input"
                      type="text"
                      placeholder="Describe a change to this output"
                      value={task.feedbackInput}
                      onChange={(e) => {
                        const val = e.target.value;
                        setWorkerTasks((prev) =>
                          prev.map((t) => (t.id === task.id ? { ...t, feedbackInput: val } : t))
                        );
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing && !isRunning) {
                          handleSendFeedback(task.id);
                        }
                      }}
                    />
                    <button
                      className="btn"
                      disabled={isRunning || !task.feedbackInput.trim()}
                      onClick={() => handleSendFeedback(task.id)}
                    >
                      Refine
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </section>
      </div>
    </div>
  );
}

export default App;
