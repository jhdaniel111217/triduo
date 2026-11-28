import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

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

const AGENT_LABELS: Record<AgentType, string> = {
  gemini: "GEMINI",
  chatgpt: "CHATGPT",
  claude: "CLAUDE",
};

function App() {
  const [mission, setMission] = useState("");
  const [showLogins, setShowLogins] = useState(false);
  const [status, setStatus] = useState("올 오토 자율 지휘 대기 중");

  const [commander, setCommander] = useState<AgentType>("gemini");
  const [commanderSelfWork, setCommanderSelfWork] = useState(true);
  const [enabledWorkers, setEnabledWorkers] = useState<Record<AgentType, boolean>>({
    gemini: false,
    chatgpt: true,
    claude: false,
  });

  const [commanderPlanLog, setCommanderPlanLog] = useState("대기 중");
  const [workerTasks, setWorkerTasks] = useState<WorkerTask[]>([]);
  const [isRunning, setIsRunning] = useState(false);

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

  async function updateWebviews(visible: boolean) {
    try {
      const res = await invoke<string>("set_ai_webviews_visibility", {
        visible,
        width: window.innerWidth,
        height: window.innerHeight,
      });
      setStatus(res);
    } catch (err) {
      setStatus(String(err));
    }
  }

  useEffect(() => {
    updateWebviews(false);

    const unlisten = listen<AgentOutputPayload>("agent-output-updated", (event) => {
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
      unlisten.then((fn) => fn());
    };
  }, [commander]);

  function handleToggleLoginView() {
    const next = !showLogins;
    setShowLogins(next);
    updateWebviews(next);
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
              assignedRole: t.role || "세부 구현",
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

  async function runAutoDeploy(currentMission: string, tasks: WorkerTask[]) {
    setStatus("산출물 자동 조립 및 로컬 툴 실행 중...");
    const payload: [string, string][] = tasks.map((t) => [t.agent, t.output]);
    const deployRes = await invoke<string>("auto_deploy_outputs", {
      mission: currentMission,
      outputs: payload,
    });
    setStatus(deployRes);
  }

  async function handleStartCommand() {
    if (!mission.trim()) {
      setStatus("목표를 입력하세요.");
      return;
    }

    const otherWorkers = (["gemini", "chatgpt", "claude"] as AgentType[]).filter(
      (a) => a !== commander && enabledWorkers[a]
    );
    const participants: AgentType[] = commanderSelfWork
      ? [commander, ...otherWorkers]
      : otherWorkers;

    stopRef.current = false;
    setIsRunning(true);
    phaseRef.current = "planning";

    setCommanderPlanLog(`[${AGENT_LABELS[commander]}] 작업 분석 및 실행 전략 수립 중...`);
    setWorkerTasks([]);

    try {
      await invoke("sync_ai_outputs", { targetAgent: commander });
      await new Promise((r) => setTimeout(r, 300));
      const cmdBaseline = latestOutputsRef.current[commander] || "";

      const workerNames = otherWorkers.map((w) => `"${w}"`).join(", ");
      const participantNames = participants.map((p) => `"${p}"`).join(", ");
      const fileRule = `모든 코드 블록의 첫 줄에는 반드시 저장할 상대 파일 경로 주석을 적어라 (예: // file: src/main.ts 또는 -- file: ServerScriptService/Main.lua 또는 # file: scripts/model.py).`;

      const commanderInstruction = `너는 이 프로젝트의 총괄 오케스트레이터다. 목표를 보고 아래 두 가지 방식 중 가장 효율적인 하나를 스스로 선택해라.

[경우 A: 단순하거나 단일 파일로 끝나는 작업일 때 -> 혼자 즉시 해결]
- 분배 JSON을 만들지 말고, 바로 실행 가능한 완성된 코드 블록(\`\`\`)만 작성하고 답변을 끝내라.
- ${fileRule}

[경우 B: 3D 모델링 + 코드가 동시에 필요하거나 여러 모듈로 나뉘는 복합 작업일 때 -> 팀 분배]
- 직접 코드를 짜지 말고, 투입 가능한 AI 목록 [${participantNames}] (협업 작업자: [${workerNames}])에게 역할을 나누어 아래 JSON 블록만 출력해라:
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

      setStatus(`1단계: ${AGENT_LABELS[commander]}가 작업 규모 판단 중...`);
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

      setStatus(`${AGENT_LABELS[targetAgent]} 수정 반영 중...`);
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
    setStatus("지휘 중단됨");
  }

  return (
    <div style={{ background: "#09090b", color: "#f4f4f5", minHeight: "100vh", padding: "20px", boxSizing: "border-box", fontFamily: "sans-serif" }}>
      {/* 상단 제어 바 */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid #27272a", paddingBottom: "12px", marginBottom: "16px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          <strong style={{ fontSize: "16px", letterSpacing: "1px" }}>TRIDUO</strong>
          <span style={{ fontSize: "12px", color: isRunning ? "#34d399" : "#a1a1aa" }}>{status}</span>
        </div>

        <button
          onClick={handleToggleLoginView}
          style={{ background: showLogins ? "#ef4444" : "#27272a", color: "#fff", border: "1px solid #52525b", padding: "6px 12px", cursor: "pointer", fontSize: "12px" }}
        >
          {showLogins ? "로그인 창 닫기" : "AI 계정 연결"}
        </button>
      </div>

      {!showLogins && (
        <>
          {/* 에이전트 라인업 바 */}
          <div style={{ display: "flex", flexWrap: "wrap", gap: "20px", alignItems: "center", background: "#121215", border: "1px solid #27272a", padding: "10px 16px", marginBottom: "14px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <span style={{ fontSize: "12px", color: "#60a5fa", fontWeight: "bold" }}>총괄:</span>
              <select
                value={commander}
                onChange={(e) => handleSelectCommander(e.target.value as AgentType)}
                style={{ background: "#18181b", color: "#fff", border: "1px solid #3f3f46", padding: "4px 10px", fontSize: "12px", fontWeight: "bold" }}
              >
                <option value="gemini">GEMINI</option>
                <option value="chatgpt">CHATGPT</option>
                <option value="claude">CLAUDE</option>
              </select>

              <label style={{ display: "flex", alignItems: "center", gap: "4px", fontSize: "12px", color: "#93c5fd", cursor: "pointer", marginLeft: "4px" }}>
                <input
                  type="checkbox"
                  checked={commanderSelfWork}
                  onChange={(e) => setCommanderSelfWork(e.target.checked)}
                />
                직접 코딩 참여
              </label>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <span style={{ fontSize: "12px", color: "#34d399", fontWeight: "bold" }}>팀원:</span>
              {(["gemini", "chatgpt", "claude"] as AgentType[])
                .filter((a) => a !== commander)
                .map((agent) => (
                  <label key={agent} style={{ display: "flex", alignItems: "center", gap: "4px", fontSize: "12px", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={enabledWorkers[agent]}
                      onChange={() => toggleWorker(agent)}
                    />
                    {AGENT_LABELS[agent]}
                  </label>
                ))}
            </div>
          </div>

          {/* 미션 입력 및 실행 (원클릭 올 오토) */}
          <div style={{ display: "flex", gap: "10px", marginBottom: "18px" }}>
            <textarea
              rows={2}
              placeholder="무엇을 만들까요? 입력 후 실행하면 설계부터 구현, Blender/VS Code 실행까지 전부 자동으로 완료됩니다."
              value={mission}
              onChange={(e) => setMission(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !isRunning) {
                  e.preventDefault();
                  handleStartCommand();
                }
              }}
              style={{ flex: 1, background: "#121215", color: "#fff", border: "1px solid #3f3f46", padding: "12px", fontSize: "14px", resize: "none" }}
            />
            {!isRunning ? (
              <button
                onClick={handleStartCommand}
                style={{ padding: "0 28px", background: "#fafafa", color: "#09090b", fontWeight: "bold", border: "none", cursor: "pointer", fontSize: "14px" }}
              >
                실행
              </button>
            ) : (
              <button
                onClick={handleStop}
                style={{ padding: "0 28px", background: "#ef4444", color: "#fff", fontWeight: "bold", border: "none", cursor: "pointer", fontSize: "14px" }}
              >
                중지
              </button>
            )}
          </div>

          {/* 실시간 진행 & 결과 보드 */}
          <div style={{ display: "grid", gridTemplateColumns: "0.85fr 1.65fr", gap: "16px" }}>
            {/* 왼쪽: 커맨더 판단 로그 */}
            <div style={{ background: "#121215", border: "1px solid #1d4ed8", padding: "14px", display: "flex", flexDirection: "column", height: "490px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                <span style={{ color: "#60a5fa", fontWeight: "bold", fontSize: "13px" }}>
                  PLAN · {AGENT_LABELS[commander]}
                </span>
                <span style={{ fontSize: "11px", color: "#71717a" }}>자율 설계 로그</span>
              </div>
              <pre style={{ flex: 1, overflowY: "auto", whiteSpace: "pre-wrap", fontSize: "12px", lineHeight: "1.5", color: "#d4d4d8", background: "#09090b", padding: "10px", border: "1px solid #1f1f23", margin: 0 }}>
                {commanderPlanLog}
              </pre>
            </div>

            {/* 오른쪽: 자동 구현 산출물 */}
            <div style={{ display: "flex", flexDirection: "column", gap: "12px", height: "490px", overflowY: "auto" }}>
              {workerTasks.length === 0 ? (
                <div style={{ flex: 1, background: "#121215", border: "1px solid #27272a", display: "flex", alignItems: "center", justifyContent: "center", color: "#71717a", fontSize: "13px" }}>
                  목표를 입력하고 실행하면 결과가 이곳에 생성되며 로컬 툴이 자동으로 열립니다.
                </div>
              ) : (
                workerTasks.map((task) => {
                  const isCommanderCard = task.agent === commander;
                  return (
                    <div
                      key={task.agent}
                      style={{
                        flex: 1,
                        background: "#121215",
                        border: isCommanderCard ? "1px solid #2563eb" : "1px solid #27272a",
                        padding: "14px",
                        display: "flex",
                        flexDirection: "column",
                        minHeight: "230px",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                        <div>
                          <span style={{ color: isCommanderCard ? "#60a5fa" : "#34d399", fontWeight: "bold", fontSize: "13px", marginRight: "8px" }}>
                            {isCommanderCard ? `COMMANDER · ${AGENT_LABELS[task.agent]}` : `WORKER · ${AGENT_LABELS[task.agent]}`}
                          </span>
                          <span style={{ fontSize: "11px", color: "#a1a1aa", background: "#18181b", padding: "2px 6px", border: "1px solid #27272a" }}>
                            {task.assignedRole}
                          </span>
                        </div>
                      </div>

                      <pre style={{ flex: 1, overflowY: "auto", whiteSpace: "pre-wrap", fontSize: "12px", lineHeight: "1.5", color: "#d4d4d8", background: "#09090b", padding: "8px", border: "1px solid #1f1f23", margin: 0 }}>
                        {task.output}
                      </pre>

                      {/* 피드백 수정 후 자동 재배포 */}
                      <div style={{ display: "flex", gap: "6px", marginTop: "8px" }}>
                        <input
                          type="text"
                          placeholder={`${AGENT_LABELS[task.agent]} 결과물 수정 지시 후 엔터 (자동 재실행)`}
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
                          style={{ flex: 1, background: "#18181b", color: "#f4f4f5", border: "1px solid #3f3f46", padding: "6px 10px", fontSize: "12px" }}
                        />
                        <button
                          disabled={isRunning}
                          onClick={() => handleSendFeedback(task.agent)}
                          style={{ background: "#27272a", color: "#fff", border: "1px solid #3f3f46", padding: "6px 12px", fontSize: "11px", fontWeight: "bold", cursor: isRunning ? "not-allowed" : "pointer" }}
                        >
                          수정
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default App;