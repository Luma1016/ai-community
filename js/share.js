/* 커뮤니티 공유.
 *
 * 서버가 없으므로 커뮤니티 내용을 통째로 압축해 '공유 코드'로 만든다. 코드는 링크의 # 뒤에 붙는다.
 * 브라우저는 # 뒤를 서버로 보내지 않으므로, 링크를 열어도 내용이 GitHub Pages 서버에 남지 않는다.
 * 받은 사람이 링크를 열거나 코드를 붙여넣으면 그 사람 브라우저에 사본이 저장된다.
 *
 * 받은 내용은 다른 사람이 만든 것이므로 길이·형식을 검사하고 금칙어에 걸리는 글·댓글은 빼고 저장한다. */
"use strict";

const Share = (() => {
  const PREFIX = "c1."; // 압축(deflate-raw)한 코드
  const PLAIN = "p1.";  // 압축을 못 쓰는 브라우저용
  const MAX_CODE = 2_000_000;
  const MAX_JSON = 5_000_000;
  const LIMITS = { boards: 10, posts: 400, comments: 6000 };

  // ---------- 바이트 ↔ base64url
  function toB64(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function fromB64(text) {
    const s = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  const canCompress = () => typeof CompressionStream === "function" && typeof DecompressionStream === "function";
  async function pipe(bytes, stream) {
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
  }

  // ---------- 만들기
  /** 커뮤니티를 공유 코드로 만든다. 게시판·글·댓글은 번호 대신 목록 위치로 가리킨다. */
  async function encode(cid) {
    const d = Store.read();
    const com = Store.find(d, "community", cid);
    if (!com) throw new Error("커뮤니티를 찾을 수 없습니다.");
    const boards = Generator.boardsOf(cid, false, d);
    const bIndex = new Map(boards.map((b, i) => [b.id, i]));
    const posts = d.post.filter((p) => p.community_id === cid && bIndex.has(p.board_id)).sort((a, b) => a.id - b.id);
    const pIndex = new Map(posts.map((p, i) => [p.id, i]));
    const comments = d.comment.filter((c) => pIndex.has(c.post_id)).sort((a, b) => a.id - b.id);
    const cIndex = new Map(comments.map((c, i) => [c.id, i]));
    const data = {
      v: 1,
      c: { topic: com.topic, mood: com.mood, name: com.name, intro: com.intro, at: com.created_at, cm: com.comment_max },
      b: boards.map((b) => [b.name, b.kind]),
      // [게시판, IP(없으면 공지·내 글), 내 글?, 제목, 본문, 조회, 추천, 시각]
      p: posts.map((p) => [bIndex.get(p.board_id), p.anon_ip || "", p.is_user ? 1 : 0, p.title, p.body, p.views, p.likes, p.created_at]),
      // [글, 부모 댓글(없으면 -1), IP, 본문, 시각]
      m: comments.map((c) => [pIndex.get(c.post_id), c.parent_id && cIndex.has(c.parent_id) ? cIndex.get(c.parent_id) : -1,
        c.anon_ip || "", c.body, c.created_at]),
    };
    const json = new TextEncoder().encode(JSON.stringify(data));
    if (!canCompress()) return PLAIN + toB64(json);
    return PREFIX + toB64(await pipe(json, new CompressionStream("deflate-raw")));
  }

  /** 코드로 여는 링크. # 뒤에 붙어 서버로 가지 않는다. */
  const link = (code) => `${location.origin}${location.pathname}#/s/${code}`;

  // ---------- 읽기
  /** 붙여넣은 링크나 코드에서 코드만 꺼낸다. */
  function extractCode(text) {
    text = String(text || "").trim();
    const m = /#\/s\/([A-Za-z0-9._-]+)/.exec(text);
    const code = (m ? m[1] : text).replace(/\s+/g, "");
    if (!/^(c1|p1)\.[A-Za-z0-9_-]+$/.test(code)) throw new Error("공유 코드가 아닙니다. 받은 링크나 코드를 그대로 붙여넣으세요.");
    if (code.length > MAX_CODE) throw new Error("공유 코드가 너무 깁니다.");
    return code;
  }

  /** 코드를 풀어 검사한 내용을 돌려준다. 실패하면 Error. */
  async function decode(code) {
    let bytes;
    try {
      bytes = fromB64(code.slice(3));
      if (code.startsWith(PREFIX)) {
        if (!canCompress()) throw new Error("이 브라우저는 공유 코드를 열 수 없습니다. 최신 브라우저로 열어 주세요.");
        bytes = await pipe(bytes, new DecompressionStream("deflate-raw"));
      }
    } catch (e) {
      throw new Error(e.message.includes("브라우저") ? e.message : "공유 코드가 잘렸거나 손상되었습니다. 링크 전체를 복사했는지 확인하세요.");
    }
    if (bytes.length > MAX_JSON) throw new Error("공유된 내용이 너무 큽니다.");
    let raw;
    try { raw = JSON.parse(new TextDecoder().decode(bytes)); } catch (e) { throw new Error("공유 코드를 읽을 수 없습니다."); }
    return sanitize(raw);
  }

  // ---------- 검사
  const str = (v, max) => (typeof v === "string" ? v : "").slice(0, max);
  const int = (v, max) => (Number.isInteger(v) && v >= 0 ? Math.min(v, max) : 0);
  const ts = (v) => (typeof v === "string" && Util.parse(v) ? v : Util.fmt());
  const ip = (v) => (typeof v === "string" && /^\d{1,3}\.\d{1,3}$/.test(v) ? v : "");

  function sanitize(raw) {
    if (!raw || raw.v !== 1 || !raw.c || !Array.isArray(raw.b) || !Array.isArray(raw.p) || !Array.isArray(raw.m)) {
      throw new Error("이 사이트의 공유 코드가 아닙니다.");
    }
    const mood = CONFIG.MOODS.includes(raw.c.mood) ? raw.c.mood : "순한맛";
    const clean = (...texts) => ContentFilter.isClean(texts, mood);
    let dropped = 0;

    const topic = str(raw.c.topic, 30) || "공유된 커뮤니티";
    let name = str(raw.c.name, 40), intro = str(raw.c.intro, 300);
    if (!clean(topic, name, intro)) throw new Error("사용할 수 없는 표현이 들어 있어 열 수 없습니다.");

    const boards = raw.b.slice(0, LIMITS.boards).filter(Array.isArray).map(([n, k]) => ({
      name: str(n, 20) || "게시판", kind: ["notice", "free", "question", "review"].includes(k) ? k : "free" }));
    if (!boards.length) throw new Error("게시판이 없는 커뮤니티입니다.");

    const posts = []; // 원래 위치 → 새 위치
    const postMap = new Map();
    raw.p.slice(0, LIMITS.posts).forEach((p, i) => {
      if (!Array.isArray(p) || !Number.isInteger(p[0]) || !boards[p[0]]) return;
      const title = str(p[3], 80), body = str(p[4], 2000);
      if (!title || !clean(title, body)) { dropped++; return; }
      postMap.set(i, posts.length);
      // 보낸 사람이 직접 쓴 글은 받는 사람에게는 다른 익명의 글이므로 IP를 붙여 익명 글로 바꾼다
      const userPost = p[2] === 1;
      posts.push({ board: p[0], ip: userPost ? Util.randomIp() : ip(p[1]), title, body,
        views: int(p[5], 100000), likes: int(p[6], 100000), at: ts(p[7]) });
    });

    const comments = [];
    const commentMap = new Map();
    raw.m.slice(0, LIMITS.comments).forEach((c, i) => {
      if (!Array.isArray(c) || !postMap.has(c[0])) return;
      const body = str(c[3], 500);
      if (!body || !clean(body)) { dropped++; return; }
      let parent = -1;
      if (Number.isInteger(c[1]) && commentMap.has(c[1])) {
        const pc = comments[commentMap.get(c[1])];
        if (pc.post === postMap.get(c[0])) parent = pc.parent >= 0 ? pc.parent : commentMap.get(c[1]); // 대댓글은 1단계까지
      } else if (c[1] !== -1) {
        return; // 부모가 빠진 대댓글은 버린다
      }
      commentMap.set(i, comments.length);
      comments.push({ post: postMap.get(c[0]), parent, ip: ip(c[2]) || Util.randomIp(), body, at: ts(c[4]) });
    });

    return { topic, mood, name: name || `${topic} 커뮤니티`, intro, createdAt: ts(raw.c.at),
      commentMax: Object.values(CONFIG.COMMENT_AMOUNTS).includes(raw.c.cm) ? raw.c.cm : undefined,
      boards, posts, comments, dropped };
  }

  // ---------- 저장
  /** 같은 코드를 두 번 열면 새로 만들지 않고 있던 것을 쓴다. */
  function hash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(36) + "-" + text.length.toString(36);
  }

  const findImported = (code) => Store.read().community.find((c) => c.share_id === hash(code)) || null;

  /** 받은 내용을 내 목록에 저장하고 커뮤니티 id를 돌려준다. */
  function save(code, data) {
    const existing = findImported(code);
    if (existing) return existing.id;
    return Store.tx((d) => {
      if (d.community.length >= CONFIG.MAX_COMMUNITIES) {
        throw new Error(`커뮤니티는 최대 ${CONFIG.MAX_COMMUNITIES}개까지 저장할 수 있습니다. 기존 커뮤니티를 삭제하세요.`);
      }
      const cid = Store.insert(d, "community", { topic: data.topic, mood: data.mood, name: data.name, intro: data.intro,
        created_at: data.createdAt, post_count: data.posts.filter((p) => p.ip).length, comment_max: data.commentMax,
        shared: true, share_id: hash(code) });
      const sorts = { notice: 0, free: 1, question: 2, review: 3 };
      const boardIds = data.boards.map((b) => Store.insert(d, "board", { community_id: cid, name: b.name, kind: b.kind, sort: sorts[b.kind] }));
      const postIds = data.posts.map((p) => Store.insert(d, "post", { community_id: cid, board_id: boardIds[p.board],
        anon_ip: p.ip || null, is_user: 0, title: p.title, body: p.body, views: p.views, likes: p.likes,
        status: "published", created_at: p.at }));
      const commentIds = [];
      for (const c of data.comments) {
        commentIds.push(Store.insert(d, "comment", { post_id: postIds[c.post], parent_id: c.parent >= 0 ? commentIds[c.parent] : null,
          anon_ip: c.ip, body: c.body, created_at: c.at }));
      }
      return cid;
    });
  }

  return { encode, link, extractCode, decode, save, findImported, canCompress };
})();
