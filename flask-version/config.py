"""환경 설정. 값은 환경변수(.env)로 바꿀 수 있다."""
import os

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _load_dotenv():
    """python-dotenv 없이 .env 파일을 읽는다(KEY=VALUE 형식)."""
    path = os.path.join(BASE_DIR, ".env")
    if not os.path.exists(path):
        return
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


_load_dotenv()

# mock | anthropic | gemini | openai
# 아래 LLM_* 값은 기본값이다. 'AI 연결' 화면(/ai)에서 저장한 설정이 있으면 그쪽이 우선한다.
PROVIDERS = ("mock", "anthropic", "gemini", "openai")
DEFAULT_ANTHROPIC_MODEL = "claude-haiku-5-5"
DEFAULT_GEMINI_MODEL = "gemini-3.8-flash"
GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai"
DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1"
LLM_PROVIDER = os.environ.get("LLM_PROVIDER", "mock").lower()
LLM_API_KEY = os.environ.get("LLM_API_KEY", "")
LLM_MODEL = os.environ.get("LLM_MODEL", "")
OPENAI_BASE_URL = os.environ.get("OPENAI_BASE_URL", DEFAULT_OPENAI_BASE_URL)
LLM_TIMEOUT = int(os.environ.get("LLM_TIMEOUT", "120"))

DB_PATH = os.environ.get("DB_PATH", os.path.join(BASE_DIR, "community.db"))
SECRET_KEY = os.environ.get("SECRET_KEY", "change-me")
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "admin1234")

# 호출 상한 (요구 분석서 2.1.3)
DAILY_CALL_LIMIT = int(os.environ.get("DAILY_CALL_LIMIT", "300"))
COMMUNITY_CALL_LIMIT = int(os.environ.get("COMMUNITY_CALL_LIMIT", "40"))

# 생성 규모 (요구 분석서 1.2)
POST_COUNT = int(os.environ.get("POST_COUNT", "20"))
POSTS_PER_CALL = 5
MAX_COMMENTS = 8
MAX_COMMUNITIES = 30
MAX_REGEN = 3  # 금칙어에 걸렸을 때 다시 만드는 최대 횟수

# 분위기 = 수위. 실제 말투 지시는 prompts.py, 단계별 금칙어는 banned_words.txt에 있다.
MOOD_INFO = {
    "순한맛": "욕설 없이 훈훈하게. 드립도 착하게.",
    "중간맛": "반말·비꼬기·티격태격. 흔한 익명 게시판 수준.",
    "매운맛": "욕설·어그로·키배 난무. 디시보다 한술 더 뜸.",
}
MOODS = list(MOOD_INFO)
DEFAULT_MOOD = "중간맛"
