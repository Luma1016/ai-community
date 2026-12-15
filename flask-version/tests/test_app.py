import re
import sqlite3
import time

import pytest

import app as app_module
import config
import content_filter
import db
import generator
import llm
import prompts


@pytest.fixture()
def client():
    app_module.app.config["TESTING"] = True
    return app_module.app.test_client()


def wait_job(client, jid, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        j = client.get(f"/api/jobs/{jid}").get_json()
        if j["status"] in ("done", "partial", "failed", "rejected"):
            return j
        time.sleep(0.2)
    raise AssertionError("job timeout")


def test_extract_json():
    assert llm.extract_json('```json\n{"a": 1}\n```') == {"a": 1}
    assert llm.extract_json('설명 {"a": [1, 2]} 끝') == {"a": [1, 2]}
    with pytest.raises(ValueError):
        llm.extract_json("no json")


def test_content_filter():
    assert content_filter.is_clean("편의점 신상 리뷰")
    assert not content_filter.is_clean("이런 병 신 같은")  # 띄어쓰기로 피해 가도 걸림


def test_invalid_input(client):
    r = client.post("/api/communities", json={"topic": "", "mood": "중간맛"})
    assert r.status_code == 400
    r = client.post("/api/communities", json={"topic": "a" * 31, "mood": "중간맛"})
    assert r.status_code == 400
    r = client.post("/api/communities", json={"topic": "도박 이야기", "mood": "중간맛"})
    assert r.status_code == 400


def test_full_flow(client):
    r = client.post("/api/communities", json={"topic": "편의점 신상 리뷰", "mood": "중간맛"})
    assert r.status_code == 202
    jid, cid = r.get_json()["job_id"], r.get_json()["community_id"]
    j = wait_job(client, jid)
    assert j["status"] == "done", j
    assert j["call_count"] <= 40
    posts = client.get(f"/api/communities/{cid}/posts").get_json()
    assert len(posts) == 21  # 게시글 20 + 공지 1
    with db.session() as c:
        # 글쓴이는 모두 익명: AI 글에는 IP가 붙고, 회원 테이블은 없다
        assert c.execute("SELECT COUNT(*) n FROM post WHERE community_id=? AND anon_ip IS NOT NULL",
                         (cid,)).fetchone()["n"] == 20
        assert not c.execute("SELECT 1 FROM sqlite_master WHERE name='persona'").fetchone()
        assert c.execute("SELECT COUNT(*) n FROM board WHERE community_id=?", (cid,)).fetchone()["n"] == 4
        # 대댓글은 1단계까지만
        bad = c.execute("SELECT COUNT(*) n FROM comment a JOIN comment b ON a.parent_id=b.id "
                        "WHERE b.parent_id IS NOT NULL").fetchone()["n"]
        assert bad == 0
    # 화면들
    assert client.get("/").status_code == 200
    page = client.get(f"/c/{cid}").get_data(as_text=True)
    assert "AI</span>" in page and "인기" in page
    assert re.search(r'ㅇㅇ</span><span class="ip">\(\d+\.\d+\)', page)
    pid = posts[0]["id"]
    assert "AI" in client.get(f"/p/{pid}").get_data(as_text=True)

    # 사용자 글쓰기 → AI 반응 (UC-05)
    boards = [b for b in generator._boards(cid) if b["kind"] != "notice"]
    r = client.post(f"/api/communities/{cid}/posts", json={"title": "삼각김밥 어떤 게 최고임?", "body": "추천 좀",
                                                            "board_id": boards[0]["id"]})
    assert r.status_code == 201
    upid = r.get_json()["post_id"]
    for _ in range(50):
        d = client.get(f"/api/posts/{upid}").get_json()
        if d["post"]["status"] == "published":
            break
        time.sleep(0.2)
    assert 2 <= len(d["comments"]) <= 3

    # 다시 보기는 AI를 호출하지 않음 (UC-08)
    before = llm.calls_today()
    client.get(f"/c/{cid}")
    assert llm.calls_today() == before

    # 삭제
    assert client.post(f"/c/{cid}/delete").status_code == 302
    with db.session() as c:
        assert c.execute("SELECT COUNT(*) n FROM post WHERE community_id=?", (cid,)).fetchone()["n"] == 0


def test_daily_limit(client):
    db.set_setting("daily_call_limit", llm.calls_today() + 2)
    r = client.post("/api/communities", json={"topic": "고양이", "mood": "순한맛"})
    assert r.status_code == 400 and "상한" in r.get_json()["error"]
    db.set_setting("daily_call_limit", 300)


def test_settings_requires_login(client):
    assert client.get("/api/settings").status_code == 401
    client.post("/login", data={"password": "pw"})
    assert client.get("/api/settings").get_json()["provider"] == "mock"


class _Resp:
    def __init__(self, status, payload):
        self.status_code, self._p = status, payload

    def json(self):
        return self._p

    def raise_for_status(self):
        if self.status_code >= 400:
            raise llm.requests.HTTPError(str(self.status_code))


def test_anthropic_and_openai_paths(monkeypatch):
    """실제 네트워크 없이 API 요청·응답 처리 경로를 확인한다."""
    monkeypatch.setattr(config, "LLM_API_KEY", "test-key")
    monkeypatch.setattr(config, "LLM_MODEL", "test-model")
    sent = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        sent["url"], sent["headers"], sent["json"] = url, headers, json
        text = '여기 결과입니다 ```json\n{"posts": [{"title": "테스트"}]}\n```'
        if "anthropic" in url:
            return _Resp(200, {"content": [{"type": "text", "text": text}]})
        return _Resp(200, {"choices": [{"message": {"content": text}}]})

    monkeypatch.setattr(llm.requests, "post", fake_post)
    for provider in ("anthropic", "openai"):
        data = llm.LLMClient(provider).request_json("sys", "user", {"kind": "posts"}, "posts")
        assert data["posts"][0]["title"] == "테스트"
        assert "temperature" not in sent["json"]  # 최신 Claude 모델은 400으로 거부한다
    assert sent["headers"]["Authorization"] == "Bearer test-key"


def test_format_error_retries_once(monkeypatch):
    calls = []
    monkeypatch.setattr(llm.MockLLM, "respond", classmethod(lambda cls, meta: calls.append(1) or "형식 없음"))
    with pytest.raises(llm.LLMError):
        llm.LLMClient("mock").request_json("s", "u", {"kind": "x"}, "posts")
    assert len(calls) == 2


# ---------------------------------------------------------------- 수위
def test_spice_filter():
    mild, hard = "존나 웃기네", "시발 이게 뭐냐"
    assert [content_filter.is_clean(mild, mood=m) for m in config.MOODS] == [False, True, True]
    assert [content_filter.is_clean(hard, mood=m) for m in config.MOODS] == [False, False, True]
    for m in config.MOODS:  # 집단 비하·광고는 매운맛에서도 막는다
        assert not content_filter.is_clean("짱깨", mood=m)
        assert not content_filter.is_clean("텔레그램 문의", mood=m)
    assert not content_filter.is_clean(mild, mood="예전 분위기")  # 모르는 수위는 가장 엄격하게


def test_mock_text_passes_its_own_filter():
    M = llm.MockLLM
    for m in config.MOODS:
        texts = [M.INTRO[m], *M.BOARDS[m], *M.COMMENTS[m], *(t for p in M.POSTS[m] for t in p)]
        assert [t for t in texts if not content_filter.is_clean(t, mood=m)] == []


def test_prompts_have_spice_and_no_persona():
    post = {"title": "제목", "body": "본문"}
    systems = set()
    for m in config.MOODS:
        system, user = prompts.comments("고양이", m, post, [{"body": "첫 댓글"}], 3)
        systems.add(system)
        assert prompts.SAFETY in system and "ㅇㅇ: 첫 댓글" in user
        assert "author" not in user
    assert len(systems) == 3


@pytest.mark.parametrize("mood", ["순한맛", "매운맛"])
def test_generate_each_spice(client, mood):
    r = client.post("/api/communities", json={"topic": "라면", "mood": mood})
    j = wait_job(client, r.get_json()["job_id"])
    assert j["status"] == "done", j


def test_refusal_keeps_partial_result(client, monkeypatch):
    real = llm.MockLLM.respond

    def refuse_comments(meta):
        if meta["kind"] == "comments":
            raise llm.LLMRefused("거절")
        return real(meta)

    monkeypatch.setattr(llm.MockLLM, "respond", refuse_comments)
    r = client.post("/api/communities", json={"topic": "라면", "mood": "매운맛"})
    j = wait_job(client, r.get_json()["job_id"])
    assert j["status"] == "partial" and j["posts"] == 21 and "거절" in j["error"]


# ---------------------------------------------------------------- AI 연결 화면
KEY = "sk-test-1234567890abcd"


@pytest.fixture()
def clean_ai():
    def clear():
        with db.session() as c:
            c.execute("DELETE FROM setting WHERE key LIKE 'llm_%'")
    clear()
    yield
    clear()


def test_new_asks_for_ai_first(client, clean_ai):
    assert client.get("/new").headers["Location"].endswith("/ai")
    client.post("/ai", data={"provider": "mock"})
    page = client.get("/new")
    assert page.status_code == 200 and "매운맛" in page.get_data(as_text=True)


def test_ai_settings_saved_and_key_hidden(client, clean_ai, monkeypatch):
    sent = []

    def ok(url, headers=None, json=None, timeout=None):
        sent.append((url, headers, json))
        return _Resp(200, {"content": [{"type": "text", "text": "확인"}], "stop_reason": "end_turn"})

    monkeypatch.setattr(llm.requests, "post", ok)
    assert client.post("/ai", data={"provider": "anthropic", "api_key": KEY}).status_code == 302
    assert sent[0][1]["x-api-key"] == KEY and sent[0][2]["model"] == "claude-haiku-5-5"
    for path in ("/ai", "/new"):
        assert KEY not in client.get(path).get_data(as_text=True)
    assert "••••abcd" in client.get("/ai").get_data(as_text=True)
    # 빈칸이면 저장된 키를 유지한 채 모델만 바꾼다
    client.post("/ai", data={"provider": "anthropic", "anthropic_model": "claude-opus-5-5", "api_key": ""})
    assert llm.current_config()["api_key"] == KEY and llm.current_config()["model"] == "claude-opus-5-5"
    # 보내는 곳이 바뀌면 저장된 키를 넘기지 않는다
    n = len(sent)
    r = client.post("/ai", data={"provider": "openai", "openai_model": "m", "base_url": "https://other.example/v1"})
    assert r.status_code == 400 and len(sent) == n
    # 예시 모드로 바꾸면 키를 지운다
    client.post("/ai", data={"provider": "mock"})
    assert llm.current_config()["api_key"] == ""


def test_ai_bad_key_is_not_saved(client, clean_ai, monkeypatch):
    monkeypatch.setattr(llm.requests, "post", lambda *a, **k: _Resp(401, {"error": {"message": f"bad {KEY}"}}))
    r = client.post("/ai", data={"provider": "anthropic", "api_key": KEY})
    html = r.get_data(as_text=True)
    assert r.status_code == 400 and "API 키가 올바르지 않습니다" in html and KEY not in html
    assert not llm.is_configured()


def test_gemini(client, clean_ai, monkeypatch):
    sent = []

    def ok(url, headers=None, json=None, timeout=None):
        sent.append((url, headers, json))
        return _Resp(200, {"choices": [{"finish_reason": "stop", "message": {"content": "확인"}}]})

    monkeypatch.setattr(llm.requests, "post", ok)
    assert client.post("/ai", data={"provider": "gemini", "api_key": KEY}).status_code == 302
    url, headers, body = sent[0]
    assert url == "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
    assert headers["Authorization"] == f"Bearer {KEY}" and body["model"] == "gemini-3.8-flash"
    assert "Gemini" in client.get("/new").get_data(as_text=True)
    # Gemini 키를 다른 회사로 보내지 않는다
    assert client.post("/ai", data={"provider": "anthropic"}).status_code == 400 and len(sent) == 1


def test_gemini_bad_key_and_rate_limit(client, clean_ai, monkeypatch):
    bad = _Resp(400, [{"error": {"message": "Please pass a valid API key"}}])
    monkeypatch.setattr(llm.requests, "post", lambda *a, **k: bad)
    r = client.post("/ai", data={"provider": "gemini", "api_key": KEY})
    assert r.status_code == 400 and "API 키가 올바르지 않습니다" in r.get_data(as_text=True)
    # 분당 한도(429)에 걸리면 기다렸다가 이어 간다
    good = _Resp(200, {"choices": [{"message": {"content": '{"posts": []}'}}]})
    replies, slept = [_Resp(429, {}), _Resp(429, {}), good], []
    monkeypatch.setattr(llm.requests, "post", lambda *a, **k: replies.pop(0))
    monkeypatch.setattr(llm.time, "sleep", slept.append)
    cfg = {"provider": "gemini", "api_key": KEY, "model": "m", "base_url": ""}
    assert llm.LLMClient(cfg=cfg).request_json("s", "u", {}, "posts") == {"posts": []}
    assert slept == [15, 30]


# ---------------------------------------------------------------- 예전 DB
def test_old_db_is_migrated(tmp_path, monkeypatch):
    path = str(tmp_path / "old.db")
    c = sqlite3.connect(path)
    c.executescript("""
        CREATE TABLE community(id INTEGER PRIMARY KEY, topic TEXT, mood TEXT);
        CREATE TABLE board(id INTEGER PRIMARY KEY, community_id INTEGER, name TEXT, kind TEXT, sort INTEGER);
        CREATE TABLE persona(id INTEGER PRIMARY KEY, community_id INTEGER, nickname TEXT);
        CREATE TABLE post(id INTEGER PRIMARY KEY, community_id INTEGER, board_id INTEGER,
            persona_id INTEGER REFERENCES persona(id), is_user INTEGER DEFAULT 0, title TEXT, body TEXT, created_at TEXT);
        CREATE TABLE comment(id INTEGER PRIMARY KEY, post_id INTEGER, persona_id INTEGER REFERENCES persona(id), body TEXT);
        INSERT INTO persona VALUES(1, 1, '닉네임');
        INSERT INTO post(id, community_id, board_id, persona_id, title, body) VALUES(1, 1, 1, 1, 'a', 'a'), (2, 1, 1, NULL, '공지', 'b');
        INSERT INTO comment VALUES(1, 1, 1, 'c');
    """)
    c.commit()
    c.close()
    monkeypatch.setattr(config, "DB_PATH", path)
    db.init_db()
    db.init_db()  # 두 번 실행해도 안전
    with db.session() as c:
        assert [bool(r["anon_ip"]) for r in c.execute("SELECT anon_ip FROM post ORDER BY id")] == [True, False]
        assert c.execute("SELECT anon_ip FROM comment").fetchone()["anon_ip"]
