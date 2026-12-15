/* LLMClient: 브라우저에서 AI API를 바로 호출한다.
 *
 *   mock      : API 없이 그럴듯한 예시 데이터를 만든다(체험용)
 *   anthropic : Claude API (Messages API, 브라우저 직접 호출 헤더 사용)
 *   gemini    : Google Gemini API (OpenAI 호환 주소)
 *   openai    : OpenAI 호환 Chat Completions API
 *
 * 키는 방문자 브라우저에서 AI 회사로 바로 전송된다. 이 사이트(GitHub Pages)를 거치지 않는다. */
"use strict";

class LimitReached extends Error {}
class LLMError extends Error {}
/** AI가 안전 정책을 이유로 답변을 거절했다. */
class LLMRefused extends LLMError {}

const LLM = (() => {
  // ---------- 연결 설정
  function currentConfig() {
    const s = Store.read().setting;
    const provider = CONFIG.PROVIDERS.includes(s.llm_provider) ? s.llm_provider : "mock";
    return {
      provider,
      api_key: provider === "mock" ? "" : Store.getKey(),
      model: s.llm_model || "",
      base_url: s.llm_base_url || CONFIG.DEFAULT_OPENAI_BASE_URL,
    };
  }
  const defaultModel = (provider) => CONFIG.DEFAULT_MODEL[provider] || "";
  /** 사용자가 연결 방식을 한 번이라도 골랐는지. */
  const isConfigured = () => !!Store.getSetting("llm_provider");

  function saveConfig(cfg, remember) {
    Store.tx((d) => {
      d.setting.llm_provider = cfg.provider;
      d.setting.llm_model = cfg.model || "";
      d.setting.llm_base_url = cfg.base_url || "";
    });
    Store.setKey(cfg.provider === "mock" ? "" : cfg.api_key, remember);
  }

  /** 아주 짧은 요청을 한 번 보내 키와 모델이 맞는지 확인한다. 실패하면 LLMError. */
  async function checkConnection(cfg) {
    if (!canCall()) throw new LLMError("오늘 AI 호출 상한에 도달해 연결을 확인할 수 없습니다.");
    await new LLMClient(cfg).call("짧게 답하라.", "연결 확인이다. '확인'이라고만 답하라.", {}, [0]);
    countCall();
  }

  // ---------- 호출 수 기록
  function calls(field) {
    const row = Store.read().apiLog[Util.today()];
    return row ? row[field] || 0 : 0;
  }
  const callsToday = () => calls("calls");
  const filteredToday = () => calls("filtered");
  const dailyLimit = () => parseInt(Store.getSetting("daily_call_limit", CONFIG.DAILY_CALL_LIMIT), 10);
  const canCall = (n = 1) => callsToday() + n <= dailyLimit();

  function bump(field, n) {
    Store.tx((d) => {
      const day = Util.today();
      // 지난날 기록은 일주일치만 남긴다
      for (const k of Object.keys(d.apiLog)) if (k < day && Object.keys(d.apiLog).length > 7) delete d.apiLog[k];
      const row = d.apiLog[day] || (d.apiLog[day] = { calls: 0, filtered: 0 });
      row[field] = (row[field] || 0) + n;
    });
  }
  const countCall = () => bump("calls", 1);
  const countFiltered = (n = 1) => bump("filtered", n);

  /** 응답에서 JSON 객체 하나를 꺼낸다. 코드 블록(```json)도 처리. */
  function extractJson(text) {
    text = String(text || "").replace(/```(?:json)?/g, "");
    const start = text.indexOf("{"), end = text.lastIndexOf("}");
    if (start < 0 || end <= start) throw new SyntaxError("JSON 없음");
    return JSON.parse(text.slice(start, end + 1));
  }

  return { currentConfig, defaultModel, isConfigured, saveConfig, checkConnection, callsToday, filteredToday,
    dailyLimit, canCall, countCall, countFiltered, extractJson };
})();

class LLMClient {
  constructor(cfg) {
    this.cfg = cfg || LLM.currentConfig();
    this.provider = this.cfg.provider;
    if (!CONFIG.PROVIDERS.includes(this.provider)) throw new LLMError(`지원하지 않는 AI: ${this.provider}`);
    if (this.provider !== "mock" && !this.cfg.api_key) {
      throw new LLMError("API 키가 설정되지 않았습니다. 'AI 연결' 화면에서 입력하세요.");
    }
  }

  /** JSON 응답을 받아 requiredKey가 있는지 확인. 형식 오류면 1회 재요청. */
  async requestJson(system, user, meta, requiredKey) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!LLM.canCall()) throw new LimitReached("오늘 호출 상한에 도달했습니다.");
      let text;
      try {
        text = await this.call(system, user, meta);
      } finally {
        LLM.countCall(); // 거절·오류도 호출 1회로 센다
      }
      try {
        const data = LLM.extractJson(text);
        if (data && typeof data === "object" && requiredKey in data) return data;
        lastErr = `'${requiredKey}' 키 없음`;
      } catch (e) {
        lastErr = e.message;
      }
      user += "\n\n앞선 응답의 형식이 잘못되었다. 지정한 JSON 형식만 다시 출력하라.";
    }
    throw new LLMError(`응답 형식 오류: ${lastErr}`);
  }

  async call(system, user, meta, waits) {
    if (this.provider === "mock") {
      await Util.sleep(50);
      return MockLLM.respond(meta);
    }
    // Gemini 무료 등급은 분당 횟수 제한이 빡빡해서 1분 넘게 기다려 본다
    waits = waits || (this.provider === "gemini" ? [0, 15, 30, 60] : [0, 10, 30]);
    let last = "응답 없음";
    for (const wait of waits) { // 429 등 일시 오류 재시도
      if (wait) await Util.sleep(wait * 1000);
      let r;
      try {
        r = await this.send(system, user);
      } catch (e) {
        if (e.name === "AbortError") { last = "응답 시간 초과"; continue; }
        throw new LLMError("API 호출 실패: 네트워크 오류 (주소와 네트워크를 확인하세요. 브라우저에서 호출을 허용하지 않는 서비스일 수도 있습니다)");
      }
      if ([429, 500, 502, 503, 529].includes(r.status)) { last = await errorMessage(r); continue; }
      if (r.status >= 400) throw new LLMError(await errorMessage(r));
      let data;
      try {
        data = await r.json();
        return this.read(data);
      } catch (e) {
        if (e instanceof LLMError) throw e;
        throw new LLMError("API 응답을 읽을 수 없습니다 (주소와 모델을 확인하세요)");
      }
    }
    throw new LLMError(`API가 응답하지 않습니다: ${last}`);
  }

  async send(system, user) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CONFIG.LLM_TIMEOUT_MS);
    try {
      return this.provider === "anthropic"
        ? await this.anthropic(system, user, ctrl.signal)
        : await this.openai(system, user, ctrl.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  anthropic(system, user, signal) {
    // 최신 Claude 모델은 temperature를 받지 않는다. 생각(thinking)도 max_tokens에 포함되므로 넉넉히 준다.
    const body = { model: this.cfg.model, max_tokens: 16000, system, messages: [{ role: "user", content: user }] };
    if (!/haiku-4|sonnet-4-5/.test(this.cfg.model)) body.output_config = { effort: "low" }; // effort를 지원하지 않는 예전 모델 제외
    return fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal,
      headers: {
        "x-api-key": this.cfg.api_key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        "anthropic-dangerous-direct-browser-access": "true", // 브라우저에서 바로 부르려면 필요
      },
      body: JSON.stringify(body),
    });
  }

  openai(system, user, signal) {
    const body = { model: this.cfg.model, messages: [{ role: "system", content: system }, { role: "user", content: user }] };
    let base = this.cfg.base_url;
    if (this.provider === "gemini") {
      base = CONFIG.GEMINI_BASE_URL;
      body.reasoning_effort = "low";
    }
    return fetch(base.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST", signal,
      headers: { "Authorization": `Bearer ${this.cfg.api_key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  read(data) {
    const refused = "AI가 이 내용의 생성을 거절했습니다. 주제나 수위를 바꿔 보세요.";
    if (this.provider === "anthropic") {
      if (data.stop_reason === "refusal") throw new LLMRefused(refused);
      return (data.content || []).filter((b) => b.type === "text").map((b) => b.text || "").join("");
    }
    const choice = data.choices[0];
    if (choice.finish_reason === "content_filter" || choice.message.refusal) throw new LLMRefused(refused);
    return choice.message.content || "";
  }
}

/** HTTP 오류를 사용자가 알아볼 수 있는 문장으로 바꾼다. */
async function errorMessage(r) {
  const hint = { 401: "API 키가 올바르지 않습니다", 403: "이 키로는 사용할 권한이 없습니다",
    404: "모델 이름이나 주소를 찾을 수 없습니다", 429: "요청 한도나 잔액이 부족합니다" }[r.status] ||
    (r.status < 500 ? "AI 서비스가 요청을 거부했습니다" : "AI 서비스에 일시적인 오류가 있습니다");
  let detail = "";
  if (r.status !== 401) { // 401 응답에는 키 일부가 섞여 올 수 있어 보여 주지 않는다
    try {
      let data = await r.json();
      if (Array.isArray(data)) data = data[0]; // Gemini는 오류를 목록으로 감싸 보내기도 한다
      detail = String(data.error.message).slice(0, 200);
      if (r.status === 400 && /api key not valid|valid api key/i.test(detail)) { // Gemini는 잘못된 키에 400을 준다
        return "API 키가 올바르지 않습니다 (400)";
      }
    } catch (e) { /* 본문 없음 */ }
  }
  return `${hint} (${r.status})` + (detail ? `: ${detail}` : "");
}
