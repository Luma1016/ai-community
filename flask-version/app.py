"""AI 기반 가상 커뮤니티 사이트 - Flask 앱 (ApiController + 화면)."""
import functools

from flask import (Flask, abort, flash, jsonify, redirect, render_template, request, session, url_for)

import config
import content_filter
import db
import generator
import llm

app = Flask(__name__)
app.secret_key = config.SECRET_KEY
db.init_db()

PAGE_SIZE = 15


# ---------------------------------------------------------------- helpers
def admin_required(f):
    @functools.wraps(f)
    def wrap(*a, **kw):
        if not session.get("admin"):
            if request.path.startswith("/api/"):
                return jsonify(error="관리자 로그인이 필요합니다."), 401
            return redirect(url_for("login", next=request.path))
        return f(*a, **kw)
    return wrap


def get_community(cid):
    with db.session() as c:
        row = c.execute("SELECT * FROM community WHERE id=?", (cid,)).fetchone()
    if not row:
        abort(404)
    return dict(row)


def list_communities():
    with db.session() as c:
        return [dict(r) for r in c.execute(
            "SELECT cm.*, (SELECT COUNT(*) FROM post p WHERE p.community_id=cm.id) AS post_count, "
            "(SELECT status FROM generation_job j WHERE j.community_id=cm.id ORDER BY j.id DESC LIMIT 1) AS job_status, "
            "(SELECT id FROM generation_job j WHERE j.community_id=cm.id ORDER BY j.id DESC LIMIT 1) AS job_id "
            "FROM community cm ORDER BY cm.id DESC")]


def validate_new(topic, mood):
    topic = (topic or "").strip()
    if not topic:
        return "주제를 입력하세요."
    if len(topic) > 30:
        return "주제는 30자 이내로 입력하세요."
    if mood not in config.MOODS:
        return "수위를 선택하세요."
    if content_filter.find_banned(topic, mood):
        return "주제에 사용할 수 없는 표현이 있습니다."
    with db.session() as c:
        n = c.execute("SELECT COUNT(*) AS n FROM community").fetchone()["n"]
    if n >= config.MAX_COMMUNITIES:
        return f"커뮤니티는 최대 {config.MAX_COMMUNITIES}개까지 저장할 수 있습니다. 기존 커뮤니티를 삭제하세요."
    if not llm.can_call(5):
        return "오늘 AI 호출 상한에 도달했습니다. 내일 다시 시도하세요."
    return None


def job_info(jid):
    with db.session() as c:
        row = c.execute("SELECT j.*, (SELECT COUNT(*) FROM post p WHERE p.community_id=j.community_id) AS posts "
                        "FROM generation_job j WHERE j.id=?", (jid,)).fetchone()
    if not row:
        abort(404)
    return dict(row)


def post_detail(pid, add_view=False):
    with db.session() as c:
        if add_view:
            c.execute("UPDATE post SET views=views+1 WHERE id=?", (pid,))
        row = c.execute("SELECT p.*, b.name AS board_name FROM post p JOIN board b ON b.id=p.board_id "
                        "WHERE p.id=?", (pid,)).fetchone()
        if not row:
            abort(404)
        comments = [dict(r) for r in c.execute(
            "SELECT cm.* FROM comment cm WHERE cm.post_id=? ORDER BY COALESCE(cm.parent_id, cm.id), cm.id", (pid,))]
    return dict(row), comments


# ---------------------------------------------------------------- pages
@app.route("/")
def index():
    return render_template("index.html", communities=list_communities(), first=not session.get("seen_notice"))


@app.post("/notice-ok")
def notice_ok():
    session["seen_notice"] = True
    return redirect(url_for("index"))


@app.route("/ai", methods=["GET", "POST"])
def ai_page():
    """AI 연결 설정. 커뮤니티를 만들기 전에 사용할 AI와 API 키를 직접 고른다."""
    cur = llm.current_config()
    if request.method == "GET":
        return render_template("ai.html", cfg=cur, key_hint=key_hint(cur))
    cfg, err = read_ai_form(request.form, cur)
    if not err and cfg["provider"] != "mock":
        try:
            llm.check_connection(cfg)
        except llm.LLMError as e:
            err = f"연결에 실패해 저장하지 않았습니다. {e}"
    if err:
        flash(err)
        return render_template("ai.html", cfg=cfg, key_hint=key_hint(cur)), 400
    llm.save_config(cfg)
    flash("예시 모드로 설정했습니다." if cfg["provider"] == "mock" else "AI에 연결했습니다.")
    return redirect(url_for("new_community"))


def key_hint(cfg):
    """저장된 키는 끝 4자리만 보여 준다."""
    key = cfg["api_key"] if cfg["provider"] != "mock" else ""
    return f"••••{key[-4:]}" if len(key) >= 12 else ("설정됨" if key else "")


def read_ai_form(form, cur):
    """폼 값을 (설정, 오류 문장)으로 바꾼다."""
    provider = form.get("provider", "")
    if provider not in config.PROVIDERS:
        return {**cur, "api_key": ""}, "사용할 AI를 선택하세요."
    if provider == "mock":  # 예시 모드로 바꾸면 저장된 키도 지운다
        return {"provider": "mock", "api_key": "", "model": "", "base_url": ""}, None
    cfg = {"provider": provider, "api_key": form.get("api_key", "").strip(), "base_url": "",
           "model": form.get(f"{provider}_model", "").strip()}
    if provider == "openai":
        cfg["base_url"] = form.get("base_url", "").strip().rstrip("/") or config.DEFAULT_OPENAI_BASE_URL
        if not cfg["base_url"].startswith(("https://", "http://")):
            return cfg, "API 주소는 https:// 로 시작해야 합니다."
        if not cfg["model"]:
            return cfg, "모델 이름을 입력하세요."
    elif not cfg["model"]:
        cfg["model"] = llm.default_model(provider)
    if not cfg["api_key"]:
        # 빈칸이면 저장된 키를 그대로 쓴다. 보내는 곳이 바뀌면 다른 서버로 키가 새지 않게 다시 입력받는다.
        same = cur["provider"] == provider and (provider != "openai" or cur["base_url"].rstrip("/") == cfg["base_url"])
        if not (same and cur["api_key"]):
            return cfg, "API 키를 입력하세요."
        cfg["api_key"] = cur["api_key"]
    if not (cfg["api_key"].isascii() and cfg["api_key"].isprintable()) or " " in cfg["api_key"]:
        return cfg, "API 키에 사용할 수 없는 문자가 있습니다. 다시 복사해 넣으세요."
    return cfg, None


@app.route("/new", methods=["GET", "POST"])
def new_community():
    if request.method == "GET" and not llm.is_configured():
        return redirect(url_for("ai_page"))
    ai = llm.current_config()
    if request.method == "POST":
        topic, mood = request.form.get("topic", "").strip(), request.form.get("mood", "")
        err = validate_new(topic, mood)
        if err:
            flash(err)
            return render_template("new.html", moods=config.MOOD_INFO, topic=topic, mood=mood, ai=ai), 400
        jid, _ = generator.start_generation(topic, mood)
        return redirect(url_for("job_page", jid=jid))
    return render_template("new.html", moods=config.MOOD_INFO, topic="", mood=config.DEFAULT_MOOD, ai=ai)


@app.route("/jobs/<int:jid>")
def job_page(jid):
    job = job_info(jid)
    return render_template("job.html", job=job, community=get_community(job["community_id"]))


@app.route("/c/<int:cid>")
def board_page(cid):
    com = get_community(cid)
    boards = generator._boards(cid)
    bid = request.args.get("board", type=int)
    page = max(1, request.args.get("page", 1, type=int))
    with db.session() as c:
        where, args = "p.community_id=?", [cid]
        if bid:
            where, args = where + " AND p.board_id=?", args + [bid]
        total = c.execute(f"SELECT COUNT(*) AS n FROM post p WHERE {where}", args).fetchone()["n"]
        posts = [dict(r) for r in c.execute(
            f"SELECT p.*, b.name AS board_name, b.kind AS board_kind, "
            f"(SELECT COUNT(*) FROM comment cm WHERE cm.post_id=p.id) AS comment_count "
            f"FROM post p JOIN board b ON b.id=p.board_id "
            f"WHERE {where} ORDER BY (b.kind='notice') DESC, p.created_at DESC LIMIT ? OFFSET ?",
            args + [PAGE_SIZE, (page - 1) * PAGE_SIZE])]
        hot = {r["id"] for r in c.execute(
            "SELECT p.id FROM post p JOIN board b ON b.id=p.board_id WHERE p.community_id=? AND b.kind!='notice' "
            "AND p.is_user=0 ORDER BY p.likes DESC LIMIT 3", (cid,))}
    pages = max(1, (total + PAGE_SIZE - 1) // PAGE_SIZE)
    return render_template("board.html", community=com, boards=boards, bid=bid, posts=posts, hot=hot,
                           page=page, pages=pages)


@app.route("/p/<int:pid>")
def post_page(pid):
    post, comments = post_detail(pid, add_view=True)
    return render_template("post.html", post=post, comments=comments, community=get_community(post["community_id"]))


@app.route("/c/<int:cid>/write", methods=["GET", "POST"])
def write_page(cid):
    com = get_community(cid)
    boards = [b for b in generator._boards(cid) if b["kind"] != "notice"]
    if request.method == "POST":
        title, body = request.form.get("title", "").strip(), request.form.get("body", "").strip()
        bid = request.form.get("board", type=int)
        err = None
        if not title or not body:
            err = "제목과 내용을 입력하세요."
        elif len(title) > 80 or len(body) > 2000:
            err = "제목은 80자, 내용은 2000자 이내로 입력하세요."
        elif not content_filter.is_clean(title, body, mood=com["mood"]):
            err = "사용할 수 없는 표현이 있어 등록할 수 없습니다."
        elif bid not in [b["id"] for b in boards]:
            err = "게시판을 선택하세요."
        if err:
            flash(err)
            return render_template("write.html", community=com, boards=boards, title=title, body=body), 400
        pid = create_user_post(cid, bid, title, body)
        return redirect(url_for("post_page", pid=pid))
    return render_template("write.html", community=com, boards=boards, title="", body="")


def create_user_post(cid, bid, title, body):
    with db.session() as c:
        pid = c.execute("INSERT INTO post(community_id, board_id, is_user, title, body, status) "
                        "VALUES(?, ?, 1, ?, ?, 'pending_reaction')", (cid, bid, title, body)).lastrowid
    if llm.can_call(1):
        generator.start_reaction(pid)
    else:
        with db.session() as c:
            c.execute("UPDATE post SET status='published' WHERE id=?", (pid,))
    return pid


@app.post("/c/<int:cid>/delete")
def delete_community(cid):
    get_community(cid)
    with db.session() as c:
        c.execute("DELETE FROM community WHERE id=?", (cid,))
    flash("커뮤니티를 삭제했습니다.")
    return redirect(url_for("index"))


@app.route("/login", methods=["GET", "POST"])
def login():
    if request.method == "POST":
        if request.form.get("password") == config.ADMIN_PASSWORD:
            session["admin"] = True
            return redirect(request.args.get("next") or url_for("settings_page"))
        flash("비밀번호가 맞지 않습니다.")
    return render_template("login.html")


@app.post("/logout")
def logout():
    session.pop("admin", None)
    return redirect(url_for("index"))


@app.route("/settings", methods=["GET", "POST"])
@admin_required
def settings_page():
    if request.method == "POST":
        d = request.form.get("daily_call_limit", type=int)
        p = request.form.get("community_call_limit", type=int)
        if d and d > 0:
            db.set_setting("daily_call_limit", d)
        if p and p > 0:
            db.set_setting("community_call_limit", p)
        db.set_setting("banned_words_extra", request.form.get("banned_words_extra", "").strip())
        flash("설정을 저장했습니다.")
        return redirect(url_for("settings_page"))
    return render_template("settings.html", s=settings_dict())


def settings_dict():
    with db.session() as c:
        row = c.execute("SELECT * FROM api_log WHERE day=date('now','localtime')").fetchone()
    ai = llm.current_config()
    return {
        "provider": ai["provider"], "model": ai["model"] or "-",
        "key_set": bool(ai["api_key"]) or ai["provider"] == "mock",
        "daily_call_limit": llm.daily_limit(),
        "community_call_limit": int(db.get_setting("community_call_limit", config.COMMUNITY_CALL_LIMIT)),
        "banned_words_extra": db.get_setting("banned_words_extra", "") or "",
        "calls_today": llm.calls_today(), "filtered_today": row["filtered"] if row else 0,
    }


# ---------------------------------------------------------------- REST API (요구 분석서 2.1.3)
@app.get("/api/communities")
def api_communities():
    return jsonify(list_communities())


@app.post("/api/communities")
def api_create_community():
    data = request.get_json(silent=True) or {}
    err = validate_new(data.get("topic"), data.get("mood"))
    if err:
        return jsonify(error=err), 400
    jid, cid = generator.start_generation(data["topic"].strip(), data["mood"])
    return jsonify(job_id=jid, community_id=cid), 202


@app.get("/api/jobs/<int:jid>")
def api_job(jid):
    return jsonify(job_info(jid))


@app.get("/api/communities/<int:cid>/posts")
def api_posts(cid):
    get_community(cid)
    with db.session() as c:
        rows = [dict(r) for r in c.execute(
            "SELECT p.id, p.title, p.views, p.likes, p.is_user, p.created_at, p.anon_ip, b.name AS board "
            "FROM post p JOIN board b ON b.id=p.board_id "
            "WHERE p.community_id=? ORDER BY p.created_at DESC", (cid,))]
    return jsonify(rows)


@app.post("/api/communities/<int:cid>/posts")
def api_write(cid):
    com = get_community(cid)
    data = request.get_json(silent=True) or {}
    title, body, bid = (data.get("title") or "").strip(), (data.get("body") or "").strip(), data.get("board_id")
    boards = [b["id"] for b in generator._boards(cid) if b["kind"] != "notice"]
    if not title or not body or bid not in boards:
        return jsonify(error="title, body, board_id가 필요합니다."), 400
    if not content_filter.is_clean(title, body, mood=com["mood"]):
        return jsonify(error="사용할 수 없는 표현이 있습니다."), 400
    return jsonify(post_id=create_user_post(cid, bid, title, body)), 201


@app.get("/api/posts/<int:pid>")
def api_post(pid):
    post, comments = post_detail(pid)
    return jsonify(post=post, comments=comments)


@app.route("/api/settings", methods=["GET", "PUT"])
@admin_required
def api_settings():
    if request.method == "PUT":
        data = request.get_json(silent=True) or {}
        for k in ("daily_call_limit", "community_call_limit"):
            if isinstance(data.get(k), int) and data[k] > 0:
                db.set_setting(k, data[k])
        if "banned_words_extra" in data:
            db.set_setting("banned_words_extra", str(data["banned_words_extra"]))
    return jsonify(settings_dict())


@app.template_filter("short_time")
def short_time(ts):
    return (ts or "")[5:16]


if __name__ == "__main__":
    app.run(debug=True, threaded=True)
