// English is the page's own text; Korean replaces it. The choice is remembered, and the first visit
// follows the browser's language.
const KO = {
  navHow: "작동 방식",
  navFeatures: "기능",
  navDownload: "다운로드",
  eyebrow: "Gemini · ChatGPT · Claude",
  heroTitle: "AI 셋이 한 팀으로,<br>끝까지 완성합니다.",
  heroLead: "만들고 싶은 걸 말하세요. Triduo가 Gemini, ChatGPT, Claude를 한 팀으로 묶습니다. 일을 나누고, 동시에 만들고, 결과를 직접 테스트하고, 고장 난 곳은 될 때까지 고칩니다.",
  ctaDownload: "Windows용 다운로드",
  ctaHow: "작동 방식 보기",
  heroFine: "무료 · Windows 10, 11 · 이미 쓰는 AI 계정으로 사용",
  demoAsk: "인피니티 풀이 있는 절벽 위 빌라를 3D 장면으로 만들어줘",
  stepPlan: "계획",
  stepBuild: "제작",
  stepCheck: "검사",
  demoStatus: "이미지 검수 · ChatGPT가 렌더링한 세 화면을 보고 있어요…",
  demoRole1: "빌라와 실내",
  demoRole2: "절벽, 수영장, 조명",
  demoDone: "완료",
  demoTime: "9분 41초 경과",
  demoComposer: "이 결과에서 바꿀 점을 말해 주세요",
  demoSend: "보내기",
  howTitle: "메시지 하나에서 동작하는 결과까지",
  how1Title: "계획",
  how1Body: "커맨더 AI가 요청을 읽고 일을 나눈 뒤, 나눈 부분들이 어떻게 맞물릴지 정합니다.",
  how2Title: "함께 제작",
  how2Body: "AI마다 맡은 부분을 동시에 만듭니다. 큰 프로젝트도 모델 하나를 기다리지 않습니다.",
  how3Title: "진짜로 검사",
  how3Body: "Triduo가 테스트를 돌리고, 웹페이지는 브라우저로 열고, 3D 모델은 Blender로 렌더링한 뒤 AI가 결과를 직접 봅니다.",
  how4Title: "될 때까지 수정",
  how4Body: "오류는 그 코드를 쓴 AI에게 돌아갑니다. 막히면 다른 AI가 이어받습니다.",
  featTitle: "끝까지 완성하도록 만들었습니다",
  f1Title: "API 키 없이, 쓰던 AI 계정으로",
  f1Body: "이미 쓰는 Gemini, ChatGPT, Claude 계정으로 로그인하세요. 하나만, 둘, 셋 다 써도 됩니다.",
  f2Title: "눈으로 검수하는 Blender 3D",
  f2Body: "게임 에셋과 시네마틱 장면을 GLB, FBX, .blend 파일로 만듭니다. 매번 렌더링해서 검수한 뒤에 보여드립니다.",
  f3Title: "브라우저로 테스트하는 웹앱",
  f3Body: "페이지를 실제 브라우저로 열어 캡처하고, 오류와 레이아웃, 요청한 세부 사항을 확인합니다.",
  f4Title: "계속 지켜야 할 예시",
  f4Body: "\"케이크 3개 4,000원이면 12,000원\" 같은 예시를 저장하세요. 이후 모든 변경을 예시로 검사하고, 예시를 깨야 할 땐 먼저 물어봅니다.",
  f5Title: "Fast 또는 Quality",
  f5Body: "Fast는 좋은 결과를 빠르게 줍니다. Quality는 다른 AI의 코드 리뷰와 최대 세 번의 이미지 검수를 더합니다.",
  f6Title: "파일은 내 PC에",
  f6Body: "프로젝트는 내 컴퓨터 폴더에 저장됩니다. 새 버전이 나오면 Triduo가 알아서 업데이트합니다.",
  dlTitle: "Triduo 써보기",
  dlBody: "설치 파일을 받고, AI 하나 이상에 로그인한 뒤, 첫 프로젝트를 말해 보세요.",
  need1: "Windows 10 또는 11",
  need2: "Gemini, ChatGPT, Claude 계정 중 하나 (Claude는 유료 요금제 필요)",
  need3: "3D 모델은 Blender, 웹앱은 Node.js가 필요합니다. 없으면 Triduo가 알려줍니다.",
  allReleases: "전체 버전과 변경 사항",
  footerNote: "Gemini, ChatGPT, Claude는 각 소유자의 상표입니다. Triduo는 이들과 제휴 관계가 아닙니다.",
};

const nodes = [...document.querySelectorAll("[data-i18n]")];
const english = new Map(nodes.map((node) => [node, node.innerHTML]));
const toggle = document.getElementById("lang-toggle");

function setLanguage(language) {
  for (const node of nodes) {
    const korean = KO[node.dataset.i18n];
    node.innerHTML = language === "ko" && korean ? korean : english.get(node);
  }
  document.documentElement.lang = language;
  document.title = language === "ko" ? "Triduo · AI 셋이 한 팀으로 완성하는 프로젝트" : "Triduo · Three AIs, one finished project";
  toggle.textContent = language === "ko" ? "English" : "한국어";
  toggle.setAttribute("aria-label", language === "ko" ? "View in English" : "한국어로 보기");
  try { localStorage.setItem("triduo-language", language); } catch { /* Private windows keep the choice for this visit. */ }
}

let saved = null;
try { saved = localStorage.getItem("triduo-language"); } catch { /* No storage; follow the browser. */ }
let current = saved ?? (navigator.language?.toLowerCase().startsWith("ko") ? "ko" : "en");
setLanguage(current);
toggle.addEventListener("click", () => {
  current = current === "ko" ? "en" : "ko";
  setLanguage(current);
});
