import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./App.css";

type AgentType = "gemini" | "chatgpt" | "claude";

interface AgentOutputPayload {
  agent: AgentType;
  content: string;
}

interface WorkerTask {
  agent: AgentType;
  assignedRole: string;
  prompt: string;
  output: string;
  feedbackInput: string;
}

interface DeployResult {
  success: boolean;
  message: string;
  failed_agent?: string | null;
  error_log?: string | null;
}

const AGENT_LABELS: Record<AgentType, string> = {
  gemini: "GEMINI",
  chatgpt: "CHATGPT",
  claude: "CLAUDE",
};

const ALL_AGENTS: AgentType[] = ["gemini", "chatgpt", "claude"];

function App() {
  const [mission, setMission] = useState("");
  const [authModalAgent, setAuthModalAgent] = useState<AgentType | null>(null);
  const [authConnected, setAuthConnected] = useState<Record<AgentType, boolean>>({
    gemini: false,
    chatgpt: false,
    claude: false,
  });
  const [windowSize, setWindowSize] = useState({ width: window.innerWidth, height: window.innerHeight });
  const [status, setStatus] = useState("Ready · Local Vault Active");
  const [stepStage, setStepStage] = useState<"idle" | "planning" | "coding" | "deploying" | "done">("idle");

  const [commander, setCommander] = useState<AgentType>("gemini");
  const [commanderSelfWork, setCommanderSelfWork] = useState(true);
  const [enabledWorkers, setEnabledWorkers] = useState<Record<AgentType, boolean>>({
    gemini: false,
    chatgpt: true,
    claude: false,
  });

  const [commanderPlanLog, setCommanderPlanLog] = useState("목표를 입력하면 총괄 AI의 아키텍처 설계 및 분배 로그가 표시됩니다.");
  const [workerTasks, setWorkerTasks] = useState<WorkerTask[]>([]);
  const [isRunning, setIsRunning] = useState(false);
  const [copiedAgent, setCopiedAgent] = useState<string | null>(null);

  const latestOutputsRef = useRef<Record<AgentType, string>>({
    gemini: "",
    chatgpt: "",
    claude: "",
  });
  const phaseRef = useRef<"idle" | "planning" | "coding">("idle");
  const stopRef = useRef(false);

  function handleSelectCommander(nextCommander: AgentType) {
    setCommander(nextCommander);
    setEnabledWorkers((prev) => ({
      ...prev,
      [nextCommander]: false,
    }));
  }

  function toggleWorker(agent: AgentType) {
    if (agent === commander) return;
    setEnabledWorkers((prev) => ({
      ...prev,
      [agent]: !prev[agent],
    }));
  }

  async function refreshAuthStatus() {
    try {
      await invoke("check_auth_status");
    } catch {
      // ignore
    }
  }

  async function focusAuthModal(target: AgentType | null) {
    try {
      const res = await invoke<string>("focus_single_agent_webview", {
        targetAgent: target,
        width: window.innerWidth,
        height: window.innerHeight,
      });
      setAuthModalAgent(target);
      setStatus(res);
      if (!target) {
        setTimeout(refreshAuthStatus, 400);
      }
    } catch (err) {
      setStatus(String(err));
    }
  }

  async function handleLaunchTool(tool: string) {
    try {
      const res = await invoke<string>("launch_local_tool", { tool });
      setStatus(res);
    } catch (err) {
      setStatus(`툴 실행 오류: ${err}`);
    }
  }

  async function handleClearSessions() {
    if (!window.confirm("저장된 Gemini, ChatGPT, Claude 로그인 세션과 쿠키를 모두 삭제할까요?")) return;
    try {
      const res = await invoke<string>("clear_agent_sessions");
      setAuthConnected({ gemini: false, chatgpt: false, claude: false });
      setStatus(res);
    } catch (err) {
      setStatus(`세션 초기화 오류: ${err}`);
    }
  }

  useEffect(() => {
    focusAuthModal(null);
    const initialCheck = setTimeout(refreshAuthStatus, 2500);
    const periodicCheck = setInterval(refreshAuthStatus, 8000);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setAuthModalAgent((current) => {
          if (current) {
            focusAuthModal(null);
          }
          return null;
        });
      }
    };

    const handleResize = () => {
      setWindowSize({ width: window.innerWidth, height: window.innerHeight });
      setAuthModalAgent((current) => {
        if (current) {
          invoke("focus_single_agent_webview", {
            targetAgent: current,
            width: window.innerWidth,
            height: window.innerHeight,
          });
        }
        return current;
      });
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", handleResize);

    const unlistenClose = listen("close-auth-modal", () => {
      focusAuthModal(null);
    });

    const unlistenAuth = listen<string>("agent-auth-status", (event) => {
      const [ag, flag] = event.payload.split(":");
      if (ag === "gemini" || ag === "chatgpt" || ag === "claude") {
        setAuthConnected((prev) => ({
          ...prev,
          [ag]: flag === "1",
        }));
      }
    });

    const unlistenOutput = listen<AgentOutputPayload>("agent-output-updated", (event) => {
      const { agent, content } = event.payload;
      if (!content || !content.trim()) return;

      latestOutputsRef.current[agent] = content;

      if (phaseRef.current === "planning" && agent === commander) {
        setCommanderPlanLog(content);
        return;
      }

      if (phaseRef.current === "coding") {
        setWorkerTasks((prev) =>
          prev.map((task) => (task.agent === agent ? { ...task, output: content } : task))
        );
      }
    });

    return () => {
      clearTimeout(initialCheck);
      clearInterval(periodicCheck);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", handleResize);
      unlistenClose.then((fn) => fn());
      unlistenAuth.then((fn) => fn());
      unlistenOutput.then((fn) => fn());
    };
  }, [commander]);

  function handleToggleSingleAuth(agent: AgentType) {
    if (isRunning) return;
    if (authModalAgent === agent) {
      focusAuthModal(null);
    } else {
      focusAuthModal(agent);
    }
  }

  async function waitForAgentCompletion(agent: AgentType, baselineText: string): Promise<string> {
    let lastSnapshot = baselineText;
    let stableCount = 0;

    for (let attempt = 0; attempt < 40; attempt++) {
      if (stopRef.current) break;
      await new Promise((r) => setTimeout(r, 2000));

      await invoke("sync_ai_outputs", { targetAgent: agent });
      await new Promise((r) => setTimeout(r, 400));

      const currentText = latestOutputsRef.current[agent] || "";
      if (currentText && currentText !== baselineText) {
        if (currentText === lastSnapshot) {
          stableCount += 1;
          if (stableCount >= 2) return currentText;
        } else {
          stableCount = 0;
          lastSnapshot = currentText;
        }
      }
    }
    return latestOutputsRef.current[agent] || "";
  }

  function analyzeCommanderResponse(
    rawText: string,
    participantList: AgentType[]
  ): { isSolo: boolean; tasks: WorkerTask[] } {
    try {
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed.mode === "delegate" && Array.isArray(parsed.tasks) && parsed.tasks.length > 0) {
          const mapped = parsed.tasks.map((t: any) => {
            const agentName = String(t.agent).toLowerCase() as AgentType;
            return {
              agent: participantList.includes(agentName) ? agentName : participantList[0],
              assignedRole: t.role || "세부 모듈 구현",
              prompt: t.prompt || mission,
              output: "구현 대기 중...",
              feedbackInput: "",
            };
          });
          return { isSolo: false, tasks: mapped };
        }
      }
    } catch {
      // 단독 처리 판정
    }

    return {
      isSolo: true,
      tasks: [
        {
          agent: commander,
          assignedRole: "단독 즉시 구현",
          prompt: mission,
          output: rawText,
          feedbackInput: "",
        },
      ],
    };
  }

  async function runAutoDeploy(currentMission: string, tasks: WorkerTask[], retryCount = 0) {
    setStepStage("deploying");
    setStatus(
      retryCount === 0
        ? "산출물 백그라운드 무결성 검증 및 로컬 배포 중..."
        : `자동 복구 재검증 중 (${retryCount}/2회)...`
    );

    const payload: [string, string][] = tasks.map((t) => [t.agent, t.output]);
    const deployRes = await invoke<DeployResult>("auto_deploy_outputs", {
      mission: currentMission,
      outputs: payload,
    });

    if (!deployRes.success && deployRes.failed_agent && deployRes.error_log && retryCount < 2 && !stopRef.current) {
      const targetAgent = deployRes.failed_agent as AgentType;
      const targetTask = tasks.find((t) => t.agent === targetAgent);

      if (targetTask) {
        setStepStage("coding");
        phaseRef.current = "coding";
        setStatus(
          `[자가 복구 ${retryCount + 1}/2] ${AGENT_LABELS[targetAgent]} 실행 오류 감지 → 자동 코드 수정 지시 중...`
        );

        setWorkerTasks((prev) =>
          prev.map((t) =>
            t.agent === targetAgent
              ? {
                  ...t,
                  output: `[자동 오류 복구 진행 중 (${retryCount + 1}/2)...]\n감지된 에러:\n${deployRes.error_log}`,
                }
              : t
          )
        );

        await invoke("sync_ai_outputs", { targetAgent });
        await new Promise((r) => setTimeout(r, 300));
        const baseline = latestOutputsRef.current[targetAgent] || "";

        await invoke("execute_custom_step", {
          agent: targetAgent,
          roleInstruction: `방금 작성한 코드를 로컬 실행 환경에서 테스트한 결과 아래 런타임/문법 오류가 발생했다. 원인을 분석해 오류가 완전히 해결된 전체 코드 블록(\`\`\`)만 다시 출력하라. 설명은 생략한다.`,
          mission: `[발생한 에러 로그]\n${deployRes.error_log}`,
          previousOutput: targetTask.output,
        });

        const fixedCode = await waitForAgentCompletion(targetAgent, baseline);
        const updatedTasks = tasks.map((t) =>
          t.agent === targetAgent ? { ...t, output: fixedCode } : t
        );
        setWorkerTasks(updatedTasks);

        if (!stopRef.current) {
          await runAutoDeploy(currentMission, updatedTasks, retryCount + 1);
        }
        return;
      }
    }

    setStatus(deployRes.message);
    setStepStage("done");
  }

  async function handleStartCommand() {
    if (!mission.trim()) {
      setStatus("목표를 입력하세요.");
      return;
    }

    if (authModalAgent) {
      await focusAuthModal(null);
    }

    const otherWorkers = ALL_AGENTS.filter(
      (a) => a !== commander && enabledWorkers[a]
    );
    const participants: AgentType[] = commanderSelfWork
      ? [commander, ...otherWorkers]
      : otherWorkers;

    if (participants.length === 0) {
      setStatus("최소 1명 이상의 실행 에이전트를 선택하세요.");
      return;
    }

    stopRef.current = false;
    setIsRunning(true);
    phaseRef.current = "planning";
    setStepStage("planning");

    setCommanderPlanLog(`[${AGENT_LABELS[commander]}] 작업 분석 및 실행 전략 수립 중...`);
    setWorkerTasks([]);

    try {
      await invoke("sync_ai_outputs", { targetAgent: commander });
      await new Promise((r) => setTimeout(r, 300));
      const cmdBaseline = latestOutputsRef.current[commander] || "";

      const workerNames = otherWorkers.map((w) => `"${w}"`).join(", ");
      const participantNames = participants.map((p) => `"${p}"`).join(", ");
      const fileRule = `모든 코드 블록의 첫 줄에는 반드시 저장할 상대 파일 경로 주석을 적어라 (예: // file: src/main.ts 또는 -- file: ServerScriptService/Main.lua 또는 # file: scripts/model.py).`;

      const commanderInstruction = `너는 이 프로젝트의 총괄 오케스트레이터다. 목표를 보고 아래 두 가지 방식 중 가장 효율적인 하나를 스스로 선택하라.

[경우 A: 단순하거나 단일 파일로 끝나는 작업일 때 -> 혼자 즉시 해결]
- 분배 JSON을 만들지 말고, 바로 실행 가능한 완성된 코드 블록(\`\`\`)만 작성하고 답변을 끝내라.
- ${fileRule}

[경우 B: 3D 모델링 + 코드가 동시에 필요하거나 여러 모듈로 나뉘는 복합 작업일 때 -> 팀 분배]
- 직접 코드를 짜지 말고, 투입 가능한 AI 목록 [${participantNames}] (협업 작업자: [${workerNames}])에게 역할을 나누어 아래 JSON 블록만 출력하라:
\`\`\`json
{
  "mode": "delegate",
  "architecture": "전체 구조 한 줄 요약",
  "tasks": [
    {
      "agent": "ai이름(소문자)",
      "role": "부여한 역할 한 줄 요약",
      "prompt": "해당 AI에게 그대로 전달할 구체적인 코드 작성 지시문 (3D 모델링일 경우 'Blender Python(bpy) 코드만 작성하라'고 명시)"
    }
  ]
}
\`\`\``;

      setStatus(`1단계: ${AGENT_LABELS[commander]}가 작업 규모 판단 및 설계 중...`);
      await invoke("execute_custom_step", {
        agent: commander,
        roleInstruction: commanderInstruction,
        mission,
        previousOutput: null,
      });

      const firstResult = await waitForAgentCompletion(commander, cmdBaseline);
      setCommanderPlanLog(firstResult);
      if (stopRef.current) return;

      const decision = analyzeCommanderResponse(firstResult, participants);

      if (decision.isSolo) {
        setWorkerTasks(decision.tasks);
        await runAutoDeploy(mission, decision.tasks);
        return;
      }

      setWorkerTasks(decision.tasks);
      phaseRef.current = "coding";
      setStepStage("coding");

      const completedTasks = [...decision.tasks];

      for (let i = 0; i < completedTasks.length; i++) {
        if (stopRef.current) break;
        const task = completedTasks[i];

        setStatus(
          `2단계 (${i + 1}/${completedTasks.length}): ${AGENT_LABELS[task.agent]}가 [${task.assignedRole}] 구현 중...`
        );
        setWorkerTasks((prev) =>
          prev.map((t) =>
            t.agent === task.agent ? { ...t, output: `[${AGENT_LABELS[task.agent]} 코드 생성 중...]` } : t
          )
        );

        await invoke("sync_ai_outputs", { targetAgent: task.agent });
        await new Promise((r) => setTimeout(r, 300));
        const workerBaseline = latestOutputsRef.current[task.agent] || "";

        await invoke("execute_custom_step", {
          agent: task.agent,
          roleInstruction: `부여받은 담당 역할: ${task.assignedRole}\n설명은 생략하고 즉시 실행 가능한 완성된 코드 블록(\`\`\`)만 작성해라.\n${fileRule}`,
          mission: task.prompt,
          previousOutput: null,
        });

        const finalCode = await waitForAgentCompletion(task.agent, workerBaseline);
        completedTasks[i] = { ...task, output: finalCode };
      }

      if (!stopRef.current) {
        await runAutoDeploy(mission, completedTasks);
      }
    } catch (err) {
      setStatus(`오류 발생: ${err}`);
      setStepStage("idle");
    } finally {
      phaseRef.current = "idle";
      setIsRunning(false);
    }
  }

  async function handleSendFeedback(targetAgent: AgentType) {
    const task = workerTasks.find((t) => t.agent === targetAgent);
    if (!task || !task.feedbackInput.trim()) return;

    const feedbackText = task.feedbackInput.trim();
    stopRef.current = false;
    setIsRunning(true);
    phaseRef.current = "coding";
    setStepStage("coding");

    setWorkerTasks((prev) =>
      prev.map((t) =>
        t.agent === targetAgent
          ? { ...t, feedbackInput: "", output: `[수정 반영 중: "${feedbackText}"...]` }
          : t
      )
    );

    try {
      await invoke("sync_ai_outputs", { targetAgent });
      await new Promise((r) => setTimeout(r, 300));
      const baseline = latestOutputsRef.current[targetAgent] || "";

      setStatus(`${AGENT_LABELS[targetAgent]} 수정 피드백 반영 중...`);
      await invoke("execute_custom_step", {
        agent: targetAgent,
        roleInstruction: `사용자의 수정 피드백을 반영하여 기존 코드를 개선해라. 설명 없이 전체 완성된 코드 블록(\`\`\`)만 출력해라.`,
        mission: `[수정 요청]\n${feedbackText}`,
        previousOutput: task.output,
      });

      const updatedCode = await waitForAgentCompletion(targetAgent, baseline);
      const updatedTasks = workerTasks.map((t) =>
        t.agent === targetAgent ? { ...t, output: updatedCode, feedbackInput: "" } : t
      );
      setWorkerTasks(updatedTasks);

      if (!stopRef.current) {
        await runAutoDeploy(mission, updatedTasks);
      }
    } catch (err) {
      setStatus(`수정 오류: ${err}`);
    } finally {
      phaseRef.current = "idle";
      setIsRunning(false);
    }
  }

  function handleStop() {
    stopRef.current = true;
    phaseRef.current = "idle";
    setIsRunning(false);
    setStepStage("idle");
    setStatus("지휘 중단됨");
  }

  function handleCopyCode(agent: string, text: string) {
    navigator.clipboard.writeText(text);
    setCopiedAgent(agent);
    setTimeout(() => setCopiedAgent(null), 1500);
  }

  const modalW = Math.min(Math.max(windowSize.width * 0.46, 460), 580);
  const totalModalH = Math.min(Math.max(windowSize.height - 120, 500), 720);
  const modalTop = Math.max((windowSize.height - totalModalH) / 2, 60);

  return (
    <div className="app-shell">
      {/* 프레임리스 올블랙 타이틀바 */}
      <header className="topbar">
        <div className="brand-group">
          <div className="brand-logo">
            <span className="brand-mark" />
            TRIDUO
          </div>
          <div className={`status-pill ${isRunning ? "active" : ""}`}>
            <span className="pulse-dot" />
            <span>{status}</span>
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

          {/* 실제 로그인 상태가 반영되는 LED 배지 */}
          {ALL_AGENTS.map((agent) => {
            const isOpen = authModalAgent === agent;
            const connected = authConnected[agent];
            return (
              <button
                key={agent}
                className={`btn ${isOpen ? "btn-primary" : ""}`}
                disabled={isRunning}
                onClick={() => handleToggleSingleAuth(agent)}
                title={
                  isRunning
                    ? "실행 중 잠금"
                    : connected
                    ? `${AGENT_LABELS[agent]} 연결됨`
                    : `${AGENT_LABELS[agent]} 로그인 필요`
                }
              >
                <span
                  style={{
                    width: "6px",
                    height: "6px",
                    borderRadius: "50%",
                    backgroundColor: isOpen ? "#3b82f6" : connected ? "#10b981" : "#52525b",
                    boxShadow: connected && !isOpen ? "0 0 6px rgba(16, 185, 129, 0.7)" : "none",
                  }}
                />
                {isOpen ? `${AGENT_LABELS[agent]} 닫기` : AGENT_LABELS[agent]}
              </button>
            );
          })}

          <button
            className="btn"
            disabled={isRunning}
            onClick={handleClearSessions}
            title="로컬 보안 세션 파기"
            style={{ color: "#71717a" }}
          >
            Reset
          </button>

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

      {/* 단일 인증 모달 백드롭 + 티타늄 프레임 */}
      {authModalAgent && (
        <div
          onClick={() => focusAuthModal(null)}
          style={{
            position: "fixed",
            inset: 0,
            top: "48px",
            backgroundColor: "rgba(0, 0, 0, 0.86)",
            backdropFilter: "blur(8px)",
            zIndex: 40,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              top: `${modalTop}px`,
              left: "50%",
              transform: "translateX(-50%)",
              width: `${modalW + 2}px`,
              height: `${totalModalH + 2}px`,
              backgroundColor: "#09090b",
              border: "1px solid #27272a",
              borderRadius: "12px",
              boxShadow: "0 24px 60px rgba(0, 0, 0, 0.92)",
              overflow: "hidden",
              display: "flex",
              flexDirection: "column",
            }}
          >
            <div
              style={{
                height: "44px",
                minHeight: "44px",
                padding: "0 14px",
                backgroundColor: "#0c0c0f",
                borderBottom: "1px solid #1f1f23",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                fontSize: "12px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <span
                  style={{
                    width: "7px",
                    height: "7px",
                    borderRadius: "50%",
                    backgroundColor: authConnected[authModalAgent] ? "#10b981" : "#f59e0b",
                  }}
                />
                <strong style={{ color: "#fafafa", letterSpacing: "0.04em" }}>
                  {AGENT_LABELS[authModalAgent]}
                </strong>
                <span style={{ color: "#71717a" }}>· Isolated Local Vault</span>
              </div>

              <button
                className="btn"
                style={{ padding: "0 10px", height: "24px", fontSize: "11px" }}
                onClick={() => focusAuthModal(null)}
              >
                완료 (ESC)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 컨트롤 바 */}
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
            직접 구현 참여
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
          <span className={`step-badge ${stepStage === "planning" ? "active" : ["coding", "deploying", "done"].includes(stepStage) ? "done" : ""}`}>
            01 · Plan
          </span>
          <span>→</span>
          <span className={`step-badge ${stepStage === "coding" ? "active" : ["deploying", "done"].includes(stepStage) ? "done" : ""}`}>
            02 · Execute
          </span>
          <span>→</span>
          <span className={`step-badge ${stepStage === "deploying" ? "active" : stepStage === "done" ? "done" : ""}`}>
            03 · Deploy
          </span>
        </div>
      </div>

      {/* 미션 입력 허브 */}
      <div className="mission-box">
        <textarea
          className="mission-input"
          rows={2}
          placeholder="무엇을 만들까요? 목표를 입력하면 설계부터 코드/3D 모델 생성, 로컬 앱 자동 실행까지 한 번에 완료됩니다. (Enter: 실행 / Shift+Enter: 줄바꿈)"
          value={mission}
          onChange={(e) => setMission(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !isRunning) {
              e.preventDefault();
              handleStartCommand();
            }
          }}
        />
        {!isRunning ? (
          <button className="btn btn-primary mission-submit" onClick={handleStartCommand}>
            Run
          </button>
        ) : (
          <button className="btn btn-danger mission-submit" onClick={handleStop}>
            Stop
          </button>
        )}
      </div>

      {/* 워크스페이스 그리드 */}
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
          {workerTasks.length === 0 ? (
            <div className="empty-state">
              <strong style={{ color: "#a1a1aa", fontSize: "13px" }}>Ready to Orchestrate</strong>
              <span>목표를 입력하고 Run을 누르면 각 AI가 생성한 코드와 3D 스크립트가 이곳에 표시됩니다.</span>
            </div>
          ) : (
            workerTasks.map((task) => {
              const isCommanderCard = task.agent === commander;
              return (
                <div
                  key={task.agent}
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
                      onClick={() => handleCopyCode(task.agent, task.output)}
                    >
                      {copiedAgent === task.agent ? "Copied" : "Copy"}
                    </button>
                  </div>

                  <pre className="code-viewer">{task.output}</pre>

                  <div className="feedback-bar">
                    <input
                      className="feedback-input"
                      type="text"
                      placeholder={`${AGENT_LABELS[task.agent]} 결과물 수정 지시 후 Enter (수정 후 자동 재배포)`}
                      value={task.feedbackInput}
                      onChange={(e) => {
                        const val = e.target.value;
                        setWorkerTasks((prev) =>
                          prev.map((t) => (t.agent === task.agent ? { ...t, feedbackInput: val } : t))
                        );
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !isRunning) {
                          handleSendFeedback(task.agent);
                        }
                      }}
                    />
                    <button
                      className="btn"
                      disabled={isRunning}
                      onClick={() => handleSendFeedback(task.agent)}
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