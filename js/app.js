/* 화면과 주소(#/...) 처리. 서버가 없으므로 모든 화면을 이 파일에서 그린다.
 *
 *   #/              커뮤니티 목록
 *   #/ai            AI 종류·모델·API 키 설정
 *   #/new           주제·수위 입력
 *   #/jobs/<id>     생성 진행 상황
 *   #/c/<id>        게시판 목록 (?board=&page=)
 *   #/c/<id>/write  글쓰기
 *   #/c/<id>/more   추가로 만들기
 *   #/c/<id>/share  공유 링크 만들기
 *   #/s/<code>      공유받은 커뮤니티 미리 보기
 *   #/open          공유 링크·코드·파일로 열기
 *   #/p/<id>        글 보기
 *   #/settings      설정·데이터 백업 */
"use strict";

const App = (() => {
  const $app = document.getElementById("app");
  let timers = [];
  let flashes = [];
  let lastPath = null;

  // ---------- 도우미
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const shortTime = (ts) => String(ts || "").slice(5, 16);
  const go = (hash) => { location.hash = hash; };
  const redirect = (hash) => { location.replace(location.pathname + location.search + hash); };
  const later = (fn, ms) => timers.push(setTimeout(fn, ms));
  const flash = (msg) => flashes.push(msg);
  const setTitle = (t) => { document.title = t ? `${t} · AI 가상 커뮤니티` : "AI 가상 커뮤니티"; };

  /** 초를 "약 2분 30초"처럼 바꾼다. */
  function duration(sec) {
    if (sec < 10) return "몇 초";
    const total = Math.round(sec / 10) * 10;
    const m = Math.floor(total / 60), s = total % 60;
    if (!m) return `약 ${s}초`;
    return `약 ${m}분` + (s ? ` ${s}초` : "");
  }

  /** 라디오 묶음(칩 모양). items: {이름: 값} */
  function chipGroup(name, items, checked, unit) {
    return Object.entries(items).map(([label, n]) =>
      `<label class="chip"><input type="radio" name="${name}" value="${esc(label)}" ${label === checked ? "checked" : ""}> ${esc(label)} (${n}${unit})</label>`).join("");
  }

  function author(ip, isUser) {
    if (isUser) return '<span class="nick me">ㅇㅇ(나)</span>';
    if (ip) return `<span class="nick">ㅇㅇ</span><span class="ip">(${esc(ip)})</span>`;
    return '<span class="nick sys">운영 안내</span>';
  }

  /** 이어 만들기 버튼을 누른 뒤: 확인 후 작업을 시작하고 진행 화면으로 간다. */
  function startResume(cid) {
    if (!LLM.isConfigured()) return go("#/ai");
    if (!LLM.canCall(5)) { flash("오늘 AI 호출 상한에 도달했습니다. 설정에서 상한을 늘리거나 내일 다시 시도하세요."); return render(); }
    try {
      go(`#/jobs/${Generator.resume(cid)}`);
    } catch (e) {
      flash(e.message);
      render();
    }
  }

  function show(html) {
    const f = flashes.map((m) => `<div class="flash">${esc(m)}</div>`).join("");
    flashes = [];
    $app.innerHTML = f + html;
  }

  /** 폼 위에 오류를 바로 보여 준다(화면은 그대로 둔다). */
  function formError(form, msg) {
    let box = form.parentElement.querySelector(".flash.form-err");
    if (!box) {
      box = document.createElement("div");
      box.className = "flash form-err";
      form.before(box);
    }
    box.textContent = msg;
    box.scrollIntoView({ block: "nearest" });
  }

  function notFound() {
    setTitle("없는 페이지");
    show('<h1>찾을 수 없습니다</h1><p class="muted">지워졌거나 이 브라우저에 없는 내용입니다. 커뮤니티는 만든 브라우저에만 저장됩니다.</p>' +
      '<p><a class="btn" href="#/">목록으로</a></p>');
  }

  // ---------- 목록
  function listCommunities(d) {
    return d.community.slice().sort((a, b) => b.id - a.id).map((c) => {
      const job = d.job.filter((j) => j.community_id === c.id).sort((a, b) => b.id - a.id)[0];
      return Object.assign({}, c, {
        post_count: d.post.filter((p) => p.community_id === c.id).length,
        job_status: job ? job.status : "done", job_id: job ? job.id : null,
        has_boards: d.board.some((b) => b.community_id === c.id),
      });
    });
  }

  function viewIndex() {
    setTitle("");
    const d = Store.read();
    const items = listCommunities(d);
    const notice = Store.seenNotice() ? "" : `
      <section class="notice">
        <h2>AI가 만든 가상 커뮤니티입니다</h2>
        <p>주제와 수위를 고르면 AI가 커뮤니티 이름, 게시판, 익명들의 글과 댓글을 만들어 줍니다.
          <b>직접 쓴 글을 빼면 모든 글과 댓글은 실제 사람이 쓴 것이 아니며</b>, IP도 지어낸 것입니다.
          직접 쓴 글은 AI 응답을 만들기 위해 외부 AI 서비스로 전달되니 개인정보는 입력하지 마세요.</p>
        <p class="small muted">만든 커뮤니티와 설정은 서버가 아니라 <b>이 브라우저에만</b> 저장됩니다. 다른 기기에서는 보이지 않고, 브라우저 데이터를 지우면 함께 사라집니다.</p>
        <button id="notice-ok">알겠어요</button>
      </section>`;
    const cards = items.map((c) => {
      const working = !["done", "partial", "failed", "rejected"].includes(c.job_status);
      const href = working || !c.has_boards ? `#/jobs/${c.job_id}` : `#/c/${c.id}`;
      const tag = working ? '<span class="tag">만드는 중</span>'
        : { partial: '<span class="tag">일부만 생성됨</span>', failed: '<span class="tag">실패</span>',
          rejected: '<span class="tag">상한 초과</span>' }[c.job_status] || "";
      const resumable = ["partial", "failed", "rejected"].includes(c.job_status);
      return `<li class="card">
        <a href="${href}">
          <h3>${esc(c.name || c.topic)}</h3>
          <p class="muted">주제: ${esc(c.topic)} · ${esc(c.mood)}${c.shared ? ' · <span class="tag soft">공유받음</span>' : ""}</p>
          <p class="muted">글 ${c.post_count}개 · ${esc(shortTime(c.created_at))} ${tag}</p>
        </a>
        <div class="card-actions">
          ${resumable ? `<button class="btn small" data-resume="${c.id}">이어 만들기</button>` : ""}
          <button class="link danger" data-del="${c.id}">삭제</button>
        </div>
      </li>`;
    }).join("");
    show(`${notice}
      <div class="row-head"><h1>내 커뮤니티</h1><a class="btn" href="#/new">+ 새로 만들기</a></div>
      <p class="muted small">다른 사람이 공유한 커뮤니티가 있다면 <a href="#/open">공유받은 커뮤니티 열기</a></p>
      ${items.length ? "" : '<p class="empty">아직 만든 커뮤니티가 없습니다. 주제 하나로 시작해 보세요.</p>'}
      <ul class="cards">${cards}</ul>`);

    const ok = document.getElementById("notice-ok");
    if (ok) ok.onclick = () => { Store.markNoticeSeen(); render(); };
    $app.querySelectorAll("[data-resume]").forEach((b) => { b.onclick = () => startResume(+b.dataset.resume); });
    $app.querySelectorAll("[data-del]").forEach((b) => {
      b.onclick = () => {
        if (!confirm("이 커뮤니티와 글·댓글을 모두 삭제할까요?")) return;
        Store.tx((d2) => Store.deleteCommunity(d2, +b.dataset.del));
        flash("커뮤니티를 삭제했습니다.");
        render();
      };
    });
  }

  // ---------- AI 연결
  function keyHint(cfg) { // 저장된 키는 끝 4자리만 보여 준다
    const key = cfg.provider !== "mock" ? cfg.api_key : "";
    return key.length >= 12 ? `••••${key.slice(-4)}` : key ? "설정됨" : "";
  }

  function viewAi() {
    setTitle("AI 연결");
    const cur = LLM.currentConfig();
    const hint = keyHint(cur);
    const remember = cur.api_key ? Store.keyRemembered() : true;
    const m = (p) => (cur.provider === p ? esc(cur.model) : "");
    const radios = [["gemini", "Gemini (무료 가능)"], ["anthropic", "Claude"], ["openai", "OpenAI·호환 API"], ["mock", "예시 모드 (키 없음)"]]
      .map(([v, label]) => `<label class="chip"><input type="radio" name="provider" value="${v}" ${v === cur.provider ? "checked" : ""}> ${label}</label>`)
      .join("");
    show(`
      <h1>AI 연결</h1>
      <p class="muted">커뮤니티의 글과 댓글을 써 줄 AI를 고르세요. 저장할 때 짧은 요청을 한 번 보내 연결을 확인합니다.</p>
      <form class="form" id="ai-form" autocomplete="off">
        <fieldset><legend>사용할 AI</legend><div class="moods">${radios}</div></fieldset>
        <div data-for="gemini" class="form">
          <ol class="guide">
            <li><a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a>에 Google 계정으로 로그인합니다.</li>
            <li><b>API 키 만들기</b>를 눌러 키를 복사합니다.</li>
            <li>아래에 붙여넣고 저장합니다. 모델은 비워 두면 됩니다.</li>
          </ol>
          <label>모델 <input name="gemini_model" list="gemini-models" value="${m("gemini")}" placeholder="${CONFIG.DEFAULT_MODEL.gemini}"></label>
          <datalist id="gemini-models">
            <option value="gemini-3.8-flash">기본값</option>
            <option value="gemini-3.6-flash">이전 세대</option>
            <option value="gemini-4-hydrogen">최신 세대</option>
          </datalist>
          <p class="muted small">무료 등급은 분당·하루 호출 수가 제한됩니다. 한도에 걸리면 잠시 기다렸다 이어 가므로 생성이 오래 걸리거나 일부만 만들어질 수 있습니다.
            무료 등급에서 보낸 내용은 Google 제품 개선에 쓰입니다.</p>
        </div>
        <div data-for="anthropic" class="form">
          <label>모델 <input name="anthropic_model" list="claude-models" value="${m("anthropic")}" placeholder="${CONFIG.DEFAULT_MODEL.anthropic}"></label>
          <datalist id="claude-models">
            <option value="claude-haiku-5-5">빠르고 저렴</option>
            <option value="claude-sonnet-5-5">균형</option>
            <option value="claude-opus-5-5">고품질</option>
          </datalist>
        </div>
        <div data-for="openai" class="form">
          <label>모델 <input name="openai_model" value="${m("openai")}" placeholder="사용할 모델 이름"></label>
          <label>API 주소 <small>(다른 호환 서비스를 쓸 때만 변경)</small>
            <input name="base_url" value="${cur.provider === "openai" ? esc(cur.base_url) : ""}" placeholder="${CONFIG.DEFAULT_OPENAI_BASE_URL}"></label>
          <p class="muted small">브라우저에서 바로 호출을 허용(CORS)하는 서비스만 쓸 수 있습니다.</p>
        </div>
        <div data-for="gemini anthropic openai" class="form">
          <label>API 키
            <input type="password" name="api_key" autocomplete="new-password" placeholder="${hint ? `저장된 키 ${esc(hint)} (바꿀 때만 입력)` : "발급받은 키 붙여넣기"}"></label>
          <label class="check"><input type="checkbox" name="remember" ${remember ? "checked" : ""}> 이 브라우저에 키 저장 (끄면 탭을 닫을 때 지워짐)</label>
          <p class="warn">키는 이 브라우저에 암호화하지 않고 저장되며, 이 사이트를 거치지 않고 AI 회사로 바로 전송됩니다.
            공용 PC에서는 저장을 끄세요. 사용 요금은 키 주인에게 청구됩니다.</p>
        </div>
        <p data-for="mock" class="muted">정해진 문장을 섞어 보여 주는 체험용입니다. 저장된 API 키가 있으면 지웁니다.</p>
        <button class="btn" type="submit">저장하고 계속</button>
      </form>`);

    const form = document.getElementById("ai-form");
    const sync = () => {
      const v = form.querySelector("input[name=provider]:checked")?.value;
      form.querySelectorAll("[data-for]").forEach((e) => { e.hidden = !e.dataset.for.split(" ").includes(v); });
    };
    form.querySelectorAll("input[name=provider]").forEach((r) => r.addEventListener("change", sync));
    sync();

    form.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const [cfg, err] = readAiForm(fd, cur);
      if (err) return formError(form, err);
      const btn = form.querySelector("button[type=submit]");
      if (cfg.provider !== "mock") {
        btn.disabled = true;
        btn.textContent = "연결 확인 중…";
        try {
          await LLM.checkConnection(cfg);
        } catch (ex) {
          btn.disabled = false;
          btn.textContent = "저장하고 계속";
          return formError(form, `연결에 실패해 저장하지 않았습니다. ${ex.message}`);
        }
      }
      LLM.saveConfig(cfg, fd.get("remember") === "on");
      flash(cfg.provider === "mock" ? "예시 모드로 설정했습니다." : "AI에 연결했습니다.");
      go("#/new");
    };
  }

  /** 폼 값을 [설정, 오류 문장]으로 바꾼다. */
  function readAiForm(fd, cur) {
    const provider = fd.get("provider") || "";
    if (!CONFIG.PROVIDERS.includes(provider)) return [null, "사용할 AI를 선택하세요."];
    if (provider === "mock") return [{ provider: "mock", api_key: "", model: "", base_url: "" }, null];
    const cfg = { provider, api_key: String(fd.get("api_key") || "").trim(), base_url: "",
      model: String(fd.get(`${provider}_model`) || "").trim() };
    if (provider === "openai") {
      cfg.base_url = String(fd.get("base_url") || "").trim().replace(/\/+$/, "") || CONFIG.DEFAULT_OPENAI_BASE_URL;
      if (!/^https?:\/\//.test(cfg.base_url)) return [cfg, "API 주소는 https:// 로 시작해야 합니다."];
      if (!cfg.model) return [cfg, "모델 이름을 입력하세요."];
    } else if (!cfg.model) {
      cfg.model = LLM.defaultModel(provider);
    }
    if (!cfg.api_key) {
      // 빈칸이면 저장된 키를 그대로 쓴다. 보내는 곳이 바뀌면 다른 서버로 키가 새지 않게 다시 입력받는다.
      const same = cur.provider === provider && (provider !== "openai" || cur.base_url.replace(/\/+$/, "") === cfg.base_url);
      if (!(same && cur.api_key)) return [cfg, "API 키를 입력하세요."];
      cfg.api_key = cur.api_key;
    }
    if (!/^[\x21-\x7e]+$/.test(cfg.api_key)) return [cfg, "API 키에 사용할 수 없는 문자가 있습니다. 다시 복사해 넣으세요."];
    return [cfg, null];
  }

  // ---------- 새 커뮤니티
  function validateNew(topic, mood, postAmount, commentAmount) {
    topic = (topic || "").trim();
    if (!topic) return "주제를 입력하세요.";
    if (topic.length > 30) return "주제는 30자 이내로 입력하세요.";
    if (!CONFIG.MOODS.includes(mood)) return "수위를 선택하세요.";
    if (!(postAmount in CONFIG.POST_AMOUNTS)) return "게시글 분량을 선택하세요.";
    if (!(commentAmount in CONFIG.COMMENT_AMOUNTS)) return "댓글 분량을 선택하세요.";
    if (ContentFilter.findBanned(topic, mood).length) return "주제에 사용할 수 없는 표현이 있습니다.";
    if (Store.read().community.length >= CONFIG.MAX_COMMUNITIES) {
      return `커뮤니티는 최대 ${CONFIG.MAX_COMMUNITIES}개까지 저장할 수 있습니다. 기존 커뮤니티를 삭제하세요.`;
    }
    if (!LLM.canCall(5)) return "오늘 AI 호출 상한에 도달했습니다. 내일 다시 시도하세요.";
    return null;
  }

  function viewNew() {
    if (!LLM.isConfigured()) return redirect("#/ai");
    setTitle("새 커뮤니티");
    const ai = LLM.currentConfig();
    const spices = CONFIG.MOODS.map((m, i) => `
      <label class="spice s${i + 1}"><input type="radio" name="mood" value="${m}" ${m === CONFIG.DEFAULT_MOOD ? "checked" : ""}>
        <b>${m}</b><span>${esc(CONFIG.MOOD_INFO[m])}</span></label>`).join("");
    show(`
      <h1>새 커뮤니티 만들기</h1>
      <p class="card wide ai-now">AI 연결: <b>${esc(CONFIG.PROVIDER_LABEL[ai.provider])}</b>
        ${ai.model && ai.provider !== "mock" ? `<span class="muted">${esc(ai.model)}</span>` : ""}
        <a href="#/ai">변경</a></p>
      <form class="form" id="new-form">
        <label>주제 <small>(최대 30자)</small>
          <input name="topic" maxlength="30" placeholder="예: 편의점 신상 리뷰" required autofocus></label>
        <fieldset><legend>수위</legend><div class="spices">${spices}</div></fieldset>
        <fieldset><legend>게시글 분량</legend>
          <div class="moods">${chipGroup("post_amount", CONFIG.POST_AMOUNTS, CONFIG.DEFAULT_POST_AMOUNT, "개")}</div></fieldset>
        <fieldset><legend>댓글 분량 <small class="muted">(글 하나당 최대치, 글마다 0개~최대치 사이로 달림)</small></legend>
          <div class="moods">${chipGroup("comment_amount", CONFIG.COMMENT_AMOUNTS, CONFIG.DEFAULT_COMMENT_AMOUNT, "개")}</div></fieldset>
        <button class="btn" type="submit">만들기</button>
        <p class="muted"><span id="summary"></span> 글쓴이는 모두 익명입니다.<br>
          예상 소요 시간: <b id="estimate"></b> <span class="small">(AI 응답 속도에 따라 달라짐)</span><br>
          <b>다 만들어질 때까지 이 탭을 닫지 마세요.</b></p>
      </form>`);
    const form = document.getElementById("new-form");
    const picked = (name) => form.querySelector(`input[name=${name}]:checked`)?.value;
    const update = () => {
      const posts = CONFIG.POST_AMOUNTS[picked("post_amount")];
      const max = CONFIG.COMMENT_AMOUNTS[picked("comment_amount")];
      document.getElementById("summary").textContent =
        `게시판 3개와 공지, 게시글 ${posts}개, 글마다 댓글 최대 ${max}개를 만듭니다.`;
      document.getElementById("estimate").textContent = duration(Generator.estimateSeconds(ai.provider, posts, max));
    };
    form.querySelectorAll("input[type=radio]").forEach((r) => r.addEventListener("change", update));
    update();
    form.onsubmit = (e) => {
      e.preventDefault();
      const topic = form.topic.value.trim();
      const mood = picked("mood"), postAmount = picked("post_amount"), commentAmount = picked("comment_amount");
      const err = validateNew(topic, mood, postAmount, commentAmount);
      if (err) return formError(form, err);
      let jid;
      try {
        jid = Generator.startGeneration(topic, mood, CONFIG.POST_AMOUNTS[postAmount], CONFIG.COMMENT_AMOUNTS[commentAmount]);
      } catch (ex) {
        return formError(form, ex.message);
      }
      go(`#/jobs/${jid}`);
    };
  }

  // ---------- 생성 진행
  function viewJob(jid) {
    const d = Store.read();
    const job = Store.find(d, "job", jid);
    const com = job && Store.find(d, "community", job.community_id);
    if (!job || !com) return notFound();
    setTitle("만드는 중");
    const heading = job.kind === "add" ? `「${esc(com.name || com.topic)}」에 글과 댓글을 더 만드는 중`
      : `「${esc(com.topic)}」 커뮤니티를 만드는 중`;
    show(`
      <h1>${heading}</h1>
      <ol class="steps" id="steps"><li data-s="info">커뮤니티 정보</li><li data-s="posts">게시글</li><li data-s="comments">댓글</li></ol>
      <p id="detail" class="muted"></p>
      <p id="eta" class="eta"></p>
      <p id="error" class="flash" hidden></p>
      <p class="job-actions">
        <button id="resume" class="btn" hidden>이어 만들기</button>
        <a id="go" class="btn ghost" href="#/c/${com.id}" hidden>커뮤니티로 가기</a>
      </p>
      <p id="resume-help" class="muted small" hidden>AI 키의 잔액·한도가 부족해 멈췄다면 충전한 뒤 '이어 만들기'를 누르세요. 이미 만든 글은 그대로 두고 남은 부분만 만듭니다.</p>
      <p class="muted">생성된 글 <b id="posts">0</b>개 · AI 호출 <b id="calls">0</b>회</p>
      <p class="muted small" id="keep-open">다 만들어질 때까지 이 탭을 닫지 마세요. 다른 화면으로 이동해도 생성은 계속됩니다.</p>`);
    const order = ["waiting", "info", "posts", "comments", "done"];
    const poll = () => {
      Generator.reapStale();
      const d2 = Store.read();
      const j = Store.find(d2, "job", jid);
      if (!j) return notFound();
      const idx = order.indexOf(j.status);
      const finished = ["done", "partial"].includes(j.status);
      document.querySelectorAll("#steps li").forEach((li) => {
        const i = order.indexOf(li.dataset.s);
        li.className = finished || i < idx ? "ok" : i === idx ? "now" : "";
      });
      document.getElementById("detail").textContent = j.step_detail || "준비 중";
      document.getElementById("posts").textContent = d2.post.filter((p) => p.community_id === j.community_id).length;
      document.getElementById("calls").textContent = j.call_count;
      const errBox = document.getElementById("error");
      const eta = document.getElementById("eta");
      if (finished || ["failed", "rejected"].includes(j.status)) {
        document.getElementById("keep-open").hidden = true;
        eta.hidden = true;
      } else if (j.expected_calls) {
        const left = Generator.remainingSeconds(j);
        const elapsed = j.started_ms ? (Date.now() - j.started_ms) / 1000 : 0;
        eta.textContent = (left < 1 ? "거의 다 됐습니다" : `예상 남은 시간: ${duration(left)}`) +
          (elapsed >= 10 ? ` · 지난 시간 ${duration(elapsed).replace("약 ", "")}` : "");
      }
      if (j.status === "done") return redirect(`#/c/${j.community_id}`);
      if (["partial", "failed", "rejected"].includes(j.status)) {
        errBox.hidden = false;
        errBox.textContent = (j.status === "partial" ? "일부만 생성됨: " : "") + (j.error || "생성에 실패했습니다.");
        document.getElementById("go").hidden = !d2.board.some((b) => b.community_id === j.community_id);
        // 이 작업이 그 커뮤니티의 마지막 작업일 때만 이어 만들 수 있다
        const resumable = Generator.canResume(d2, j.community_id) && Generator.latestJob(d2, j.community_id).id === jid;
        document.getElementById("resume").hidden = !resumable;
        document.getElementById("resume-help").hidden = !resumable;
        return;
      }
      later(poll, 1000);
    };
    document.getElementById("resume").onclick = () => startResume(com.id);
    poll();
  }

  // ---------- 게시판
  function viewBoard(cid, q) {
    const d = Store.read();
    const com = Store.find(d, "community", cid);
    if (!com) return notFound();
    setTitle(com.name || com.topic);
    const boards = Generator.boardsOf(cid, false, d);
    const bid = parseInt(q.get("board"), 10) || null;
    const page = Math.max(1, parseInt(q.get("page"), 10) || 1);
    const boardById = Object.fromEntries(boards.map((b) => [b.id, b]));
    const commentCount = {};
    d.comment.forEach((c) => { commentCount[c.post_id] = (commentCount[c.post_id] || 0) + 1; });

    const all = d.post.filter((p) => p.community_id === cid && boardById[p.board_id]);
    const filtered = all.filter((p) => !bid || p.board_id === bid)
      .sort((a, b) => (boardById[b.board_id].kind === "notice") - (boardById[a.board_id].kind === "notice") ||
        (b.created_at > a.created_at ? 1 : b.created_at < a.created_at ? -1 : b.id - a.id));
    const pages = Math.max(1, Math.ceil(filtered.length / CONFIG.PAGE_SIZE));
    const posts = filtered.slice((page - 1) * CONFIG.PAGE_SIZE, page * CONFIG.PAGE_SIZE);
    const hot = new Set(all.filter((p) => boardById[p.board_id].kind !== "notice" && !p.is_user)
      .sort((a, b) => b.likes - a.likes).slice(0, 3).map((p) => p.id));

    const link = (b, p) => `#/c/${cid}` + ((b || p > 1) ? "?" + new URLSearchParams(
      Object.fromEntries([["board", b], ["page", p > 1 ? p : null]].filter(([, v]) => v))) : "");
    const tabs = boards.map((b) => `<a href="${link(b.id, 1)}" class="${bid === b.id ? "on" : ""}">${esc(b.name)}</a>`).join("");
    const rows = posts.map((p) => {
      const b = boardById[p.board_id];
      const cc = commentCount[p.id] || 0;
      return `<tr class="${b.kind === "notice" ? "notice" : ""}">
        <td class="hide-m muted">${esc(b.name)}</td>
        <td><a href="#/p/${p.id}">${hot.has(p.id) ? '<span class="hot">인기</span>' : ""}${esc(p.title)}
          ${cc ? `<span class="cnt">[${cc}]</span>` : ""}</a>
          <div class="m-only muted small">${author(p.anon_ip, p.is_user)} · ${esc(shortTime(p.created_at))}</div></td>
        <td class="hide-m">${author(p.anon_ip, p.is_user)}</td>
        <td>${p.likes}</td><td class="hide-m">${p.views}</td></tr>`;
    }).join("");
    const pager = Array.from({ length: pages }, (_, i) => i + 1)
      .map((i) => `<a class="${i === page ? "on" : ""}" href="${link(bid, i)}">${i}</a>`).join("");

    const active = Generator.activeJob(d, cid);
    const last = Generator.latestJob(d, cid);
    let status = "";
    if (active) {
      status = `<div class="status-bar">지금 글과 댓글을 만드는 중입니다. <a href="#/jobs/${active.id}">진행 상황 보기</a></div>`;
    } else if (last && ["partial", "failed", "rejected"].includes(last.status)) {
      status = `<div class="status-bar">일부만 만들어졌습니다${last.error ? `: ${esc(last.error)}` : "."}
        <button class="btn small" id="resume">이어 만들기</button></div>`;
    }
    show(`
      <section class="com-head">
        <h1>${esc(com.name || com.topic)} <span class="tag">${esc(com.mood)}</span>${com.shared ? ' <span class="tag soft">공유받음</span>' : ""}</h1>
        <p class="muted">${esc(com.intro)}</p>
        <p class="com-actions">
          ${active ? "" : `<a class="btn small" href="#/c/${cid}/more">+ 추가로 만들기</a>`}
          <a class="btn small ghost" href="#/c/${cid}/share">공유하기</a>
        </p>
      </section>
      ${status}
      <nav class="tabs">
        <a href="#/c/${cid}" class="${bid ? "" : "on"}">전체</a>${tabs}
        ${boards.some((b) => b.kind !== "notice") ? `<a class="btn small" href="#/c/${cid}/write">글쓰기</a>` : ""}
      </nav>
      <table class="list">
        <thead><tr><th class="hide-m">게시판</th><th>제목</th><th class="hide-m">글쓴이</th><th>추천</th><th class="hide-m">조회</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${posts.length ? "" : '<p class="empty">아직 글이 없습니다.</p>'}
      <p class="pager">${pager}</p>
      <p class="muted small">추천·조회 수는 분위기를 위한 가상 수치입니다.</p>`);
    const resumeBtn = document.getElementById("resume");
    if (resumeBtn) resumeBtn.onclick = () => startResume(cid);
    if (active) later(() => render(), 3000); // 만드는 중이면 새 글이 보이도록 다시 그린다
  }

  // ---------- 추가로 만들기
  function viewMore(cid) {
    const d = Store.read();
    const com = Store.find(d, "community", cid);
    if (!com) return notFound();
    const active = Generator.activeJob(d, cid);
    if (active) return redirect(`#/jobs/${active.id}`);
    if (!Generator.boardsOf(cid, true, d).length) {
      flash("게시판이 아직 없습니다. 먼저 '이어 만들기'로 커뮤니티를 완성하세요.");
      return redirect(`#/c/${cid}`);
    }
    if (!LLM.isConfigured()) return redirect("#/ai");
    setTitle("추가로 만들기");
    const ai = LLM.currentConfig();
    const have = Generator.aiPosts(d, cid).length;
    const room = CONFIG.MAX_POSTS_PER_COMMUNITY - have;
    show(`
      <p><a href="#/c/${cid}">← ${esc(com.name || com.topic)}</a></p>
      <h1>추가로 만들기</h1>
      <p class="muted">같은 주제(「${esc(com.topic)}」, ${esc(com.mood)})로 익명들의 글과 댓글을 더 만듭니다. 지금 글 ${have}개.</p>
      <p class="card wide ai-now">AI 연결: <b>${esc(CONFIG.PROVIDER_LABEL[ai.provider])}</b>
        ${ai.model && ai.provider !== "mock" ? `<span class="muted">${esc(ai.model)}</span>` : ""}
        <a href="#/ai">변경</a></p>
      <form class="form" id="more-form">
        <fieldset><legend>추가할 게시글</legend>
          <div class="moods">${chipGroup("post_amount", CONFIG.ADD_POST_AMOUNTS, CONFIG.DEFAULT_ADD_POST_AMOUNT, "개")}</div></fieldset>
        <fieldset><legend>댓글 분량 <small class="muted">(글 하나당 최대치, 글마다 0개~최대치 사이로 달림)</small></legend>
          <div class="moods">${chipGroup("comment_amount", CONFIG.COMMENT_AMOUNTS, CONFIG.DEFAULT_COMMENT_AMOUNT, "개")}</div></fieldset>
        <label class="check"><input type="checkbox" name="more_comments"> 기존 글에도 댓글 더 달기 <small class="muted">(앞선 댓글에 이어지는 대화로)</small></label>
        <button class="btn" type="submit">만들기</button>
        <p class="muted">예상 소요 시간: <b id="estimate"></b> <span class="small">(AI 응답 속도에 따라 달라짐)</span><br>
          <b>다 만들어질 때까지 이 탭을 닫지 마세요.</b></p>
      </form>`);
    const form = document.getElementById("more-form");
    const picked = (name) => form.querySelector(`input[name=${name}]:checked`)?.value;
    const values = () => [CONFIG.ADD_POST_AMOUNTS[picked("post_amount")], CONFIG.COMMENT_AMOUNTS[picked("comment_amount")],
      form.more_comments.checked];
    const update = () => {
      const [posts, max, more] = values();
      document.getElementById("estimate").textContent =
        duration(Generator.estimateMoreSeconds(ai.provider, cid, posts, max, more));
    };
    form.querySelectorAll("input").forEach((r) => r.addEventListener("change", update));
    update();
    form.onsubmit = (e) => {
      e.preventDefault();
      const [posts, max, more] = values();
      if (!posts && !more) return formError(form, "추가할 게시글 수를 고르거나 '기존 글에도 댓글 더 달기'를 켜세요.");
      if (posts > room) return formError(form, `커뮤니티 하나에는 글을 ${CONFIG.MAX_POSTS_PER_COMMUNITY}개까지 만들 수 있습니다. 지금은 ${Math.max(0, room)}개 더 만들 수 있습니다.`);
      if (!LLM.canCall(5)) return formError(form, "오늘 AI 호출 상한에 도달했습니다. 설정에서 상한을 늘리거나 내일 다시 시도하세요.");
      try {
        go(`#/jobs/${Generator.addMore(cid, posts, max, more)}`);
      } catch (ex) {
        formError(form, ex.message);
      }
    };
  }

  // ---------- 글 보기
  function commentsHtml(list) {
    return list.map((c) => `<li class="${c.parent_id ? "reply" : ""}">${author(c.anon_ip)}
      <span class="muted small">${esc(shortTime(c.created_at))}</span><div>${esc(c.body)}</div></li>`).join("");
  }

  function sortedComments(d, pid) { // 원댓글 다음에 대댓글이 오도록
    return d.comment.filter((c) => c.post_id === pid)
      .sort((a, b) => (a.parent_id || a.id) - (b.parent_id || b.id) || a.id - b.id);
  }

  function viewPost(pid) {
    // 조회 수 +1
    const post = Store.tx((d) => { const p = Store.find(d, "post", pid); if (p) p.views += 1; return p; });
    if (!post) return notFound();
    const d = Store.read();
    const com = Store.find(d, "community", post.community_id);
    const board = Store.find(d, "board", post.board_id);
    if (!com) return notFound();
    setTitle(post.title);
    const comments = sortedComments(d, pid);
    show(`
      <p><a href="#/c/${com.id}">← ${esc(com.name || com.topic)}</a> · ${esc(board ? board.name : "")}</p>
      <article class="post">
        <h1>${esc(post.title)}</h1>
        <p class="muted">${author(post.anon_ip, post.is_user)} · ${esc(shortTime(post.created_at))} · 조회 ${post.views} · 추천 ${post.likes}</p>
        <div class="body">${esc(post.body)}</div>
      </article>
      <h2>댓글 <span id="ccount">${comments.length}</span></h2>
      <ul class="comments" id="comments">${commentsHtml(comments)}</ul>
      ${post.status === "pending_reaction" ? '<p id="waiting" class="muted">익명들이 댓글을 쓰는 중…</p>' : ""}`);

    if (post.status !== "pending_reaction") return;
    const poll = () => {
      Generator.reapStale();
      const d2 = Store.read();
      const p = Store.find(d2, "post", pid);
      if (!p) return;
      const list = sortedComments(d2, pid);
      document.getElementById("comments").innerHTML = commentsHtml(list);
      document.getElementById("ccount").textContent = list.length;
      if (p.status === "pending_reaction") later(poll, 1500);
      else document.getElementById("waiting")?.remove();
    };
    later(poll, 1000);
  }

  // ---------- 글쓰기
  function viewWrite(cid) {
    const d = Store.read();
    const com = Store.find(d, "community", cid);
    if (!com) return notFound();
    const boards = Generator.boardsOf(cid, true, d);
    if (!boards.length) { flash("이 커뮤니티에는 글을 쓸 게시판이 없습니다."); return redirect(`#/c/${cid}`); }
    setTitle("글쓰기");
    show(`
      <h1>글쓰기 · ${esc(com.name || com.topic)}</h1>
      <form class="form" id="write-form">
        <label>게시판 <select name="board">${boards.map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join("")}</select></label>
        <label>제목 <input name="title" maxlength="80" required></label>
        <label>내용 <textarea name="body" rows="8" maxlength="2000" required></textarea></label>
        <p class="warn">입력한 글은 AI 응답을 만들기 위해 외부 AI 서비스로 전달됩니다. 개인정보는 입력하지 마세요.</p>
        <button class="btn">등록</button>
      </form>`);
    const form = document.getElementById("write-form");
    form.onsubmit = (e) => {
      e.preventDefault();
      const title = form.title.value.trim(), body = form.body.value.trim();
      const bid = parseInt(form.board.value, 10);
      let err = null;
      if (!title || !body) err = "제목과 내용을 입력하세요.";
      else if (title.length > 80 || body.length > 2000) err = "제목은 80자, 내용은 2000자 이내로 입력하세요.";
      else if (!ContentFilter.isClean([title, body], com.mood)) err = "사용할 수 없는 표현이 있어 등록할 수 없습니다.";
      else if (!boards.some((b) => b.id === bid)) err = "게시판을 선택하세요.";
      if (err) return formError(form, err);
      try {
        go(`#/p/${Generator.createUserPost(cid, bid, title, body)}`);
      } catch (ex) {
        formError(form, ex.message);
      }
    };
  }

  // ---------- 설정
  function viewSettings() {
    setTitle("설정");
    const ai = LLM.currentConfig();
    const s = {
      daily: LLM.dailyLimit(),
      perCom: parseInt(Store.getSetting("community_call_limit", CONFIG.COMMUNITY_CALL_LIMIT), 10),
      extra: Store.getSetting("banned_words_extra", "") || "",
    };
    const keySet = ai.provider === "mock" || !!ai.api_key;
    show(`
      <h1>설정</h1>
      <section class="card wide">
        <p>AI 연결: <b>${esc(CONFIG.PROVIDER_LABEL[ai.provider])}</b> / 모델 ${esc(ai.model || "-")} / API 키 ${keySet ? "설정됨" : "없음"} · <a href="#/ai">변경</a></p>
        <p>오늘 AI 호출 <b>${LLM.callsToday()}</b> / ${s.daily}회 · 걸러 낸 글 ${LLM.filteredToday()}건</p>
      </section>
      <form class="form" id="settings-form">
        <label>하루 호출 상한 <input type="number" name="daily_call_limit" min="1" value="${s.daily}"></label>
        <label>커뮤니티 1개당 호출 상한 <input type="number" name="community_call_limit" min="1" value="${s.perCom}"></label>
        <label>추가 금칙어 <small>(쉼표로 구분, 기본 목록은 js/config.js)</small>
          <textarea name="banned_words_extra" rows="3">${esc(s.extra)}</textarea></label>
        <button class="btn">저장</button>
      </form>
      <h2>데이터</h2>
      <p class="muted small">커뮤니티와 설정은 이 브라우저에만 저장됩니다. 다른 브라우저로 옮기거나 백업하려면 내보내기를 쓰세요. 내보낸 파일에 API 키는 들어가지 않습니다.</p>
      <p class="data-actions">
        <button class="btn" id="export">내보내기</button>
        <label class="btn ghost">가져오기<input type="file" id="import" accept="application/json,.json" hidden></label>
        <button class="link danger" id="wipe">모든 데이터 지우기</button>
      </p>`);

    const form = document.getElementById("settings-form");
    form.onsubmit = (e) => {
      e.preventDefault();
      const dl = parseInt(form.daily_call_limit.value, 10);
      const cl = parseInt(form.community_call_limit.value, 10);
      Store.tx((d) => {
        if (dl > 0) d.setting.daily_call_limit = dl;
        if (cl > 0) d.setting.community_call_limit = cl;
        d.setting.banned_words_extra = form.banned_words_extra.value.trim();
      });
      flash("설정을 저장했습니다.");
      render();
    };
    document.getElementById("export").onclick = () => {
      const blob = new Blob([Store.exportJson()], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `ai-community-${Util.today()}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
    document.getElementById("import").onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      if (Generator.isBusy()) { flash("생성 중인 작업이 끝난 뒤에 가져오세요."); return render(); }
      if (!confirm("가져온 파일로 지금 데이터를 모두 바꿀까요? 지금 있는 커뮤니티는 사라집니다.")) { e.target.value = ""; return; }
      try {
        Store.importJson(await file.text());
        flash("데이터를 가져왔습니다.");
      } catch (ex) {
        flash(ex.message);
      }
      render();
    };
    document.getElementById("wipe").onclick = () => {
      if (Generator.isBusy()) { flash("생성 중인 작업이 끝난 뒤에 지우세요."); return render(); }
      if (!confirm("이 브라우저에 저장된 커뮤니티, 설정, API 키를 모두 지울까요? 되돌릴 수 없습니다.")) return;
      Store.clearAll();
      flash("모든 데이터를 지웠습니다.");
      go("#/");
    };
  }

  // ---------- 공유
  async function copyText(text, input) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) { // http 같은 안전하지 않은 주소에서는 clipboard API가 막힌다
      input.select();
      return document.execCommand && document.execCommand("copy");
    }
  }

  function download(name, text, type) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  async function viewShare(cid) {
    const d = Store.read();
    const com = Store.find(d, "community", cid);
    if (!com) return notFound();
    setTitle("공유하기");
    const myPosts = d.post.filter((p) => p.community_id === cid && p.is_user).length;
    show(`
      <p><a href="#/c/${cid}">← ${esc(com.name || com.topic)}</a></p>
      <h1>공유하기</h1>
      <p class="muted">아래 링크를 보내면 받은 사람이 이 커뮤니티를 그대로 둘러볼 수 있습니다.
        링크 안에 글과 댓글이 통째로 들어 있어 서버 없이 전달되며, 받은 사람 브라우저에 사본이 저장됩니다.
        보낸 뒤에 이 커뮤니티를 바꿔도 받은 쪽에는 반영되지 않습니다.</p>
      <p id="share-wait" class="muted">공유 링크를 만드는 중…</p>
      <div id="share-box" class="form" hidden>
        <label>공유 링크 <input id="share-link" readonly></label>
        <p class="data-actions">
          <button class="btn" id="copy-link">링크 복사</button>
          <button class="btn ghost" id="copy-code">코드만 복사</button>
          <button class="btn ghost" id="save-code">파일로 저장</button>
        </p>
        <p id="share-size" class="muted small"></p>
        ${myPosts ? `<p class="warn">내가 직접 쓴 글 ${myPosts}개도 함께 공유됩니다. 받은 사람에게는 익명 글로 보입니다.</p>` : ""}
        <p class="muted small">링크가 너무 길어 메신저에서 잘린다면 <b>코드만 복사</b>해서 보내거나 <b>파일로 저장</b>해 보내세요.
          받은 사람은 목록 화면의 '공유받은 커뮤니티 열기'에 코드를 붙여넣거나 파일을 올리면 됩니다.</p>
      </div>`);
    let code;
    try {
      code = await Share.encode(cid);
    } catch (e) {
      document.getElementById("share-wait").textContent = e.message;
      return;
    }
    if (!document.getElementById("share-box")) return; // 그새 다른 화면으로 이동함
    const url = Share.link(code);
    const input = document.getElementById("share-link");
    input.value = url;
    document.getElementById("share-wait").hidden = true;
    document.getElementById("share-box").hidden = false;
    const kb = (n) => `${Math.max(1, Math.round(n / 1024))}KB`;
    document.getElementById("share-size").textContent = `링크 길이 ${url.length.toLocaleString()}자(약 ${kb(url.length)}).` +
      (url.length > 8000 ? " 메신저에 따라 긴 링크가 잘릴 수 있습니다." : "");
    const done = (btn, ok) => { const t = btn.textContent; btn.textContent = ok ? "복사했습니다" : "복사하지 못했습니다. 직접 선택해 복사하세요"; setTimeout(() => { btn.textContent = t; }, 2000); };
    document.getElementById("copy-link").onclick = async (e) => done(e.target, await copyText(url, input));
    document.getElementById("copy-code").onclick = async (e) => done(e.target, await copyText(code, input));
    document.getElementById("save-code").onclick = () =>
      download(`공유-${(com.name || com.topic).replace(/[\\/:*?"<>|]/g, "")}.txt`, code, "text/plain");
  }

  /** 공유 코드를 풀어 미리 보여 주고, 저장하면 그 커뮤니티로 간다. */
  async function previewShared(codeOrLink, container) {
    container.innerHTML = '<p class="muted">공유된 커뮤니티를 여는 중…</p>';
    let code, data;
    try {
      code = Share.extractCode(codeOrLink);
      const existing = Share.findImported(code);
      if (existing) {
        flash("이미 받은 커뮤니티라 저장된 것을 엽니다.");
        return redirect(`#/c/${existing.id}`);
      }
      data = await Share.decode(code);
    } catch (e) {
      container.innerHTML = `<div class="flash">${esc(e.message)}</div>`;
      return;
    }
    const posts = data.posts.filter((p) => p.ip).length;
    container.innerHTML = `
      <section class="card wide">
        <h2>${esc(data.name)} <span class="tag">${esc(data.mood)}</span></h2>
        <p class="muted">${esc(data.intro)}</p>
        <p class="muted">주제: ${esc(data.topic)} · 게시판 ${data.boards.filter((b) => b.kind !== "notice").length}개 · 글 ${posts}개 · 댓글 ${data.comments.length}개</p>
        ${data.dropped ? `<p class="muted small">사용할 수 없는 표현이 들어 있는 글·댓글 ${data.dropped}개는 뺐습니다.</p>` : ""}
        <p class="warn">다른 사람이 공유한 내용입니다. 모든 글과 댓글은 AI가 만든 가상의 내용입니다.</p>
        <button class="btn" id="take">둘러보기</button>
        <p class="muted small">누르면 이 브라우저의 내 목록에 사본이 저장됩니다. 필요 없으면 나중에 삭제하세요.</p>
      </section>`;
    container.querySelector("#take").onclick = () => {
      try {
        const cid = Share.save(code, data);
        redirect(`#/c/${cid}`);
      } catch (e) {
        container.insertAdjacentHTML("afterbegin", `<div class="flash">${esc(e.message)}</div>`);
      }
    };
  }

  function viewReceive(code) {
    setTitle("공유받은 커뮤니티");
    show('<h1>공유받은 커뮤니티</h1><div id="shared"></div>');
    previewShared(code, document.getElementById("shared"));
  }

  function viewOpen() {
    setTitle("공유받은 커뮤니티 열기");
    show(`
      <h1>공유받은 커뮤니티 열기</h1>
      <p class="muted">다른 사람에게 받은 공유 링크나 코드를 붙여넣거나, 받은 공유 파일(.txt)을 올리세요.</p>
      <form class="form" id="open-form">
        <label>공유 링크 또는 코드 <textarea name="code" rows="4" placeholder="https://…#/s/c1.… 또는 c1.…"></textarea></label>
        <label>또는 공유 파일 <input type="file" name="file" accept=".txt,text/plain"></label>
        <button class="btn">열기</button>
      </form>
      <div id="shared"></div>`);
    const form = document.getElementById("open-form");
    form.file.onchange = async () => {
      const f = form.file.files[0];
      if (f) form.code.value = (await f.text()).slice(0, 2_100_000);
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      if (!form.code.value.trim()) return formError(form, "공유 링크나 코드를 붙여넣으세요.");
      previewShared(form.code.value, document.getElementById("shared"));
    };
  }

  // ---------- 라우터
  const routes = [
    [/^\/$/, () => viewIndex()],
    [/^\/ai$/, () => viewAi()],
    [/^\/new$/, () => viewNew()],
    [/^\/jobs\/(\d+)$/, (m) => viewJob(+m[1])],
    [/^\/c\/(\d+)$/, (m, q) => viewBoard(+m[1], q)],
    [/^\/c\/(\d+)\/write$/, (m) => viewWrite(+m[1])],
    [/^\/c\/(\d+)\/more$/, (m) => viewMore(+m[1])],
    [/^\/c\/(\d+)\/share$/, (m) => viewShare(+m[1])],
    [/^\/s\/([A-Za-z0-9._-]+)$/, (m) => viewReceive(m[1])],
    [/^\/open$/, () => viewOpen()],
    [/^\/p\/(\d+)$/, (m) => viewPost(+m[1])],
    [/^\/settings$/, () => viewSettings()],
  ];

  function render() {
    timers.forEach(clearTimeout);
    timers = [];
    const raw = location.hash.replace(/^#/, "") || "/";
    const [path, qs] = raw.split("?");
    if (path !== lastPath) window.scrollTo(0, 0);
    lastPath = path;
    try {
      Generator.reapStale();
      for (const [re, view] of routes) {
        const m = re.exec(path);
        if (m) return view(m, new URLSearchParams(qs || ""));
      }
      notFound();
    } catch (e) {
      console.error(e);
      show(`<h1>문제가 생겼습니다</h1><div class="flash">${esc(e.message)}</div><p><a class="btn" href="#/">목록으로</a></p>`);
    }
  }

  window.addEventListener("hashchange", render);
  window.addEventListener("beforeunload", (e) => {
    if (Generator.isBusy()) { e.preventDefault(); e.returnValue = ""; } // 생성 중에 닫으면 멈춘다
  });
  // 다른 탭에서 데이터를 바꾸면 목록 화면을 새로 그린다
  window.addEventListener("storage", (e) => {
    if (e.key === "aic.db.v1" && /^#?\/?$/.test(location.hash)) render();
  });
  render();
  return { render };
})();
