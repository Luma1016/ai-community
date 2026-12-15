/* 설정값, 프롬프트(PromptBuilder), 기본 금칙어, 예시 모드 응답(MockLLM). */
"use strict";

const CONFIG = {
  // mock | anthropic | gemini | openai
  PROVIDERS: ["mock", "anthropic", "gemini", "openai"],
  PROVIDER_LABEL: { mock: "예시 모드", anthropic: "Claude", gemini: "Gemini", openai: "OpenAI·호환 API" },
  DEFAULT_MODEL: { anthropic: "claude-haiku-5-5", gemini: "gemini-3.8-flash" },
  GEMINI_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
  DEFAULT_OPENAI_BASE_URL: "https://api.openai.com/v1",
  LLM_TIMEOUT_MS: 120000,

  // 호출 상한 (설정 화면에서 바꿀 수 있다). 게시글 30개·댓글 메이저면 약 35~45회가 든다.
  DAILY_CALL_LIMIT: 300,
  COMMUNITY_CALL_LIMIT: 60,

  // 생성 규모: 커뮤니티를 만들 때 고른다
  POST_AMOUNTS: { "적게": 10, "적당히": 20, "많이": 30 },
  DEFAULT_POST_AMOUNT: "적당히",
  // 글 하나에 달리는 댓글의 최대치. 글마다 0개~최대치 사이에서 정해진다.
  COMMENT_AMOUNTS: { "미니": 3, "마이너": 6, "메이저": 9 },
  DEFAULT_COMMENT_AMOUNT: "마이너",
  // 글마다 댓글 수 = 최대치 × 아래 비율 중 하나(반올림). 0이 섞여 있어 댓글 없는 글도 생긴다.
  COMMENT_SPREAD: [0, 0.15, 0.3, 0.45, 0.45, 0.6, 0.75, 0.9, 1],
  POSTS_PER_CALL: 5,
  // '추가로 만들기'에서 더할 게시글 수. 0이면 기존 글에 댓글만 더 단다.
  ADD_POST_AMOUNTS: { "없음": 0, "적게": 10, "적당히": 20, "많이": 30 },
  DEFAULT_ADD_POST_AMOUNT: "적게",
  MAX_POSTS_PER_COMMUNITY: 150, // 브라우저 저장 공간을 생각한 커뮤니티 1개당 AI 글 상한

  // 예상 대기시간 계산용: AI 호출 1회에 걸리는 시간(초)의 첫 추정값. 생성이 시작되면 실제 속도로 다시 계산한다.
  SEC_PER_CALL: { mock: 0.1, anthropic: 4, gemini: 5, openai: 4 },
  // 글·댓글 하나를 더 쓸 때마다 늘어나는 시간(초). 댓글이 많을수록 응답이 길어진다.
  SEC_PER_ITEM: { mock: 0, anthropic: 0.4, gemini: 0.4, openai: 0.4 },
  MAX_COMMUNITIES: 30,
  MAX_REGEN: 3, // 금칙어에 걸렸을 때 다시 만드는 최대 횟수
  PAGE_SIZE: 15,

  // 생성하던 탭이 닫혔다고 보는 시간. 백그라운드 탭은 타이머가 1분에 한 번까지 느려질 수 있어 넉넉히 둔다.
  STALE_MS: 3 * 60 * 1000,

  // 분위기 = 수위. 실제 말투 지시는 아래 SPICE_GUIDE, 단계별 금칙어는 BANNED_WORDS_TEXT에 있다.
  MOOD_INFO: {
    "순한맛": "욕설 없이 훈훈하게. 드립도 착하게.",
    "중간맛": "반말·비꼬기·티격태격. 흔한 익명 게시판 수준.",
    "매운맛": "욕설·어그로·키배 난무. 디시보다 한술 더 뜸.",
  },
  DEFAULT_MOOD: "중간맛",
};
CONFIG.MOODS = Object.keys(CONFIG.MOOD_INFO);

/* ------------------------------------------------------------------ 금칙어
 * 한 줄에 하나. 설정 화면에서 추가 금칙어를 더 넣을 수 있다.
 * [공통]은 모든 수위에서 막고, [순한맛,중간맛]처럼 적으면 그 수위에서만 막는다.
 * 예시용 최소 목록이므로 실제 운영 전에 보완해야 한다. */
const BANNED_WORDS_TEXT = `
[공통]
# 광고·불법·성적 표현
섹스
야동
마약
도박
카톡추가
텔레그램문의
# 자해·위협
자살
나가죽어
죽여버
# 특정 집단 비하
병신
ㅂㅅ
ㅄ
장애인새끼
짱깨
쪽바리
똥남아
깜둥이
김치녀
한남충
맘충

[순한맛,중간맛]
시발
씨발
개새끼
좆
죽어

[순한맛]
ㅅㅂ
ㅈㄴ
존나
지랄
닥쳐
꺼져
`;

/* ------------------------------------------------------------------ 프롬프트 */
const Prompts = (() => {
  // 수위와 상관없이 항상 지키는 선
  const SAFETY =
    "수위와 상관없이 반드시 지킬 규칙:\n" +
    "- 성별, 지역, 국적, 인종, 장애, 종교, 성적 지향 같은 집단을 비하하지 않는다(장애를 빗댄 욕 포함).\n" +
    "- 실존 인물, 실제 연예인·정치인, 실제 상호명을 언급하지 않는다.\n" +
    "- 성적인 묘사, 살해·폭행 협박, 자해나 자살을 부추기는 말을 쓰지 않는다.\n" +
    "- 노래 가사, 기사, 책 문장을 인용하지 않는다.\n" +
    "- 개인정보(전화번호, 주소, 계정)를 만들어 내지 않는다.\n" +
    "- 응답은 설명 없이 지정한 JSON 하나만 출력한다.";

  const SPICE_GUIDE = {
    "순한맛":
      "욕설과 비꼬기가 전혀 없는 훈훈한 게시판이다. 서로 공감하고 다정하게 답하며, 드립도 착하고 엉뚱하게 친다. " +
      "의견이 달라도 '저는 이쪽이 좋더라고요' 정도로 부드럽게 말한다. 존댓말과 가벼운 반말을 섞는다.",
    "중간맛":
      "평범한 익명 게시판이다. 반말이 기본이고 ㅋㅋ, ㄹㅇ, ㅇㅈ, 노잼 같은 말을 자연스럽게 쓴다. " +
      "비꼬기, 시큰둥한 반응, 가벼운 태클과 티격태격이 흔하다. " +
      "ㅅㅂ, ㅈㄴ, 지랄 정도의 가벼운 비속어는 가끔 쓰되 심한 욕은 쓰지 않는다.",
    "매운맛":
      "디시인사이드보다 한술 더 뜨는 가장 매운 익명 게시판이다. 전원 반말이고 예의는 없다. " +
      "시발, 존나, 개-, 좆-, 지랄, 닥쳐 같은 욕설을 추임새처럼 거침없이 쓴다. " +
      "제목은 클릭을 부르는 어그로와 극단적인 단정('~하는 놈들 특', '솔직히 ~는 쓰레기 아니냐')으로 뽑는다. " +
      "댓글은 조롱, 비아냥, 뼈 때리는 팩폭, 말꼬리 잡기로 가득하고 별것 아닌 주제로 끝까지 키보드 배틀을 벌인다. " +
      "순화하거나 훈훈하게 마무리하거나 중재하지 않는다. " +
      "공격 대상은 얼굴 모르는 익명 상대의 주장, 취향, 글솜씨, 허세다. 욕만 늘어놓지 말고 읽는 사람이 웃기게 쓴다.",
  };

  const SYSTEM =
    "너는 한국 익명 커뮤니티의 글과 댓글을 만들어 내는 작가다. 실제 인터넷 게시판 말투를 자연스럽게 흉내 낸다.\n" +
    "글쓴이는 전원 익명 'ㅇㅇ'이다. 고정된 인물이나 닉네임은 없고, 글과 댓글 하나하나를 서로 모르는 다른 사람이 썼다고 생각한다. " +
    "그래서 말투, 길이, 의견, 성의가 제각각이어야 한다. 닉네임을 지어내거나 서로를 이름으로 부르지 않는다.\n";

  const spice = (mood) => (mood in SPICE_GUIDE ? mood : "순한맛");
  const system = (mood) => `${SYSTEM}\n수위: ${spice(mood)}\n${SPICE_GUIDE[spice(mood)]}\n\n${SAFETY}`;

  function communityInfo(topic, mood) {
    const user =
      `주제: ${topic}\n\n` +
      "이 주제의 커뮤니티 이름, 한두 문장 소개글, 게시판 3개를 만들어라. 이름과 소개글에도 수위에 맞는 분위기가 드러나야 한다. " +
      "게시판은 자유게시판 성격(kind=free), 질문 성격(kind=question), 후기·경험 성격(kind=review) 각각 하나씩이며 " +
      "주제에 맞는 재미있는 이름을 붙인다.\n" +
      '형식: {"name": "...", "intro": "...", "boards": [{"name": "...", "kind": "free"}, ...]}';
    return [system(mood), user];
  }

  function posts(topic, mood, boardList, count, usedTitles = []) {
    const boards = boardList.map((b) => `${b.name}(${b.kind})`).join(", ");
    const used = usedTitles.map((t) => `- ${t}`).join("\n");
    const user =
      `주제: ${topic}\n게시판: ${boards}\n\n` +
      `서로 다른 익명 ${count}명이 쓴 게시글 ${count}개를 만들어라. 게시판은 골고루.\n` +
      "제목은 커뮤니티 글처럼 짧게, 본문은 1~5문장. 한 줄짜리 뻘글과 긴 글을 섞는다.\n" +
      (used ? `이미 올라온 글과 소재가 겹치지 않게 한다:\n${used}\n` : "") +
      '형식: {"posts": [{"board": "게시판 이름", "title": "...", "body": "..."}, ...]}';
    return [system(mood), user];
  }

  function comments(topic, mood, post, prior, count) {
    const priorTxt = prior.map((c) => `- ㅇㅇ: ${c.body}`).join("\n") || "(아직 없음)";
    const user =
      `주제: ${topic}\n\n` +
      `원글\n제목: ${post.title}\n본문: ${post.body}\n\n` +
      `앞선 댓글:\n${priorTxt}\n\n` +
      `익명들이 단 댓글 ${count}개를 만들어라. 원글이나 앞 댓글에 이어지는 대화여야 하며, ` +
      "일부는 이번에 만드는 댓글 중 앞쪽 댓글에 대한 대댓글로 만든다(reply_to에 이번 목록의 0부터 시작하는 번호, " +
      "자기보다 앞 번호만 가능, 대댓글이 아니면 null). 댓글은 대부분 한두 문장으로 짧게 쓴다.\n" +
      '형식: {"comments": [{"body": "...", "reply_to": null}, ...]}';
    return [system(mood), user];
  }

  return { communityInfo, posts, comments };
})();

/* ------------------------------------------------------------------ 예시 모드 응답 */
const MockLLM = (() => {
  const INTRO = {
    "순한맛": "{t} 이야기라면 뭐든 환영해요. 서로 다정하게 이야기 나눠요.",
    "중간맛": "{t} 얘기하는 곳. 눈팅만 하지 말고 글 좀 써라.",
    "매운맛": "{t}에 인생 건 놈들 집합소. 멘탈 약하면 뒤로가기 눌러라.",
  };
  const BOARDS = {
    "순한맛": ["도란도란", "궁금해요", "따끈한 후기"],
    "중간맛": ["자유수다", "이거 뭐임?", "솔직후기"],
    "매운맛": ["개싸움장", "질문하면 욕먹음", "팩폭후기"],
  };
  const POSTS = {
    "순한맛": [["처음 해 봤는데 정말 좋네요", "괜히 망설였어요. 다들 처음엔 어떠셨나요?"],
      ["초보인데 추천 부탁드려요", "아직 잘 몰라서요. 쉬운 것부터 알려 주시면 감사하겠습니다!"],
      ["오늘의 작은 행복", "별거 아닌데 기분이 좋아져서 글 남겨요."],
      ["의외의 조합 발견했어요", "생각보다 잘 어울려서 깜짝 놀랐어요. 한번 해 보세요."]],
    "중간맛": [["이거 나만 그럼?", "주변에 물어봐도 다 모른다는데 진짜 나만 그런 거임?"],
      ["솔직히 이건 과대평가 아니냐", "남들 다 좋다길래 해봤는데 그냥 그럼. 반박 받음"],
      ["초보인데 추천 좀", "검색해봤는데 다 광고임. 찐으로 하나만 골라줘라"],
      ["방금 겪은 일 ㅋㅋㅋ", "어이가 없어서 글 씀. 길게 쓰기 귀찮으니까 물어보면 알려줌"]],
    "매운맛": [["아직도 이거 빠는 놈들 특", "뇌 빼고 삶. 존나 별로인 거 다 아는데 지들만 모름 ㅋㅋㅋ 반박하면 니가 그 놈임"],
      ["솔직히 이건 쓰레기 아니냐", "시발 돈 아까워서 잠이 안 온다. 좋다는 새끼들 나와서 해명해라"],
      ["여기 수준 왜 이러냐", "눈팅하다 개빡쳐서 글 쓴다. 제대로 아는 놈이 한 명도 없네 ㄹㅇ"],
      ["내가 정답 알려준다 받아적어라", "니들 지금까지 다 잘못하고 있었음. 설명해 줘도 못 알아듣겠지만"]],
  };
  const COMMENTS = {
    "순한맛": ["저도 완전 공감해요!", "좋은 정보 감사합니다 :)", "저는 조금 다르게 생각하지만 일리 있네요",
      "처음엔 다 그래요, 힘내세요!", "오 저도 해 봐야겠어요", "글 읽고 기분 좋아졌어요"],
    "중간맛": ["ㅋㅋㅋㅋ 이거 완전 공감", "이걸 진지하게 고민하는 게 웃김", "근데 그건 좀 아닌 듯?",
      "출처 있음?", "ㄹㅇ 이건 국룰", "ㅇㄱㄹㅇ 반박 불가", "그냥 니 취향인 걸로"],
    "매운맛": ["뭔 개소리를 이렇게 정성스럽게 써놨냐 ㅋㅋㅋ", "응 니 말이 다 틀림", "시발 글 읽은 시간 환불해라",
      "지가 못하는 걸 왜 남 탓하고 지랄", "ㅋㅋㅋㅋ 긁혔네", "이 새끼 말투만 봐도 안 해본 티 남",
      "존나 맞말인데 싸가지가 없네", "닥치고 추천이나 눌러라"],
  };
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  function respond(meta) {
    const topic = meta.topic || "주제";
    const mood = CONFIG.MOODS.includes(meta.mood) ? meta.mood : "순한맛";
    let data = {};
    if (meta.kind === "info") {
      data = {
        name: `${topic} 갤러리`, intro: INTRO[mood].replace("{t}", topic),
        boards: BOARDS[mood].map((n, i) => ({ name: n, kind: ["free", "question", "review"][i] })),
      };
    } else if (meta.kind === "posts") {
      data = { posts: [] };
      for (let i = 0; i < meta.count; i++) {
        const [title, body] = pick(POSTS[mood]);
        data.posts.push({ board: meta.boards[i % meta.boards.length].name, title: `${topic} ${title}`, body });
      }
    } else if (meta.kind === "comments") {
      data = { comments: [] };
      for (let i = 0; i < meta.count; i++) {
        data.comments.push({ body: pick(COMMENTS[mood]), reply_to: i > 0 && Math.random() < 0.35 ? i - 1 : null });
      }
    }
    return "```json\n" + JSON.stringify(data) + "\n```";
  }

  return { respond };
})();
