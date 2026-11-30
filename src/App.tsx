import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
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
}

interface GeneratedArtifact {
  name: string;
  rel_path: string;
  size_bytes: number;
  verified: boolean;
  kind: "glb" | "fbx" | "blend" | "metadata" | "code";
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
}

interface RunContext {
  mission: string;
  workspaceDir: string | null;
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
const MAX_RETRIES = 2;
const FILE_RULE = [
  "Return complete file contents in Markdown code blocks.",
  "Start every block with a workspace-relative path header, such as // file: src/main.ts or # file: scripts/model.py.",
  "Use full file replacements and let Triduo write and verify the files.",
].join(" ");
const REVIEW_RULE =
  "Inspect all worker outputs for cross-file import mismatches, missing types, or runtime bugs. " +
  "If everything is consistent, reply ONLY with APPROVED. " +
  "If fixes are needed, output ONLY the corrected complete file code blocks with # file: / // file: headers.";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAgent(value: unknown): value is AgentType {
  return typeof value === "string" && ALL_AGENTS.some((agent) => agent === value);
}

function delegatedTasks(plan: string, participants: AgentType[], mission: string): WorkerTask[] {
  const json = plan.match(/```json\s*\n([\s\S]*?)```/i)?.[1] ?? plan.trim();
  try {
    const parsed: { mode?: unknown; tasks?: unknown } = JSON.parse(json);
    if (parsed?.mode !== "delegate" || !Array.isArray(parsed.tasks)) return [];
    return parsed.tasks.flatMap((task: unknown, id: number): WorkerTask[] => {
      if (!task || typeof task !== "object") return [];
      const fields = task as { agent?: unknown; role?: unknown; prompt?: unknown };
      const candidate = typeof fields.agent === "string" ? fields.agent.toLowerCase() : "";
      const agent = isAgent(candidate) && participants.includes(candidate) ? candidate : participants[0];
      return [{
        id,
        agent,
        assignedRole: typeof fields.role === "string" && fields.role.trim() ? fields.role : "Implementation",
        prompt: typeof fields.prompt === "string" && fields.prompt.trim() ? fields.prompt : mission,
        output: "",
        feedbackInput: "",
      }];
    });
  } catch {
    return [];
  }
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
      setStatus(`Account connection failed · ${errorMessage(error)}`);
    } finally {
      setConnectingAgent(null);
    }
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
    return () => {
      void authListener.then((unlisten) => unlisten());
      void setupListener.then((unlisten) => unlisten());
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

  async function runAutoDeploy(context: RunContext, initialTasks: WorkerTask[], operation: Operation) {
    let tasks = initialTasks;
    for (let attempt = 0; attempt <= MAX_RETRIES && !operation.stopped; attempt += 1) {
      setStepStage("deploying");
      setDeployErrorLog(null);
      setStatus(attempt === 0 ? "Writing files and verifying the workspace…" : `Verifying repair ${attempt}/${MAX_RETRIES}…`);
      const result = await invoke<DeployResult>("auto_deploy_outputs", {
        mission: context.mission, outputs: payloadOf(tasks), workspaceDir: context.workspaceDir,
      });

      if (result.output_dir) {
        context.workspaceDir = result.output_dir;
        setOutputDir(result.output_dir);
      }
      if (operation.stopped) return;
      setDeployArtifacts(result.artifacts);
      setAssetMeta(result.asset_meta);
      if (result.success) {
        setStepStage("done");
        setStatus(result.message);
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
        `Fix the reported verification error. ${FILE_RULE} Return the changed files only. If a response was malformed, return its complete replacement.`,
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

    const context = { mission: goal, workspaceDir: workspacePath.trim() || null };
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
          '{"mode":"delegate","architecture":"one-line design","tasks":[{"agent":"allowed agent","role":"implementation role","prompt":"specific instructions"}]}.',
        "For a 3D worker, request complete Blender Python code using import bpy.",
      ].filter(Boolean).join("\n");
      const plan = await requestAgent(commander, instructions, goal, context.workspaceDir);
      if (operation.stopped) return;
      setCommanderPlanLog(plan);

      let tasks = delegatedTasks(plan, participants, goal);
      const delegated = tasks.length > 0 || !commanderSelfWork;
      if (!delegated) {
        tasks = [{ id: 0, agent: commander, assignedRole: "Direct implementation", prompt: goal, output: plan, feedbackInput: "" }];
      } else {
        if (tasks.length === 0) {
          tasks = [{ id: 0, agent: participants[0], assignedRole: "Implementation", prompt: goal, output: "", feedbackInput: "" }];
        }
        setStepStage("coding");
        setWorkerTasks(tasks);
        for (let index = 0; index < tasks.length; index += 1) {
          if (operation.stopped) return;
          const task = tasks[index];
          setStatus(`Execute ${index + 1}/${tasks.length} · ${AGENT_LABELS[task.agent]} is implementing ${task.assignedRole}…`);
          const output = await requestAgent(
            task.agent, `Assigned role: ${task.assignedRole}\n${FILE_RULE} Output code blocks only.`,
            task.prompt, context.workspaceDir,
          );
          if (operation.stopped) return;
          tasks = tasks.map((item) => item.id === task.id ? { ...item, output } : item);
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
      await runAutoDeploy(context, tasks, operation);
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
                title={connected ? `${AGENT_LABELS[agent]} connected` : `Connect ${AGENT_LABELS[agent]}`}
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
