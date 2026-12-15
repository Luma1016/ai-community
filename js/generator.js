/* CommunityGenerator / ReactionService.
 *
 * 생성 작업(job) 하나는 세 단계를 차례로 돈다. 이미 끝난 단계는 건너뛰므로 같은 함수로
 * 처음 만들기, 이어 만들기, 추가로 만들기를 모두 처리한다.
 *   1) 정보: 커뮤니티 이름·소개·게시판 (게시판이 없을 때만)
 *   2) 게시글: AI 글 수가 job.target_posts가 될 때까지
 *   3) 댓글: comments_done이 false인 글마다 planned_comments개
 *
 * 상태 흐름: waiting → info → posts → comments → done
 *   상한 부족: rejected / 정보 생성 실패: failed / 중간 오류·상한 도달·탭 닫힘: partial
 *   rejected·failed·partial은 '이어 만들기'로 남은 부분을 마저 만든다.
 *
 * 서버가 없으므로 생성은 이 탭에서 돈다. 탭을 닫으면 멈추고, 그때까지 만든 부분만 남는다.
 * 실행 중에는 주기적으로 hb(heartbeat) 시각을 남겨, 다른 탭이나 다음 방문 때 멈춘 작업을 알아본다.
 *
 * 글쓴이는 고정된 인격이 없는 익명이다. 글·댓글마다 IP를 새로 뽑아 ㅇㅇ(223.38)처럼 보여 준다. */
"use strict";

class Cancelled extends Error {}

const Generator = (() => {
  const BOARD_SORT = { notice: 0, free: 1, question: 2, review: 3 };
  const ENDED = ["done", "partial", "failed", "rejected"];
  const RESUMABLE = ["partial", "failed", "rejected"];
  const running = { jobs: new Set(), posts: new Set() }; // 이 탭에서 돌고 있는 작업

  // ---------- 하트비트
  setInterval(beat, 10000);
  function beat() {
    if (!running.jobs.size && !running.posts.size) return;
    const now = Date.now();
    try {
      Store.tx((d) => {
        d.job.forEach((j) => { if (running.jobs.has(j.id)) j.hb = now; });
        d.post.forEach((p) => { if (running.posts.has(p.id)) p.hb = now; });
      });
    } catch (e) { /* 저장 공간 부족은 생성 쪽에서 알린다 */ }
  }
  const isBusy = () => running.jobs.size + running.posts.size > 0;

  /** 생성하던 탭이 닫혀 멈춘 작업을 정리한다. 화면을 그릴 때마다 부른다. */
  function reapStale() {
    const d = Store.read();
    const limit = Date.now() - CONFIG.STALE_MS;
    const staleJobs = d.job.filter((j) => !ENDED.includes(j.status) && !running.jobs.has(j.id) && (j.hb || 0) < limit);
    const stalePosts = d.post.filter((p) => p.status === "pending_reaction" && !running.posts.has(p.id) &&
      (p.hb || 0) < limit);
    if (!staleJobs.length && !stalePosts.length) return;
    Store.tx((d2) => {
      for (const s of staleJobs) {
        const j = Store.find(d2, "job", s.id);
        if (!j) continue;
        const hasBoards = d2.board.some((b) => b.community_id === j.community_id);
        j.status = hasBoards ? "partial" : "failed";
        j.error = "생성하던 탭이 닫혀 중간에 멈췄습니다.";
      }
      for (const s of stalePosts) {
        const p = Store.find(d2, "post", s.id);
        if (p) p.status = "published";
      }
    });
  }

  // ---------- 상태 조회
  const isAiPost = (p) => !!p.anon_ip;
  const aiPosts = (d, cid) => d.post.filter((p) => p.community_id === cid && isAiPost(p)).sort((a, b) => a.id - b.id);
  /** 댓글을 아직 달지 않은 글 (예전에 만든 글은 필드가 없으므로 끝난 것으로 본다) */
  const pendingComments = (d, cid) => aiPosts(d, cid).filter((p) => p.comments_done === false);

  function latestJob(d, cid) {
    return d.job.filter((j) => j.community_id === cid).sort((a, b) => b.id - a.id)[0] || null;
  }

  /** 이 커뮤니티에서 지금 돌고 있는 작업 */
  function activeJob(d, cid) {
    const j = latestJob(d, cid);
    return j && !ENDED.includes(j.status) ? j : null;
  }

  /** 이어 만들 수 있는지: 마지막 작업이 중간에 멈췄을 때 */
  function canResume(d, cid) {
    const j = latestJob(d, cid);
    return !!j && RESUMABLE.includes(j.status);
  }

  // ---------- 분량과 예상 시간
  /** 글 하나에 달 댓글 수. 0~최대치 사이에서 고른다. */
  const pickCommentCount = (max) => Math.round(Util.choice(CONFIG.COMMENT_SPREAD) * max);
  const nonZeroShare = (max) =>
    CONFIG.COMMENT_SPREAD.filter((f) => Math.round(f * max) > 0).length / CONFIG.COMMENT_SPREAD.length;
  const avgComments = (max) =>
    CONFIG.COMMENT_SPREAD.reduce((s, f) => s + Math.round(f * max), 0) / CONFIG.COMMENT_SPREAD.length;

  /**
   * 남은 일의 양: { calls, items }.
   * needInfo: 정보 단계가 필요한지, newPosts: 더 만들 글 수, commentMax: 새 글의 댓글 최대치,
   * pending: 댓글을 기다리는 기존 글의 planned_comments 목록
   */
  function workload({ needInfo = false, newPosts = 0, commentMax = 0, pending = [] }) {
    const pendingWith = pending.filter((k) => k > 0);
    const calls = (needInfo ? 1 : 0) + Math.ceil(newPosts / CONFIG.POSTS_PER_CALL) +
      Math.round(newPosts * nonZeroShare(commentMax)) + pendingWith.length;
    const items = newPosts + newPosts * avgComments(commentMax) + pendingWith.reduce((s, k) => s + k, 0);
    return { calls, items };
  }

  /** 예상 소요 시간(초) = 호출 수 × 호출 1회 시간 + 만들 글·댓글 수 × 하나당 시간. */
  function seconds(provider, { calls, items }) {
    return calls * (CONFIG.SEC_PER_CALL[provider] ?? 5) + items * (CONFIG.SEC_PER_ITEM[provider] ?? 0.4);
  }

  /** 새 커뮤니티의 예상 소요 시간(초). */
  function estimateSeconds(provider, postCount, commentMax) {
    return seconds(provider, workload({ needInfo: true, newPosts: postCount, commentMax }));
  }

  /** 기존 커뮤니티에 더 만들 때의 예상 소요 시간(초). moreComments면 기존 글에도 댓글을 단다고 보고 센다. */
  function estimateMoreSeconds(provider, cid, addPosts, commentMax, moreComments) {
    const d = Store.read();
    const existing = aiPosts(d, cid);
    const pending = moreComments ? existing.map(() => Math.round(avgComments(commentMax)))
      : pendingComments(d, cid).map((p) => p.planned_comments || 0);
    return seconds(provider, workload({ newPosts: addPosts, commentMax, pending }));
  }

  /** 진행 중인 작업의 예상 남은 시간(초). 호출이 2회 이상 끝나면 실제 속도로 다시 계산한다. */
  function remainingSeconds(job) {
    const elapsed = job.started_ms ? (Date.now() - job.started_ms) / 1000 : 0;
    if (job.call_count < 2 && job.estimate_s) return Math.max(0, job.estimate_s - elapsed);
    const remainingCalls = Math.max(0, (job.expected_calls || 0) - job.call_count);
    const perCall = job.call_count ? elapsed / job.call_count : CONFIG.SEC_PER_CALL[job.provider] ?? 5;
    return remainingCalls * perCall;
  }

  // ---------- 상한
  class JobBudget { // 작업 1개당 호출 상한
    constructor(jobId) {
      this.jobId = jobId;
      this.limit = parseInt(Store.getSetting("community_call_limit", CONFIG.COMMUNITY_CALL_LIMIT), 10);
      this.used = 0;
    }
    spend() {
      if (this.used >= this.limit) throw new LimitReached("작업 1회당 호출 상한에 도달했습니다. '이어 만들기'로 계속할 수 있습니다.");
      this.used += 1;
      if (this.jobId) {
        Store.tx((d) => { const j = Store.find(d, "job", this.jobId); if (j) j.call_count = this.used; });
      }
    }
  }

  function setJob(jobId, status, detail, error) {
    Store.tx((d) => {
      const j = Store.find(d, "job", jobId);
      if (!j) return;
      j.status = status;
      if (detail != null) j.step_detail = detail;
      if (error != null) j.error = error;
      j.hb = Date.now();
    });
  }

  /** 커뮤니티가 지워졌으면 생성을 멈춘다. */
  function alive(d, cid) {
    if (!Store.find(d, "community", cid)) throw new Cancelled();
  }

  async function ask(client, budget, system, user, meta, key) {
    budget.spend();
    return client.requestJson(system, user, meta, key);
  }

  /** 수위에 맞는 금칙어 검사를 통과할 때까지 최대 MAX_REGEN회 다시 생성. 실패 항목은 걸러 낸다. */
  async function askClean(client, budget, system, user, meta, key, fields) {
    const passed = (items) => items.filter((it) => it && typeof it === "object" &&
      ContentFilter.isClean(fields.map((f) => String(it[f] ?? "")), meta.mood));
    const asList = (v) => (Array.isArray(v) ? v : []);

    const items = asList((await ask(client, budget, system, user, meta, key))[key]);
    let clean = passed(items);
    let tries = 1;
    while (clean.length < items.length && tries < CONFIG.MAX_REGEN) {
      LLM.countFiltered(items.length - clean.length);
      let fresh;
      try {
        fresh = asList((await ask(client, budget, system,
          user + "\n\n반드시 지킬 규칙을 어긴 항목이 있었다. 규칙을 지켜 다시 작성하라.", meta, key))[key]);
      } catch (e) {
        if (e instanceof LLMRefused) break;
        throw e;
      }
      clean = clean.concat(passed(fresh)).slice(0, items.length);
      tries += 1;
    }
    if (clean.length < items.length) LLM.countFiltered(items.length - clean.length);
    return clean;
  }

  // ---------- 작업 시작
  /** 작업을 만들고 이 탭에서 실행한다. job id를 돌려준다. */
  function startJob(cid, kind, targetPosts, commentMax) {
    const provider = LLM.currentConfig().provider;
    const jid = Store.tx((d) => {
      alive(d, cid);
      if (activeJob(d, cid)) throw new Error("이 커뮤니티는 이미 만드는 중입니다.");
      const needInfo = !d.board.some((b) => b.community_id === cid);
      const newPosts = Math.max(0, targetPosts - aiPosts(d, cid).length);
      const work = workload({ needInfo, newPosts, commentMax,
        pending: pendingComments(d, cid).map((p) => p.planned_comments || 0) });
      return Store.insert(d, "job", { community_id: cid, kind, status: "waiting", step_detail: null, call_count: 0,
        error: null, created_at: Util.fmt(), hb: Date.now(), started_ms: Date.now(), provider,
        target_posts: targetPosts, comment_max: commentMax,
        expected_calls: work.calls, estimate_s: seconds(provider, work) });
    });
    running.jobs.add(jid);
    runJob(jid).finally(() => running.jobs.delete(jid));
    return jid;
  }

  /** 새 커뮤니티를 만든다. job id를 돌려준다. */
  function startGeneration(topic, mood, postCount, commentMax) {
    const cid = Store.tx((d) => Store.insert(d, "community", { topic, mood, name: null, intro: null,
      created_at: Util.fmt(), post_count: postCount, comment_max: commentMax }));
    return startJob(cid, "create", postCount, commentMax);
  }

  /** 중간에 멈춘 마지막 작업을 이어서 만든다. */
  function resume(cid) {
    const d = Store.read();
    const com = Store.find(d, "community", cid);
    const last = latestJob(d, cid);
    if (!com || !last || !RESUMABLE.includes(last.status)) throw new Error("이어 만들 작업이 없습니다.");
    const target = last.target_posts ?? com.post_count ?? CONFIG.POST_AMOUNTS[CONFIG.DEFAULT_POST_AMOUNT];
    const max = last.comment_max ?? com.comment_max ?? CONFIG.COMMENT_AMOUNTS[CONFIG.DEFAULT_COMMENT_AMOUNT];
    return startJob(cid, last.kind || "create", target, max);
  }

  /** 같은 주제로 글(addPosts개)과 댓글을 더 만든다. moreComments면 기존 글에도 댓글을 더 단다. */
  function addMore(cid, addPosts, commentMax, moreComments) {
    let target;
    Store.tx((d) => {
      alive(d, cid);
      if (activeJob(d, cid)) throw new Error("이 커뮤니티는 이미 만드는 중입니다.");
      const existing = aiPosts(d, cid);
      target = existing.length + addPosts;
      if (moreComments) {
        for (const p of existing) {
          if (p.comments_done === false) continue; // 아직 못 단 댓글은 원래 계획대로
          p.planned_comments = pickCommentCount(commentMax);
          p.comments_done = false;
        }
      }
    });
    return startJob(cid, "add", target, commentMax);
  }

  // ---------- 작업 실행
  async function runJob(jobId) {
    const d0 = Store.read();
    const job = Store.find(d0, "job", jobId);
    const com = Store.find(d0, "community", job.community_id);
    const cid = com.id, topic = com.topic, mood = com.mood;
    const target = job.target_posts, commentMax = job.comment_max;
    let client;
    try {
      client = new LLMClient();
    } catch (e) {
      return setJob(jobId, "failed", null, e.message);
    }
    const budget = new JobBudget(jobId);
    if (!LLM.canCall(5)) return setJob(jobId, "rejected", null, "오늘 호출 상한이 부족합니다. 내일 '이어 만들기'로 계속하세요.");

    // 1) 커뮤니티 정보 -------------------------------------------------------
    if (!boardsOf(cid).length) {
      try {
        setJob(jobId, "info", "커뮤니티 이름과 게시판을 만드는 중");
        const [s, u] = Prompts.communityInfo(topic, mood);
        const info = await ask(client, budget, s, u, { kind: "info", topic, mood }, "boards");
        let name = String(info.name || `${topic} 커뮤니티`).slice(0, 40);
        let intro = String(info.intro || "").slice(0, 300);
        if (!ContentFilter.isClean([name, intro], mood)) {
          name = `${topic} 커뮤니티`;
          intro = `${topic} 이야기를 나누는 곳입니다.`;
        }
        const boards = (Array.isArray(info.boards) ? info.boards : []).filter((b) => b && b.name).slice(0, 3);
        if (!boards.length) throw new LLMError("게시판 목록이 비어 있습니다");
        Store.tx((d) => {
          alive(d, cid);
          const c = Store.find(d, "community", cid);
          c.name = name;
          c.intro = intro;
          Store.insert(d, "board", { community_id: cid, name: "공지", kind: "notice", sort: 0 });
          for (const b of boards) {
            const kind = ["free", "question", "review"].includes(b.kind) ? b.kind : "free";
            Store.insert(d, "board", { community_id: cid, name: String(b.name).slice(0, 20), kind, sort: BOARD_SORT[kind] ?? 9 });
          }
          // 공지글(시스템 작성)
          const nb = d.board.find((b) => b.community_id === cid && b.kind === "notice");
          Store.insert(d, "post", newPost(cid, nb.id, {
            title: "[안내] 이곳은 AI가 만든 가상 커뮤니티입니다",
            body: "이 커뮤니티의 글과 댓글은 모두 AI가 만든 가상의 내용이며, 익명 옆의 IP도 무작위로 지어낸 것입니다. " +
              "직접 글을 쓰면 익명들이 댓글로 반응합니다. 개인정보는 입력하지 마세요.",
          }));
        });
      } catch (e) {
        if (e instanceof Cancelled) return;
        return setJob(jobId, "failed", null, `커뮤니티 정보 생성 실패: ${e.message}`);
      }
    }

    try {
      // 2) 게시글 ----------------------------------------------------------
      let refused = null;
      const startCount = aiPosts(Store.read(), cid).length;
      if (startCount < target) {
        setJob(jobId, "posts", `게시글 ${startCount}/${target}개`);
        const boardList = boardsOf(cid, true);
        // 이미 있는 글과 소재가 겹치지 않게 최근 제목을 알려 준다
        const titles = aiPosts(Store.read(), cid).map((p) => p.title).slice(-40);
        let asked = 0, made = startCount;
        const now = Date.now();
        while (asked < target - startCount) { // 걸러진 글은 '이어 만들기'에서 다시 채운다
          const n = Math.min(CONFIG.POSTS_PER_CALL, target - startCount - asked);
          const [s, u] = Prompts.posts(topic, mood, boardList, n, titles.slice(-40));
          let items = [];
          try {
            items = await askClean(client, budget, s, u, { kind: "posts", topic, mood, boards: boardList, count: n },
              "posts", ["title", "body"]);
          } catch (e) { // 한 묶음이 거절돼도 나머지는 계속 만든다
            if (!(e instanceof LLMRefused)) throw e;
            refused = e;
          }
          Store.tx((d) => {
            alive(d, cid);
            for (const it of items) {
              const b = boardList.find((x) => x.name === it.board) || Util.choice(boardList);
              const ts = new Date(now - Util.randInt(5, 60 * 72) * 60000);
              const views = Util.randInt(15, 400);
              const title = String(it.title ?? "").slice(0, 80);
              titles.push(title);
              Store.insert(d, "post", newPost(cid, b.id, {
                anon_ip: Util.randomIp(), title, body: String(it.body ?? "").slice(0, 2000),
                views, likes: Util.randInt(0, Math.max(1, Math.floor(views / 12))), created_at: Util.fmt(ts),
                planned_comments: pickCommentCount(commentMax), comments_done: false,
              }));
            }
          });
          asked += n;
          made += items.length;
          setJob(jobId, "posts", `게시글 ${made}/${target}개`);
        }
        if (refused && made === startCount) throw refused;
      }

      // 3) 댓글 ------------------------------------------------------------
      const pending = pendingComments(Store.read(), cid);
      if (pending.length) {
        setJob(jobId, "comments", "댓글을 다는 중");
        // 남은 호출 수를 실제로 댓글이 달릴 글 수로 고쳐 예상 시간을 맞춘다
        Store.tx((d) => {
          const j = Store.find(d, "job", jobId);
          if (j) j.expected_calls = j.call_count + pending.filter((p) => p.planned_comments > 0).length;
        });
        for (let i = 0; i < pending.length; i++) {
          const post = pending[i];
          try {
            if (post.planned_comments > 0) await addComments(client, budget, topic, mood, post, post.planned_comments);
            Store.tx((d) => { const p = Store.find(d, "post", post.id); if (p) p.comments_done = true; });
          } catch (e) {
            if (!(e instanceof LLMRefused)) throw e;
            refused = e; // 거절된 글은 '이어 만들기'에서 다시 시도한다
          }
          setJob(jobId, "comments", `댓글 ${i + 1}/${pending.length}개 글 완료`);
        }
      }
      if (refused) throw refused;
      setJob(jobId, "done", "완료");
    } catch (e) {
      if (e instanceof Cancelled) return;
      console.error(e);
      try { setJob(jobId, "partial", null, e.message); } catch (e2) { /* 저장 공간 부족 */ }
    }
  }

  function newPost(cid, bid, fields) {
    return Object.assign({ community_id: cid, board_id: bid, anon_ip: null, is_user: 0, title: "", body: "",
      views: 0, likes: 0, status: "published", created_at: Util.fmt() }, fields);
  }

  /** 원글·앞선 댓글을 맥락으로 댓글을 만들어 저장. */
  async function addComments(client, budget, topic, mood, post, count) {
    const prior = Store.read().comment.filter((c) => c.post_id === post.id).sort((a, b) => a.id - b.id);
    const [s, u] = Prompts.comments(topic, mood, post, prior.slice(-20), count);
    const items = await askClean(client, budget, s, u, { kind: "comments", topic, mood, count }, "comments", ["body"]);
    // 댓글 시각: 마지막 댓글(없으면 원글) 이후 ~ 지금 사이에서 순서대로 증가
    const lastTs = prior.length ? prior[prior.length - 1].created_at : post.created_at;
    const start = Util.parse(lastTs) || new Date();
    const now = new Date();
    const span = Math.max(60, Math.floor((now - start) / 1000));
    const offsets = items.map(() => Util.randInt(30, span)).sort((a, b) => a - b);
    return Store.tx((d) => {
      if (!Store.find(d, "post", post.id)) throw new Cancelled();
      const ids = [];
      items.forEach((it, i) => {
        let parent = null;
        const r = it.reply_to;
        if (Number.isInteger(r) && r >= 0 && r < ids.length) {
          parent = ids[r];
          // 대댓글은 1단계까지만: 부모가 이미 대댓글이면 그 부모에 붙인다
          const row = Store.find(d, "comment", parent);
          if (row && row.parent_id) parent = row.parent_id;
        }
        const ts = new Date(Math.min(+now, +start + offsets[i] * 1000));
        ids.push(Store.insert(d, "comment", { post_id: post.id, parent_id: parent, anon_ip: Util.randomIp(),
          body: String(it.body ?? "").slice(0, 500), created_at: Util.fmt(ts) }));
      });
      return ids.length;
    });
  }

  // ---------- 사용자 글
  /** 사용자 글을 저장하고 익명 2~3명이 반응하게 한다. post id를 돌려준다. */
  function createUserPost(cid, bid, title, body) {
    const canReact = LLM.canCall(1);
    const pid = Store.tx((d) => Store.insert(d, "post", newPost(cid, bid, {
      is_user: 1, title, body, status: canReact ? "pending_reaction" : "published", hb: Date.now() })));
    if (canReact) {
      running.posts.add(pid);
      runReaction(pid).finally(() => running.posts.delete(pid));
    }
    return pid;
  }

  async function runReaction(pid) {
    try {
      const d = Store.read();
      const post = Store.find(d, "post", pid);
      const com = Store.find(d, "community", post.community_id);
      const client = new LLMClient();
      // 사용자 글에는 익명 2~3명이 반응하되, 커뮤니티의 댓글 최대치는 넘지 않는다
      const max = com.comment_max || CONFIG.COMMENT_AMOUNTS[CONFIG.DEFAULT_COMMENT_AMOUNT];
      await addComments(client, new JobBudget(0), com.topic, com.mood, post, Math.min(max, Util.choice([2, 3])));
    } catch (e) {
      if (!(e instanceof Cancelled)) console.error(e);
    } finally {
      try {
        Store.tx((d) => { const p = Store.find(d, "post", pid); if (p) p.status = "published"; });
      } catch (e) { /* 저장 공간 부족 */ }
    }
  }

  // ---------- 도우미
  function boardsOf(cid, excludeNotice = false, d = Store.read()) {
    return d.board.filter((b) => b.community_id === cid && !(excludeNotice && b.kind === "notice"))
      .sort((a, b) => a.sort - b.sort || a.id - b.id);
  }

  return { startGeneration, resume, addMore, createUserPost, boardsOf, reapStale, isBusy, latestJob, activeJob,
    canResume, aiPosts, estimateSeconds, estimateMoreSeconds, remainingSeconds };
})();
