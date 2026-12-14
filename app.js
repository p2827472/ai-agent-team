// AI 에이전트 팀: 대장 클로드가 일을 나누고, 부하 제미나이와 GPT가 일하고, 대장이 최종 정리한다.
// 서버 없이 브라우저에서 각 회사 API를 직접 부른다. 키는 이 브라우저의 localStorage에만 저장한다.
import Anthropic from "./vendor/anthropic-sdk.js";
import { ACCEPT, MAX_TOTAL_BYTES, readAttachment, claudeContent, geminiParts, openaiInput, sizeText } from "./files.js";

const STORE_KEY = "aiAgentTeam.settings.v1";

const DEFAULT_MODELS = {
  claudeModel: "claude-opus-5-5",
  geminiModel: "gemini-4-carbon",
  openaiModel: "gpt-6.3-astra",
};

// 거절(refusal) 때 서버가 다른 모델로 이어 주는 기능을 쓸 수 있는 클로드 모델
const FALLBACK_MODELS = new Set([
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-sonnet-5-5",
]);

const $ = (id) => document.getElementById(id);

// ---------- 설정 ----------
function loadSettings() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
  } catch {
    saved = {};
  }
  const s = {
    anthropicKey: "",
    geminiKey: "",
    openaiKey: "",
    claudeEffort: "medium",
    demo: null,
    ...DEFAULT_MODELS,
    ...saved,
  };
  // 처음 쓰는 사람은 키가 없으니 연습 모드로 시작
  if (s.demo === null) s.demo = !s.anthropicKey;
  return s;
}

function saveSettings(s) {
  localStorage.setItem(STORE_KEY, JSON.stringify(s));
}

let settings = loadSettings();

function fillSettingsForm() {
  for (const k of ["anthropicKey", "geminiKey", "openaiKey", "claudeModel", "geminiModel", "openaiModel", "claudeEffort"]) {
    $(k).value = settings[k] || "";
  }
  $("demo").checked = !!settings.demo;
}

function readSettingsForm() {
  const s = { ...settings };
  for (const k of ["anthropicKey", "geminiKey", "openaiKey", "claudeModel", "geminiModel", "openaiModel", "claudeEffort"]) {
    s[k] = $(k).value.trim();
  }
  for (const k of Object.keys(DEFAULT_MODELS)) if (!s[k]) s[k] = DEFAULT_MODELS[k];
  s.demo = $("demo").checked;
  return s;
}

function updateModeBadge() {
  const b = $("modeBadge");
  if (settings.demo) {
    b.textContent = "🧪 연습 모드 (가짜 응답)";
    b.className = "badge demo";
  } else {
    const ready = [
      settings.anthropicKey ? "대장✔" : "대장✖",
      settings.geminiKey ? "제미나이✔" : "제미나이✖",
      settings.openaiKey ? "GPT✔" : "GPT✖",
    ];
    b.textContent = "🔑 실제 모드 · " + ready.join(" ");
    b.className = "badge";
  }
}

// ---------- 화면 단계 표시 ----------
const STATE_TEXT = { wait: "대기", run: "진행 중", ok: "완료", fail: "실패", skip: "건너뜀" };

function setStep(id, state, text, order) {
  const el = $(id);
  const badge = el.querySelector(".state");
  badge.dataset.state = state;
  badge.textContent = STATE_TEXT[state];
  if (text !== undefined) {
    const body = el.querySelector(".body");
    body.textContent = "";
    if (state === "fail") {
      const span = document.createElement("span");
      span.className = "err";
      span.textContent = text;
      body.appendChild(span);
    } else {
      body.textContent = text;
    }
  }
  if (order !== undefined) {
    const o = el.querySelector(".order");
    if (o) o.textContent = order;
  }
}

function resetFlow() {
  $("flow").hidden = false;
  for (const id of ["step-plan", "step-gemini", "step-gpt", "step-final"]) setStep(id, "wait", "", "");
  $("copy").hidden = true;
}

function showNotice(msg) {
  const n = $("notice");
  n.textContent = msg;
  n.hidden = !msg;
}

// ---------- 오류 문장 ----------
function friendlyError(who, err) {
  const status = err?.status ?? err?.httpStatus;
  const raw = err?.message || "";
  if (status === 401 || status === 403 || /api key|api_key|invalid.*key|authentication/i.test(raw))return `${who}: 키가 맞지 않거나 권한이 없어요. 설정에서 키를 확인해 주세요.`;
  if (status === 404) return `${who}: 모델 이름을 찾지 못했어요. 설정에서 모델 이름을 확인해 주세요.`;
  if (status === 413) return `${who}: 첨부 파일이 너무 커서 받지 않았어요. 파일 수나 크기를 줄여 주세요.`;
  if (status === 429) return `${who}: 요청이 너무 많거나 계정 잔액·한도가 부족해요. 잠시 뒤 다시 해 보세요.`;
  if (status >= 500) return `${who}: 회사 서버에 일시적인 문제가 있어요. 잠시 뒤 다시 해 보세요.`;
  if (err instanceof TypeError || /failed to fetch|network|connection error/i.test(raw)) {
    return `${who}: 서버에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.`;
  }
  if (status === 400) return `${who}: 요청을 받아 주지 않았어요. (회사 설명: ${raw})`;
  return `${who}: ${raw || "알 수 없는 오류가 났어요."}`;
}

// ---------- 대장: Claude ----------
function claudeClient() {
  return new Anthropic({ apiKey: settings.anthropicKey, dangerouslyAllowBrowser: true });
}

async function askClaude({ system, user, schema, files = [] }) {
  const client = claudeClient();
  const params = {
    model: settings.claudeModel,
    max_tokens: 16000,
    system,
    messages: [{ role: "user", content: files.length ? claudeContent(user, files) : user }],
    output_config: { effort: settings.claudeEffort || "medium" },
  };
  if (schema) params.output_config.format = { type: "json_schema", schema };

  let res;
  if (FALLBACK_MODELS.has(settings.claudeModel)) {
    // 안전 분류기가 거절하면 서버가 알맞은 모델로 이어서 답하게 한다
    res = await client.beta.messages.create({
      ...params,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
  } else {
    res = await client.messages.create(params);
  }

  if (res.stop_reason === "refusal") {
    throw new Error("대장이 이 요청은 도와줄 수 없다고 했어요. 요청 내용을 바꿔 보세요.");
  }
  const text = res.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  if (!text) throw new Error("대장이 빈 답을 보냈어요.");
  if (res.stop_reason === "max_tokens") return text + "\n\n(답이 너무 길어 중간에 끊겼어요.)";
  return text;
}

// ---------- 부하: Gemini ----------
async function askGemini({ system, user, files = [] }) {
  const model = encodeURIComponent(settings.geminiModel);
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": settings.geminiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: geminiParts(user, files) }],
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(data?.error?.message || `HTTP ${r.status}`);
    e.status = r.status;
    throw e;
  }
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = parts
    .filter((p) => typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("")
    .trim();
  if (!text) {
    const why = data?.promptFeedback?.blockReason || data?.candidates?.[0]?.finishReason;
    throw new Error(why ? `빈 답을 보냈어요 (${why}).` : "빈 답을 보냈어요.");
  }
  return text;
}

// ---------- 부하: GPT ----------
async function askGPT({ system, user, files = [] }) {
  const r = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${settings.openaiKey}` },
    body: JSON.stringify({ model: settings.openaiModel, instructions: system, input: files.length ? openaiInput(user, files) : user }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(data?.error?.message || `HTTP ${r.status}`);
    e.status = r.status;
    throw e;
  }
  let text = typeof data.output_text === "string" ? data.output_text : "";
  if (!text) {
    text = (data.output || [])
      .filter((o) => o.type === "message")
      .flatMap((o) => o.content || [])
      .filter((c) => c.type === "output_text")
      .map((c) => c.text)
      .join("");
  }
  text = text.trim();
  if (!text) throw new Error("빈 답을 보냈어요.");
  return text;
}

// ---------- 연습 모드(가짜 응답) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const demoFail = new URLSearchParams(location.search).get("demoFail"); // ?demoFail=gemini 또는 gpt

async function fakeClaudePlan(task, files = []) {
  await sleep(900);
  const seen = files.length ? `첨부 파일 ${files.length}개(${files.map((f) => f.name).join(", ")})도 함께 읽었다고 치고, ` : "";
  return JSON.stringify({
    summary: `${seen}"${short(task)}" 일을 두 갈래로 나눴어요. 제미나이는 내용의 뼈대와 자료를, GPT는 실제로 쓸 수 있는 활동과 예시를 맡아요. 두 결과를 비교해 더 나은 점을 골라 합칠게요.`,
    gemini_task: `다음 일의 핵심 내용과 순서를 정리해 줘: ${task}`,
    gpt_task: `다음 일에 바로 쓸 수 있는 구체적인 활동과 예시를 만들어 줘: ${task}`,
  });
}

async function fakeWorker(name, order, files = []) {
  await sleep(name === "gemini" ? 1400 : 1900);
  if (demoFail === name) {
    const e = new Error("연습용으로 일부러 낸 오류예요.");
    e.status = 500;
    throw e;
  }
  const got = files.length ? `\n\n받은 파일: ${files.map((f) => f.name).join(", ")}` : "";
  if (name === "gemini") {
    return `(연습용 가짜 답) 제미나이가 정리한 뼈대예요.\n\n1. 목표 정하기\n2. 필요한 자료 모으기\n3. 단계별 순서 짜기\n4. 마무리와 점검\n\n받은 지시: ${short(order, 60)}${got}`;
  }
  return `(연습용 가짜 답) GPT가 만든 활동 예시예요.\n\n• 짝 활동: 서로 설명해 보기\n• 모둠 활동: 역할 나눠 해 보기\n• 확인 활동: 3문항 퀴즈로 점검\n\n받은 지시: ${short(order, 60)}${got}`;
}

async function fakeClaudeFinal(task, results) {
  await sleep(1200);
  const okList = Object.entries(results)
    .filter(([, v]) => v.ok)
    .map(([k]) => (k === "gemini" ? "제미나이" : "GPT"));
  const failList = Object.entries(results)
    .filter(([, v]) => !v.ok)
    .map(([k]) => (k === "gemini" ? "제미나이" : "GPT"));
  let msg = `(연습용 가짜 답) "${short(task)}"에 대한 최종 정리예요.\n\n`;
  msg += `${okList.length ? okList.join("와 ") + "의 결과를 비교해서 합쳤어요." : "부하 결과가 하나도 없어서 대장이 혼자 정리했어요."}\n`;
  if (failList.length) msg += `${failList.join(", ")}은(는) 실패해서 빼고 정리했어요.\n`;
  msg += `\n1. 목표: 무엇을 이룰지 한 문장으로 정해요.\n2. 순서: 준비 → 활동 → 점검 순서로 진행해요.\n3. 활동: 짝 활동, 모둠 활동, 확인 퀴즈를 넣어요.\n\n실제 모드로 바꾸면 이 자리에 진짜 답이 나와요.`;
  return msg;
}

function short(s, n = 30) {
  s = String(s).replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n) + "…" : s;
}

// ---------- 프롬프트 ----------
const PLAN_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "사용자에게 보여 줄 작전 요약(2~4문장, 한국어)" },
    gemini_task: { type: "string", description: "부하 제미나이에게 줄 구체적인 지시(한국어)" },
    gpt_task: { type: "string", description: "부하 GPT에게 줄 구체적인 지시(한국어)" },
  },
  required: ["summary", "gemini_task", "gpt_task"],
  additionalProperties: false,
};

const PLAN_SYSTEM = `너는 AI 에이전트 팀의 대장(두뇌)이다. 부하는 둘이다: 제미나이(Google)와 GPT(OpenAI).
사용자가 맡긴 일을 살펴보고, 두 부하에게 줄 지시를 만든다.
- 일을 나눌 수 있으면 서로 겹치지 않게 나누고, 나누기 어려우면 같은 일을 다른 관점(예: 꼼꼼한 정리 vs 창의적인 예시)으로 맡겨 비교할 수 있게 한다.
- 각 지시는 부하가 원래 질문을 못 봐도 일할 수 있게 필요한 맥락을 모두 담는다.
- 모든 글은 한국어로, 영어를 섞지 않는다.
- 첨부 파일이 있으면 내용을 확인하고, 부하들도 같은 파일을 받는다는 것을 알고 지시한다(파일 내용을 지시에 다시 옮겨 적을 필요는 없다).
- 결과는 정해진 JSON 형식으로만 낸다.`;

const WORKER_SYSTEM = `너는 AI 에이전트 팀의 부하다. 대장이 준 지시대로 일하고 결과만 낸다.
- 한국어로 답하고, 영어를 섞지 않는다.
- 첨부 파일이 있으면 그 내용을 근거로 일한다.
- 모르는 것은 지어내지 말고 모른다고 쓴다.
- 대장이 검토하기 쉽게 핵심부터, 짧은 단락과 목록으로 쓴다.`;

const FINAL_SYSTEM = `너는 AI 에이전트 팀의 대장(두뇌)이다. 두 부하(제미나이, GPT)의 결과를 검토해 사용자에게 줄 최종 답을 쓴다.
- 두 결과를 비교해 맞는 것, 더 좋은 것을 골라 합치고, 틀리거나 근거 없는 내용은 고치거나 뺀다. 첨부 파일이 있으면 파일 내용과 맞는지 확인한다.
- 실패한 부하가 있으면 남은 결과와 네 판단으로 채운다.
- 맨 앞에 핵심 답을 두고, 끝에 "검토 메모"로 두 부하 결과의 차이와 네가 고친 점을 2~3줄로 적는다.
- 한국어로만 쓰고 영어를 섞지 않는다. 마크다운 기호(#, **)는 쓰지 말고 번호와 줄바꿈으로 정리한다.`;

function parsePlan(text, task) {
  try {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    const obj = JSON.parse(text.slice(start, end + 1));
    if (obj.gemini_task && obj.gpt_task) return obj;
  } catch {
    /* 아래 기본값 사용 */
  }
  return {
    summary: "작전표를 읽지 못해서 두 부하에게 같은 일을 맡기고 결과를 비교할게요.",
    gemini_task: task,
    gpt_task: task,
  };
}

// ---------- 전체 흐름 ----------
let running = false;

async function runTeam() {
  if (running) return;
  const task = $("task").value.trim();
  const files = attachments.slice();
  if (!task && files.length) {
    $("task").value = "첨부한 파일을 읽고 핵심을 정리해 줘.";
    return runTeam();
  }
  if (!task) {
    showNotice("대장에게 맡길 일을 먼저 적어 주세요.");
    $("task").focus();
    return;
  }
  if (!settings.demo && !settings.anthropicKey) {
    showNotice("대장 클로드의 API 키가 없어요. ⚙️ 설정에서 키를 넣거나 연습 모드를 켜 주세요.");
    return;
  }
  showNotice("");
  running = true;
  $("run").disabled = true;
  $("run").textContent = "⏳ 팀이 일하는 중…";
  resetFlow();

  try {
    // ① 대장 작전
    setStep("step-plan", "run", "대장이 일을 나누고 있어요…");
    let plan;
    try {
      const planText = settings.demo
        ? await fakeClaudePlan(task, files)
        : await askClaude({ system: PLAN_SYSTEM, user: `사용자가 맡긴 일:\n${task}`, schema: PLAN_SCHEMA, files });
      plan = parsePlan(planText, task);
      setStep("step-plan", "ok", plan.summary);
    } catch (err) {
      setStep("step-plan", "fail", friendlyError("대장 클로드", err));
      for (const id of ["step-gemini", "step-gpt", "step-final"]) setStep(id, "skip", "대장이 작전을 못 짜서 멈췄어요.");
      return;
    }

    // ②③ 부하 둘을 동시에
    const workers = [
      { key: "gemini", step: "step-gemini", who: "제미나이", order: plan.gemini_task, hasKey: !!settings.geminiKey, call: askGemini },
      { key: "gpt", step: "step-gpt", who: "GPT", order: plan.gpt_task, hasKey: !!settings.openaiKey, call: askGPT },
    ];

    const results = {};
    await Promise.all(
      workers.map(async (w) => {
        if (!settings.demo && !w.hasKey) {
          setStep(w.step, "skip", `${w.who} 키가 없어서 이번에는 빠졌어요.`, w.order);
          results[w.key] = { ok: false, error: "키 없음" };
          return;
        }
        setStep(w.step, "run", `${w.who}가 일하고 있어요…`, w.order);
        try {
          const userMsg = `대장의 지시:\n${w.order}\n\n참고로, 사용자가 처음 맡긴 일:\n${task}`;
          const out = settings.demo ? await fakeWorker(w.key, w.order, files) : await w.call({ system: WORKER_SYSTEM, user: userMsg, files });
          results[w.key] = { ok: true, text: out };
          setStep(w.step, "ok", out);
        } catch (err) {
          const msg = friendlyError(w.who, err);
          results[w.key] = { ok: false, error: msg };
          setStep(w.step, "fail", msg);
        }
      })
    );

    // ④ 대장 최종 정리
    setStep("step-final", "run", "대장이 부하들의 결과를 검토하고 있어요…");
    try {
      const report = workers
        .map((w) => {
          const r = results[w.key];
          return `[부하 ${w.who}]\n받은 지시: ${w.order}\n결과: ${r.ok ? r.text : `실패 (${r.error})`}`;
        })
        .join("\n\n");
      const finalText = settings.demo
        ? await fakeClaudeFinal(task, results)
        : await askClaude({
            system: FINAL_SYSTEM,
            user: `사용자가 맡긴 일:\n${task}\n\n네가 세운 작전:\n${plan.summary}\n\n부하들의 결과:\n${report}`,
            files,
          });
      setStep("step-final", "ok", finalText);
      $("copy").hidden = false;
    } catch (err) {
      setStep("step-final", "fail", friendlyError("대장 클로드", err));
    }
  } finally {
    running = false;
    $("run").disabled = false;
    $("run").textContent = "▶ 팀에게 맡기기";
  }
}

// ---------- 첨부 파일 ----------
let attachments = [];

function renderAttachments() {
  const list = $("fileList");
  list.textContent = "";
  for (const [i, f] of attachments.entries()) {
    const li = document.createElement("li");
    const icon = f.kind === "image" ? "🖼️" : f.kind === "pdf" ? "📕" : "📄";
    const name = document.createElement("span");
    name.className = "fname";
    name.textContent = `${icon} ${f.name}`;
    const meta = document.createElement("span");
    meta.className = "fmeta";
    meta.textContent = f.kind === "text" ? `${f.from} 글 ${f.text.length.toLocaleString()}자${f.clipped ? " (일부)" : ""}` : sizeText(f.size);
    const del = document.createElement("button");
    del.type = "button";
    del.className = "fdel";
    del.textContent = "✕";
    del.title = "빼기";
    del.setAttribute("aria-label", `${f.name} 빼기`);
    del.addEventListener("click", () => {
      attachments.splice(i, 1);
      renderAttachments();
    });
    li.append(name, meta, del);
    list.appendChild(li);
  }
  list.hidden = attachments.length === 0;
}

async function addFiles(fileList) {
  const errors = [];
  for (const file of Array.from(fileList)) {
    const total = attachments.reduce((n, f) => n + f.size, 0);
    if (total + file.size > MAX_TOTAL_BYTES) {
      errors.push(`${file.name}: 파일을 모두 합쳐 ${sizeText(MAX_TOTAL_BYTES)}까지만 올릴 수 있어요.`);
      continue;
    }
    if (attachments.some((f) => f.name === file.name && f.size === file.size)) continue;
    try {
      attachments.push(await readAttachment(file));
    } catch (err) {
      errors.push(`${file.name}: ${err.message}`);
    }
  }
  renderAttachments();
  showNotice(errors.join("\n"));
}

// ---------- 이벤트 연결 ----------
$("fileInput").setAttribute("accept", ACCEPT);
$("fileInput").addEventListener("change", async (e) => {
  await addFiles(e.target.files);
  e.target.value = "";
});
const drop = $("askCard");
drop.addEventListener("dragover", (e) => {
  e.preventDefault();
  drop.classList.add("dragging");
});
drop.addEventListener("dragleave", () => drop.classList.remove("dragging"));
drop.addEventListener("drop", async (e) => {
  e.preventDefault();
  drop.classList.remove("dragging");
  if (e.dataTransfer?.files?.length) await addFiles(e.dataTransfer.files);
});

$("run").addEventListener("click", runTeam);
$("task").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) runTeam();
});

$("openSettings").addEventListener("click", () => {
  fillSettingsForm();
  $("settings").showModal();
});

$("saveSettings").addEventListener("click", () => {
  settings = readSettingsForm();
  saveSettings(settings);
  updateModeBadge();
  showNotice("");
  $("settings").close();
});

$("resetModels").addEventListener("click", () => {
  $("claudeModel").value = DEFAULT_MODELS.claudeModel;
  $("geminiModel").value = DEFAULT_MODELS.geminiModel;
  $("openaiModel").value = DEFAULT_MODELS.openaiModel;
  $("claudeEffort").value = "medium";
});

$("clearKeys").addEventListener("click", () => {
  if (!confirm("이 브라우저에 저장된 키 세 개를 모두 지울까요?")) return;
  for (const k of ["anthropicKey", "geminiKey", "openaiKey"]) $(k).value = "";
  settings = { ...readSettingsForm(), anthropicKey: "", geminiKey: "", openaiKey: "", demo: true };
  $("demo").checked = true;
  saveSettings(settings);
  updateModeBadge();
});

$("copy").addEventListener("click", async () => {
  const text = $("step-final").querySelector(".body").textContent;
  try {
    await navigator.clipboard.writeText(text);
    $("copy").textContent = "✅ 복사했어요";
  } catch {
    $("copy").textContent = "복사하지 못했어요";
  }
  setTimeout(() => ($("copy").textContent = "📋 최종 답 복사"), 1600);
});

updateModeBadge();
