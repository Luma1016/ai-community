"""LLMClient: LLM API 호출 (설계서 2.2, 요구 분석서 2.1.3).

제공자·키·모델은 'AI 연결' 화면(/ai)에서 저장한 값을 쓰고, 없으면 환경변수(.env) 값을 쓴다.
  mock      : API 없이 그럴듯한 예시 데이터를 만든다(개발·시연용)
  anthropic : Claude API (Messages API)
  gemini    : Google Gemini API (OpenAI 호환 주소 사용)
  openai    : OpenAI 호환 Chat Completions API
"""
import datetime
import json
import random
import re
import time

import requests

import config
import db


class LimitReached(Exception):
    pass


class LLMError(Exception):
    pass


class LLMRefused(LLMError):
    """AI가 안전 정책을 이유로 답변을 거절했다."""


# ---------------------------------------------------------------- 연결 설정
def current_config():
    """지금 쓸 AI 연결 설정. 화면에서 저장한 값이 환경변수보다 우선한다."""
    provider = db.get_setting("llm_provider")
    if provider:
        return {"provider": provider, "api_key": db.get_setting("llm_api_key") or "",
                "model": db.get_setting("llm_model") or "",
                "base_url": db.get_setting("llm_base_url") or config.DEFAULT_OPENAI_BASE_URL}
    return env_config(config.LLM_PROVIDER)


def default_model(provider):
    return {"anthropic": config.DEFAULT_ANTHROPIC_MODEL, "gemini": config.DEFAULT_GEMINI_MODEL}.get(provider, "")


def env_config(provider):
    provider = provider.lower()
    return {"provider": provider, "api_key": config.LLM_API_KEY,
            "model": config.LLM_MODEL or default_model(provider),
            "base_url": config.OPENAI_BASE_URL}


def save_config(cfg):
    for k in ("provider", "api_key", "model", "base_url"):
        db.set_setting(f"llm_{k}", cfg.get(k) or "")


def is_configured():
    """사용자가 연결 방식을 한 번이라도 골랐거나 .env에 실제 AI가 지정돼 있는지."""
    return bool(db.get_setting("llm_provider")) or config.LLM_PROVIDER != "mock"


def check_connection(cfg):
    """아주 짧은 요청을 한 번 보내 키와 모델이 맞는지 확인한다. 실패하면 LLMError."""
    if not can_call():
        raise LLMError("오늘 AI 호출 상한에 도달해 연결을 확인할 수 없습니다.")
    LLMClient(cfg=cfg)._call("짧게 답하라.", "연결 확인이다. '확인'이라고만 답하라.", {}, waits=(0,))
    _count_call()


# ---------------------------------------------------------------- 호출 수 기록
def _today():
    return datetime.date.today().isoformat()


def calls_today():
    with db.session() as c:
        row = c.execute("SELECT calls FROM api_log WHERE day=?", (_today(),)).fetchone()
    return row["calls"] if row else 0


def daily_limit():
    return int(db.get_setting("daily_call_limit", config.DAILY_CALL_LIMIT))


def can_call(n=1):
    return calls_today() + n <= daily_limit()


def _count_call():
    with db.session() as c:
        c.execute("INSERT INTO api_log(day, calls) VALUES(?, 1) "
                  "ON CONFLICT(day) DO UPDATE SET calls = calls + 1", (_today(),))


def count_filtered(n=1):
    with db.session() as c:
        c.execute("INSERT INTO api_log(day, filtered) VALUES(?, ?) "
                  "ON CONFLICT(day) DO UPDATE SET filtered = filtered + ?", (_today(), n, n))


def extract_json(text):
    """응답에서 JSON 객체 하나를 꺼낸다. 코드 블록(```json)도 처리."""
    text = re.sub(r"```(?:json)?", "", text or "")
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("JSON 없음")
    return json.loads(text[start:end + 1])


# ---------------------------------------------------------------- 호출
class LLMClient:
    def __init__(self, provider=None, cfg=None):
        self.cfg = cfg or (env_config(provider) if provider else current_config())
        self.provider = self.cfg["provider"]
        if self.provider not in config.PROVIDERS:
            raise ValueError(f"지원하지 않는 LLM_PROVIDER: {self.provider}")
        if self.provider != "mock" and not self.cfg["api_key"]:
            raise LLMError("API 키가 설정되지 않았습니다. 'AI 연결' 화면에서 입력하세요.")

    # ---------- public
    def request_json(self, system, user, meta, required_key):
        """JSON 응답을 받아 required_key가 있는지 확인. 형식 오류면 1회 재요청."""
        last_err = None
        for attempt in range(2):
            if not can_call():
                raise LimitReached("오늘 호출 상한에 도달했습니다.")
            try:
                text = self._call(system, user, meta)
            except LLMRefused:
                _count_call()
                raise
            _count_call()
            try:
                data = extract_json(text)
                if required_key in data:
                    return data
                last_err = f"'{required_key}' 키 없음"
            except (ValueError, json.JSONDecodeError) as e:
                last_err = str(e)
            user = user + "\n\n앞선 응답의 형식이 잘못되었다. 지정한 JSON 형식만 다시 출력하라."
        raise LLMError(f"응답 형식 오류: {last_err}")

    # ---------- providers
    def _call(self, system, user, meta, waits=None):
        if self.provider == "mock":
            return MockLLM.respond(meta)
        send = self._anthropic if self.provider == "anthropic" else self._openai
        if waits is None:  # Gemini 무료 등급은 분당 횟수 제한이 빡빡해서 1분 넘게 기다려 본다
            waits = (0, 15, 30, 60) if self.provider == "gemini" else (0, 10, 30)
        last = "응답 없음"
        for wait in waits:  # 429 등 일시 오류 재시도
            if wait:
                time.sleep(wait)
            try:
                r = send(system, user)
                if r.status_code in (429, 500, 502, 503, 529):
                    last = _error_message(r)
                    continue
                if r.status_code >= 400:
                    raise LLMError(_error_message(r))
                return self._read(r.json())
            except requests.Timeout:
                last = "응답 시간 초과"
            except (requests.RequestException, ValueError, KeyError, IndexError, TypeError, AttributeError) as e:
                raise LLMError(f"API 호출 실패: {type(e).__name__} (주소와 네트워크를 확인하세요)")
        raise LLMError(f"API가 응답하지 않습니다: {last}")

    def _anthropic(self, system, user):
        # 최신 Claude 모델은 temperature를 받지 않는다. 생각(thinking)도 max_tokens에 포함되므로 넉넉히 준다.
        body = {"model": self.cfg["model"], "max_tokens": 16000, "system": system,
                "messages": [{"role": "user", "content": user}]}
        if not re.search(r"haiku-4|sonnet-4-5", self.cfg["model"]):  # effort를 지원하지 않는 예전 모델 제외
            body["output_config"] = {"effort": "low"}
        return requests.post("https://api.anthropic.com/v1/messages",
                             headers={"x-api-key": self.cfg["api_key"], "anthropic-version": "2023-06-01",
                                      "content-type": "application/json"},
                             json=body, timeout=config.LLM_TIMEOUT)

    def _openai(self, system, user):
        body = {"model": self.cfg["model"],
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
        base = self.cfg["base_url"]
        if self.provider == "gemini":
            base, body["reasoning_effort"] = config.GEMINI_BASE_URL, "low"
        return requests.post(base.rstrip("/") + "/chat/completions",
                             headers={"Authorization": f"Bearer {self.cfg['api_key']}"},
                             json=body, timeout=config.LLM_TIMEOUT)

    def _read(self, data):
        refused = "AI가 이 내용의 생성을 거절했습니다. 주제나 수위를 바꿔 보세요."
        if self.provider == "anthropic":
            if data.get("stop_reason") == "refusal":
                raise LLMRefused(refused)
            return "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text")
        choice = data["choices"][0]
        if choice.get("finish_reason") == "content_filter" or choice["message"].get("refusal"):
            raise LLMRefused(refused)
        return choice["message"].get("content") or ""


def _error_message(r):
    """HTTP 오류를 사용자가 알아볼 수 있는 문장으로 바꾼다."""
    hint = {401: "API 키가 올바르지 않습니다", 403: "이 키로는 사용할 권한이 없습니다",
            404: "모델 이름이나 주소를 찾을 수 없습니다", 429: "요청 한도나 잔액이 부족합니다"}.get(
                r.status_code, "AI 서비스가 요청을 거부했습니다" if r.status_code < 500 else "AI 서비스에 일시적인 오류가 있습니다")
    detail = ""
    if r.status_code != 401:  # 401 응답에는 키 일부가 섞여 올 수 있어 보여 주지 않는다
        try:
            data = r.json()
            data = data[0] if isinstance(data, list) else data  # Gemini는 오류를 목록으로 감싸 보내기도 한다
            detail = str(data["error"]["message"])[:200]
            if r.status_code == 400 and re.search(r"api key not valid|valid api key", detail, re.I):  # Gemini는 잘못된 키에 400을 준다
                return "API 키가 올바르지 않습니다 (400)"
        except (ValueError, KeyError, TypeError, IndexError):
            pass
    return f"{hint} ({r.status_code})" + (f": {detail}" if detail else "")


class MockLLM:
    """API 키 없이 화면과 흐름을 확인하기 위한 가짜 응답."""
    INTRO = {
        "순한맛": "{t} 이야기라면 뭐든 환영해요. 서로 다정하게 이야기 나눠요.",
        "중간맛": "{t} 얘기하는 곳. 눈팅만 하지 말고 글 좀 써라.",
        "매운맛": "{t}에 인생 건 놈들 집합소. 멘탈 약하면 뒤로가기 눌러라.",
    }
    BOARDS = {
        "순한맛": ["도란도란", "궁금해요", "따끈한 후기"],
        "중간맛": ["자유수다", "이거 뭐임?", "솔직후기"],
        "매운맛": ["개싸움장", "질문하면 욕먹음", "팩폭후기"],
    }
    POSTS = {
        "순한맛": [("처음 해 봤는데 정말 좋네요", "괜히 망설였어요. 다들 처음엔 어떠셨나요?"),
                  ("초보인데 추천 부탁드려요", "아직 잘 몰라서요. 쉬운 것부터 알려 주시면 감사하겠습니다!"),
                  ("오늘의 작은 행복", "별거 아닌데 기분이 좋아져서 글 남겨요."),
                  ("의외의 조합 발견했어요", "생각보다 잘 어울려서 깜짝 놀랐어요. 한번 해 보세요.")],
        "중간맛": [("이거 나만 그럼?", "주변에 물어봐도 다 모른다는데 진짜 나만 그런 거임?"),
                  ("솔직히 이건 과대평가 아니냐", "남들 다 좋다길래 해봤는데 그냥 그럼. 반박 받음"),
                  ("초보인데 추천 좀", "검색해봤는데 다 광고임. 찐으로 하나만 골라줘라"),
                  ("방금 겪은 일 ㅋㅋㅋ", "어이가 없어서 글 씀. 길게 쓰기 귀찮으니까 물어보면 알려줌")],
        "매운맛": [("아직도 이거 빠는 놈들 특", "뇌 빼고 삶. 존나 별로인 거 다 아는데 지들만 모름 ㅋㅋㅋ 반박하면 니가 그 놈임"),
                  ("솔직히 이건 쓰레기 아니냐", "시발 돈 아까워서 잠이 안 온다. 좋다는 새끼들 나와서 해명해라"),
                  ("여기 수준 왜 이러냐", "눈팅하다 개빡쳐서 글 쓴다. 제대로 아는 놈이 한 명도 없네 ㄹㅇ"),
                  ("내가 정답 알려준다 받아적어라", "니들 지금까지 다 잘못하고 있었음. 설명해 줘도 못 알아듣겠지만")],
    }
    COMMENTS = {
        "순한맛": ["저도 완전 공감해요!", "좋은 정보 감사합니다 :)", "저는 조금 다르게 생각하지만 일리 있네요",
                  "처음엔 다 그래요, 힘내세요!", "오 저도 해 봐야겠어요", "글 읽고 기분 좋아졌어요"],
        "중간맛": ["ㅋㅋㅋㅋ 이거 완전 공감", "이걸 진지하게 고민하는 게 웃김", "근데 그건 좀 아닌 듯?",
                  "출처 있음?", "ㄹㅇ 이건 국룰", "ㅇㄱㄹㅇ 반박 불가", "그냥 니 취향인 걸로"],
        "매운맛": ["뭔 개소리를 이렇게 정성스럽게 써놨냐 ㅋㅋㅋ", "응 니 말이 다 틀림", "시발 글 읽은 시간 환불해라",
                  "지가 못하는 걸 왜 남 탓하고 지랄", "ㅋㅋㅋㅋ 긁혔네", "이 새끼 말투만 봐도 안 해본 티 남",
                  "존나 맞말인데 싸가지가 없네", "닥치고 추천이나 눌러라"],
    }

    @classmethod
    def respond(cls, meta):
        kind = meta.get("kind")
        topic = meta.get("topic", "주제")
        mood = meta.get("mood") if meta.get("mood") in config.MOODS else "순한맛"
        rnd = random.Random()
        if kind == "info":
            data = {"name": f"{topic} 갤러리", "intro": cls.INTRO[mood].format(t=topic),
                    "boards": [{"name": n, "kind": k}
                               for n, k in zip(cls.BOARDS[mood], ("free", "question", "review"))]}
        elif kind == "posts":
            boards = meta["boards"]
            data = {"posts": []}
            for i in range(meta["count"]):
                title, body = rnd.choice(cls.POSTS[mood])
                data["posts"].append({"board": boards[i % len(boards)]["name"], "title": f"{topic} {title}", "body": body})
        elif kind == "comments":
            data = {"comments": [
                {"body": rnd.choice(cls.COMMENTS[mood]), "reply_to": i - 1 if i > 0 and rnd.random() < 0.35 else None}
                for i in range(meta["count"])]}
        else:
            data = {}
        time.sleep(0.05)
        return "```json\n" + json.dumps(data, ensure_ascii=False) + "\n```"
