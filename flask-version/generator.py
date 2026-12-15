"""CommunityGenerator / ReactionService (설계서 2.2, 순서 다이어그램 2.3.1~2.3.5).

생성 작업(GenerationJob)의 상태 흐름 (설계서 2.4.1에서 '가상 회원' 단계를 뺀 것):
  waiting → info → posts → comments → done
  상한 부족: rejected / 정보 생성 실패: failed / 중간 오류·상한 도달: partial

글쓴이는 고정된 인격이 없는 익명이다. 글·댓글마다 IP를 새로 뽑아 ㅇㅇ(223.38)처럼 보여 준다.
"""
import datetime
import random
import threading
import traceback

import config
import content_filter
import db
import prompts
from llm import LLMClient, LimitReached, LLMError, LLMRefused, can_call, count_filtered

BOARD_SORT = {"notice": 0, "free": 1, "question": 2, "review": 3}


class JobBudget:
    """커뮤니티 1개당 호출 상한(기본 40회)."""
    def __init__(self, job_id):
        self.job_id = job_id
        self.limit = int(db.get_setting("community_call_limit", config.COMMUNITY_CALL_LIMIT))
        self.used = 0

    def spend(self):
        if self.used >= self.limit:
            raise LimitReached("커뮤니티당 호출 상한에 도달했습니다.")
        self.used += 1
        with db.session() as c:
            c.execute("UPDATE generation_job SET call_count=? WHERE id=?", (self.used, self.job_id))


def _set_job(job_id, status, detail=None, error=None):
    with db.session() as c:
        c.execute("UPDATE generation_job SET status=?, step_detail=COALESCE(?, step_detail), error=COALESCE(?, error) "
                  "WHERE id=?", (status, detail, error, job_id))


def _ask(client, budget, system, user, meta, key):
    budget.spend()
    return client.request_json(system, user, meta, key)


def _ask_clean(client, budget, system, user, meta, key, text_fields):
    """수위에 맞는 금칙어 검사를 통과할 때까지 최대 MAX_REGEN회 다시 생성. 실패 항목은 걸러 낸다."""
    def passed(items):
        return [it for it in items
                if content_filter.is_clean(*(str(it.get(f, "")) for f in text_fields), mood=meta["mood"])]

    items = _ask(client, budget, system, user, meta, key)[key]
    clean = passed(items)
    tries = 1
    while len(clean) < len(items) and tries < config.MAX_REGEN:
        count_filtered(len(items) - len(clean))
        try:
            new = _ask(client, budget, system, user + "\n\n반드시 지킬 규칙을 어긴 항목이 있었다. 규칙을 지켜 다시 작성하라.",
                       meta, key)[key]
        except LLMRefused:
            break
        clean = (clean + passed(new))[:len(items)]
        tries += 1
    if len(clean) < len(items):
        count_filtered(len(items) - len(clean))
    return clean


def start_generation(topic, mood):
    """생성 작업을 만들고 백그라운드 스레드로 실행. (job_id, community_id) 반환."""
    with db.session() as c:
        cid = c.execute("INSERT INTO community(topic, mood) VALUES(?, ?)", (topic, mood)).lastrowid
        jid = c.execute("INSERT INTO generation_job(community_id) VALUES(?)", (cid,)).lastrowid
    t = threading.Thread(target=run_generation, args=(jid, cid), daemon=True)
    t.start()
    return jid, cid


def run_generation(job_id, community_id):
    with db.session() as c:
        com = dict(c.execute("SELECT * FROM community WHERE id=?", (community_id,)).fetchone())
    topic, mood = com["topic"], com["mood"]
    try:
        client = LLMClient()
    except (LLMError, ValueError) as e:
        _set_job(job_id, "failed", error=str(e))
        return
    budget = JobBudget(job_id)
    if not can_call(5):
        _set_job(job_id, "rejected", error="오늘 호출 상한이 부족합니다. 내일 다시 시도하세요.")
        return
    # 1) 커뮤니티 정보 ------------------------------------------------------
    try:
        _set_job(job_id, "info", "커뮤니티 이름과 게시판을 만드는 중")
        s, u = prompts.community_info(topic, mood)
        info = _ask(client, budget, s, u, {"kind": "info", "topic": topic, "mood": mood}, "boards")
        name, intro = info.get("name", f"{topic} 커뮤니티"), info.get("intro", "")
        if not content_filter.is_clean(name, intro, mood=mood):
            name, intro = f"{topic} 커뮤니티", f"{topic} 이야기를 나누는 곳입니다."
        boards = [b for b in info["boards"] if b.get("name")][:3]
        with db.session() as c:
            c.execute("UPDATE community SET name=?, intro=? WHERE id=?", (name, intro, community_id))
            c.execute("INSERT INTO board(community_id, name, kind, sort) VALUES(?, '공지', 'notice', 0)", (community_id,))
            for b in boards:
                kind = b.get("kind", "free")
                c.execute("INSERT INTO board(community_id, name, kind, sort) VALUES(?, ?, ?, ?)",
                          (community_id, b["name"], kind, BOARD_SORT.get(kind, 9)))
    except Exception as e:  # noqa: BLE001
        _set_job(job_id, "failed", error=f"커뮤니티 정보 생성 실패: {e}")
        return
    # 공지글(시스템 작성)
    with db.session() as c:
        nb = c.execute("SELECT id FROM board WHERE community_id=? AND kind='notice'", (community_id,)).fetchone()["id"]
        c.execute("INSERT INTO post(community_id, board_id, title, body) VALUES(?, ?, ?, ?)",
                  (community_id, nb, "[안내] 이곳은 AI가 만든 가상 커뮤니티입니다",
                   "이 커뮤니티의 글과 댓글은 모두 AI가 만든 가상의 내용이며(\"AI\" 표시), 익명 옆의 IP도 무작위로 지어낸 것입니다. "
                   "직접 글을 쓰면 익명들이 댓글로 반응합니다. 개인정보는 입력하지 마세요."))
    try:
        # 2) 게시글 ---------------------------------------------------------
        _set_job(job_id, "posts", "게시글을 쓰는 중")
        board_list = _boards(community_id, exclude_notice=True)
        made, titles, refused = 0, [], None
        now = datetime.datetime.now()
        while made < config.POST_COUNT:
            n = min(config.POSTS_PER_CALL, config.POST_COUNT - made)
            s, u = prompts.posts(topic, mood, board_list, n, titles)
            try:
                items = _ask_clean(client, budget, s, u, {"kind": "posts", "topic": topic, "mood": mood,
                                                           "boards": board_list, "count": n},
                                   "posts", ["title", "body"])
            except LLMRefused as e:  # 한 묶음이 거절돼도 나머지는 계속 만든다
                items, refused = [], e
            with db.session() as c:
                for it in items:
                    b = next((x for x in board_list if x["name"] == it.get("board")), None) or random.choice(board_list)
                    ts = now - datetime.timedelta(minutes=random.randint(5, 60 * 72))
                    views = random.randint(15, 400)
                    title = str(it.get("title", ""))[:80]
                    titles.append(title)
                    c.execute("INSERT INTO post(community_id, board_id, anon_ip, title, body, views, likes, created_at) "
                              "VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
                              (community_id, b["id"], db.random_ip(), title, str(it.get("body", "")),
                               views, random.randint(0, max(1, views // 12)), ts.strftime("%Y-%m-%d %H:%M:%S")))
            made += n
            _set_job(job_id, "posts", f"게시글 {made}/{config.POST_COUNT}개")
        if refused and not titles:
            raise refused
        # 3) 댓글 -----------------------------------------------------------
        _set_job(job_id, "comments", "댓글을 다는 중")
        with db.session() as c:
            post_rows = [dict(r) for r in c.execute(
                "SELECT * FROM post WHERE community_id=? AND anon_ip IS NOT NULL ORDER BY id", (community_id,))]
        for i, post in enumerate(post_rows):
            k = random.choice([0, 1, 2, 3, 3, 4, 5, 6, 8])
            if k:
                try:
                    add_comments(client, budget, topic, mood, post, k)
                except LLMRefused as e:
                    refused = e
            _set_job(job_id, "comments", f"댓글 {i + 1}/{len(post_rows)}개 글 완료")
        if refused:
            raise refused
        _set_job(job_id, "done", "완료")
    except LimitReached as e:
        _set_job(job_id, "partial", error=str(e))
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        _set_job(job_id, "partial", error=str(e))


def add_comments(client, budget, topic, mood, post, count):
    """원글·앞선 댓글을 맥락으로 댓글을 만들어 저장 (UC-04)."""
    with db.session() as c:
        prior = [dict(r) for r in c.execute("SELECT body FROM comment WHERE post_id=? ORDER BY id", (post["id"],))]
    s, u = prompts.comments(topic, mood, post, prior, count)
    items = _ask_clean(client, budget, s, u, {"kind": "comments", "topic": topic, "mood": mood, "count": count},
                       "comments", ["body"])
    ids = []
    # 댓글 시각: 원글 이후 ~ 지금 사이에서 순서대로 증가
    try:
        start = datetime.datetime.strptime(post["created_at"], "%Y-%m-%d %H:%M:%S")
    except (KeyError, TypeError, ValueError):
        start = datetime.datetime.now()
    now = datetime.datetime.now()
    span = max(60, int((now - start).total_seconds()))
    offsets = sorted(random.randint(30, span) for _ in items)
    with db.session() as c:
        for i, it in enumerate(items):
            parent = None
            r = it.get("reply_to")
            if isinstance(r, int) and 0 <= r < len(ids):
                parent = ids[r]
                # 대댓글은 1단계까지만: 부모가 이미 대댓글이면 그 부모에 붙인다
                row = c.execute("SELECT parent_id FROM comment WHERE id=?", (parent,)).fetchone()
                if row and row["parent_id"]:
                    parent = row["parent_id"]
            ts = min(now, start + datetime.timedelta(seconds=offsets[i])).strftime("%Y-%m-%d %H:%M:%S")
            cid = c.execute("INSERT INTO comment(post_id, parent_id, anon_ip, body, created_at) VALUES(?, ?, ?, ?, ?)",
                            (post["id"], parent, db.random_ip(), str(it.get("body", ""))[:500], ts)).lastrowid
            ids.append(cid)
    return len(ids)


def start_reaction(post_id):
    threading.Thread(target=run_reaction, args=(post_id,), daemon=True).start()


def run_reaction(post_id):
    """사용자 글에 익명 2~3명이 반응 (UC-05)."""
    try:
        with db.session() as c:
            post = dict(c.execute("SELECT * FROM post WHERE id=?", (post_id,)).fetchone())
            com = dict(c.execute("SELECT * FROM community WHERE id=?", (post["community_id"],)).fetchone())
        client = LLMClient()
        budget = JobBudget(job_id=0)
        add_comments(client, budget, com["topic"], com["mood"], post, random.choice([2, 3]))
    except Exception:  # noqa: BLE001
        traceback.print_exc()
    finally:
        with db.session() as c:
            c.execute("UPDATE post SET status='published' WHERE id=?", (post_id,))


# ---------- helpers
def _boards(cid, exclude_notice=False):
    with db.session() as c:
        rows = [dict(r) for r in c.execute("SELECT * FROM board WHERE community_id=? ORDER BY sort, id", (cid,))]
    return [b for b in rows if not (exclude_notice and b["kind"] == "notice")]
