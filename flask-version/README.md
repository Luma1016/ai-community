# AI 기반 가상 커뮤니티 사이트 (Flask 버전)

> 이 폴더는 예전 Python(Flask) 서버 버전입니다. GitHub Pages에서 동작하는 정적 버전은 저장소 맨 위의 `index.html`과 [README](../README.md)를 보세요.
> 아래 명령은 모두 이 `flask-version` 폴더 안에서 실행합니다.

주제와 수위(순한맛·중간맛·매운맛)를 고르면 AI가 커뮤니티 이름·게시판·익명들의 게시글·댓글을 만들어 주는 웹 서비스입니다.
소프트웨어 요구 분석서(UC-01~UC-08)와 설계서(클래스·순서·상태 다이어그램)를 바탕으로 구현했습니다.
단, 설계서의 가상 회원(Persona)은 쓰지 않습니다. 글쓴이는 모두 `ㅇㅇ(223.38)` 같은 익명이고 IP는 글·댓글마다 무작위로 붙습니다.

## 1. 빠르게 실행하기 (API 키 없이)

```bash
# 1) 가상환경 (선택)
python -m venv .venv
# Windows: .venv\Scripts\activate   /  macOS·Linux: source .venv/bin/activate

# 2) 설치
pip install -r requirements.txt

# 3) 실행
python app.py
```

브라우저에서 http://127.0.0.1:5000 을 엽니다.
기본값은 `LLM_PROVIDER=mock`이라 API 키 없이 예시 데이터로 전체 흐름(커뮤니티 생성 → 글 보기 → 글쓰기 → AI 반응)을 확인할 수 있습니다.
mock 모드의 글은 정해진 문장을 섞어 만들기 때문에 내용이 단조롭습니다.

## 2. 실제 AI 연결하기

사이트 위쪽의 **AI 연결**(`/ai`)에서 AI와 모델을 고르고 API 키를 넣으면 됩니다. 처음 커뮤니티를 만들 때도 이 화면이 먼저 나옵니다.
키는 `community.db`에 암호화 없이 저장되니 이 파일을 공유하지 마세요. 예시 모드로 바꾸면 저장된 키가 지워집니다.
`/ai`에는 로그인이 없으므로, 다른 사람이 접속할 수 있게 배포할 때는 접근을 제한하세요.

화면 대신 파일로 설정하려면 `.env.example`을 `.env`로 복사한 뒤 값을 채웁니다. 화면에서 저장한 값이 있으면 그쪽이 우선합니다.

**Claude(Anthropic) 사용**
```
LLM_PROVIDER=anthropic
LLM_API_KEY=발급받은_키
LLM_MODEL=claude-haiku-5-5
```

**Gemini(Google) 사용** - 무료 등급이 있습니다. 키는 https://aistudio.google.com/apikey 에서 발급합니다.
```
LLM_PROVIDER=gemini
LLM_API_KEY=발급받은_키
LLM_MODEL=gemini-3.8-flash
```
무료 등급은 호출 수 제한이 있어 생성이 느리거나 일부만 만들어질 수 있고, 보낸 내용이 Google 제품 개선에 쓰입니다.

**OpenAI 또는 OpenAI 호환 API 사용**
```
LLM_PROVIDER=openai
LLM_API_KEY=발급받은_키
LLM_MODEL=사용할_모델_이름
# OPENAI_BASE_URL=https://api.openai.com/v1
```

- `.env`와 `community.db`는 GitHub에 올리지 마세요(`.gitignore`에 포함됨).
- 모델 이름은 각 서비스의 최신 문서에서 확인해 넣으세요. 비용이 적은 작은 모델로 시작하는 것을 권합니다.
- 커뮤니티 1개 생성에 API 호출이 약 20~30회 듭니다(상한 40회). 하루 상한은 300회입니다.
- 설정 화면(`/settings`, 기본 비밀번호 `admin1234`)에서 상한과 추가 금칙어를 바꿀 수 있습니다. **`ADMIN_PASSWORD`와 `SECRET_KEY`는 꼭 바꾸세요.**

### 수위

| 수위 | 분위기 |
|---|---|
| 순한맛 | 욕설 없이 훈훈하게 |
| 중간맛 | 반말, 비꼬기, 가벼운 비속어 |
| 매운맛 | 욕설, 어그로, 키보드 배틀 |

말투는 `prompts.py`의 `SPICE_GUIDE`, 막는 단어는 `banned_words.txt`의 `[공통]`, `[순한맛,중간맛]` 같은 구역에서 조절합니다. 집단 비하, 실존 인물, 성적 묘사, 협박은 수위와 상관없이 막습니다.

## 3. 테스트

```bash
python -m pytest -q
```

mock 모드로 전체 흐름, 입력 검사, 금칙어, 호출 상한, 대댓글 1단계 제한, 관리자 로그인, API 응답 처리(네트워크 없이 흉내)를 확인합니다.

## 4. 파일 구성 (설계서 클래스와의 대응)

| 파일 | 설계서 클래스 | 하는 일 |
|---|---|---|
| `app.py` | ApiController | 화면(UI-01~07)과 REST API |
| `generator.py` | CommunityGenerator, ReactionService, GenerationJob | 생성 단계 실행(백그라운드 스레드), 사용자 글 반응 |
| `prompts.py` | PromptBuilder | 단계별 프롬프트, 금지 지시 |
| `llm.py` | LLMClient, ApiLog | API 호출, JSON 추출, 형식 오류 1회 재요청, 429 재시도, 호출 수 기록 |
| `content_filter.py` | ContentFilter | 금칙어 검사(띄어쓰기로 피해 가는 경우 포함) |
| `schema.sql`, `db.py` | 엔티티 클래스 | community, board, post, comment, generation_job, api_log, setting |
| `templates/`, `static/` | 화면 | 게시판형 UI, 스마트폰 화면 대응 |
| `banned_words.txt` | | 기본 금칙어(예시용 최소 목록, 보완 필요) |

## 5. 화면과 API

| 경로 | 내용 |
|---|---|
| `/` | 커뮤니티 목록(첫 방문 시 가상 커뮤니티 안내) |
| `/ai` | AI 종류·모델·API 키 설정(저장할 때 연결 확인) |
| `/new` | 주제·수위 입력 |
| `/jobs/<id>` | 생성 진행 상황(2초마다 갱신) |
| `/c/<id>` | 게시판 목록(인기글 표시, 게시판 탭, 페이지) |
| `/p/<id>` | 글 보기(댓글·대댓글, 조회 수 +1) |
| `/c/<id>/write` | 글쓰기 → 익명 2~3명이 댓글 |
| `/settings` | 관리자 설정 |

REST API: `GET/POST /api/communities`, `GET /api/jobs/<id>`, `GET/POST /api/communities/<id>/posts`, `GET /api/posts/<id>`, `GET/PUT /api/settings`

## 6. 다음에 손볼 것

- 실제 API로 몇 번 생성해 보고 `prompts.py`의 프롬프트(말투·분위기)를 다듬기
- `banned_words.txt` 보완, 필요하면 API가 제공하는 안전 기능(moderation) 추가
- 배포 시 `python app.py` 대신 `gunicorn` 등 운영용 서버 사용
- 향후 확장: 실제 사용자 여러 명 참여, 이미지 게시글, 새 글 자동 갱신
