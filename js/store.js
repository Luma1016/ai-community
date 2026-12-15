/* 브라우저 저장소(localStorage)와 금칙어 검사(ContentFilter).
 *
 * 데이터는 방문자 브라우저에만 저장된다. 모든 표(community, board, post, comment, job)를 JSON 하나로 묶어
 * 저장하고, 바꿀 때마다 새로 읽어 고친 뒤 다시 쓴다(tx). 그래서 탭 두 개를 열어 둬도 서로 덮어쓰지 않는다.
 * API 키는 내보내기 파일에 섞이지 않도록 따로 저장한다. */
"use strict";

class StoreError extends Error {}

const Store = (() => {
  const KEY = "aic.db.v1";
  const API_KEY = "aic.apiKey";
  const NOTICE_KEY = "aic.seenNotice";
  const TABLES = ["community", "board", "post", "comment", "job"];

  const empty = () => ({ version: 1, seq: {}, community: [], board: [], post: [], comment: [], job: [],
    apiLog: {}, setting: {} });

  function valid(d) {
    return d && typeof d === "object" && d.seq && TABLES.every((t) => Array.isArray(d[t]));
  }

  function read() {
    try {
      const d = JSON.parse(localStorage.getItem(KEY));
      if (valid(d)) return Object.assign(empty(), d);
    } catch (e) { /* 깨진 값은 새로 시작 */ }
    return empty();
  }

  function write(d) {
    try {
      localStorage.setItem(KEY, JSON.stringify(d));
    } catch (e) {
      throw new StoreError("브라우저 저장 공간이 부족합니다. 안 쓰는 커뮤니티를 지우고 다시 시도하세요.");
    }
  }

  /** 최신 값을 읽어 fn으로 고친 뒤 저장한다. fn의 반환값을 돌려준다. */
  function tx(fn) {
    const d = read();
    const result = fn(d);
    write(d);
    return result;
  }

  function insert(d, table, row) {
    d.seq[table] = (d.seq[table] || 0) + 1;
    row.id = d.seq[table];
    d[table].push(row);
    return row.id;
  }

  const find = (d, table, id) => d[table].find((r) => r.id === id) || null;

  function deleteCommunity(d, cid) {
    const postIds = new Set(d.post.filter((p) => p.community_id === cid).map((p) => p.id));
    d.community = d.community.filter((c) => c.id !== cid);
    d.board = d.board.filter((b) => b.community_id !== cid);
    d.post = d.post.filter((p) => p.community_id !== cid);
    d.comment = d.comment.filter((c) => !postIds.has(c.post_id));
    d.job = d.job.filter((j) => j.community_id !== cid);
  }

  // ---------- 설정
  function getSetting(key, dflt = null) {
    const v = read().setting[key];
    return v === undefined || v === null ? dflt : v;
  }
  const setSetting = (key, value) => tx((d) => { d.setting[key] = value; });

  // ---------- API 키: '이 브라우저에 저장'을 끄면 sessionStorage에 두어 탭을 닫을 때 지워진다
  function getKey() {
    return localStorage.getItem(API_KEY) || sessionStorage.getItem(API_KEY) || "";
  }
  function setKey(key, remember) {
    localStorage.removeItem(API_KEY);
    sessionStorage.removeItem(API_KEY);
    if (key) (remember ? localStorage : sessionStorage).setItem(API_KEY, key);
  }
  const keyRemembered = () => !!localStorage.getItem(API_KEY);

  // ---------- 첫 방문 안내
  const seenNotice = () => localStorage.getItem(NOTICE_KEY) === "1";
  const markNoticeSeen = () => localStorage.setItem(NOTICE_KEY, "1");

  // ---------- 내보내기 / 가져오기 / 전부 지우기
  function exportJson() {
    return JSON.stringify(read(), null, 1);
  }
  function importJson(text) {
    let d;
    try { d = JSON.parse(text); } catch (e) { throw new StoreError("JSON 파일을 읽을 수 없습니다."); }
    if (!valid(d)) throw new StoreError("이 사이트에서 내보낸 파일이 아닙니다.");
    write(Object.assign(empty(), d));
  }
  function clearAll() {
    localStorage.removeItem(KEY);
    setKey("", false);
  }

  return { read, tx, insert, find, deleteCommunity, getSetting, setSetting, getKey, setKey, keyRemembered,
    seenNotice, markNoticeSeen, exportJson, importJson, clearAll };
})();

/* ------------------------------------------------------------------ 시간·IP 도우미 */
const Util = (() => {
  const pad = (n) => String(n).padStart(2, "0");
  /** 2026-12-15 13:05:09 형식(로컬 시각) */
  function fmt(date = new Date()) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
      `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }
  function parse(ts) {
    const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)$/.exec(ts || "");
    return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
  }
  const today = () => fmt().slice(0, 10);
  const randInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  const choice = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 통신사 IP는 수많은 사람이 함께 쓰므로, 같은 IP가 보여도 같은 사람인지 알 수 없다.
  const MOBILE_IPS = ["223.38", "223.39", "211.234", "118.235", "106.101", "39.7", "175.223"];
  /** 익명 작성자에게 붙일 IP 앞 두 자리. 글·댓글마다 새로 뽑는다. */
  function randomIp() {
    if (Math.random() < 0.5) return choice(MOBILE_IPS);
    return `${choice([1, 14, 58, 59, 61, 110, 112, 121, 125, 180, 210, 218, 220, 221, 222])}.${randInt(0, 255)}`;
  }

  return { fmt, parse, today, randInt, choice, sleep, randomIp };
})();

/* ------------------------------------------------------------------ 금칙어 검사 */
const ContentFilter = (() => {
  /** mood에서 막을 단어. mood가 없거나 모르는 값이면 가장 엄격하게 전부 막는다. */
  function loadWords(mood) {
    const strict = !CONFIG.MOODS.includes(mood);
    const words = new Set();
    let applies = true;
    for (const line of BANNED_WORDS_TEXT.split("\n")) {
      const w = line.trim();
      if (!w || w.startsWith("#")) continue;
      if (w.startsWith("[") && w.endsWith("]")) {
        const names = w.slice(1, -1).split(",").map((n) => n.trim());
        applies = strict || names.includes("공통") || names.includes(mood);
      } else if (applies) {
        words.add(w);
      }
    }
    String(Store.getSetting("banned_words_extra", "") || "").split(",")
      .map((w) => w.trim()).filter(Boolean).forEach((w) => words.add(w));
    return [...words];
  }

  // 띄어쓰기·특수문자로 금칙어를 피해 가는 경우를 줄이기 위해 글자·숫자만 남기고 비교
  const normalize = (text) => String(text || "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();

  /** 걸린 금칙어 목록. 빈 목록이면 통과. */
  function findBanned(text, mood) {
    const norm = normalize(text);
    return loadWords(mood).filter((w) => normalize(w) && norm.includes(normalize(w)));
  }

  const isClean = (texts, mood) => !texts.some((t) => findBanned(t, mood).length);

  return { findBanned, isClean };
})();
