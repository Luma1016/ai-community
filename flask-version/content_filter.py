"""ContentFilter: 금칙어 검사 (요구 분석서 UC-06). 수위(분위기)마다 막는 단어가 다르다."""
import os
import re

import config
import db

DEFAULT_FILE = os.path.join(config.BASE_DIR, "banned_words.txt")


def _load_words(mood=None):
    """mood에서 막을 단어. mood가 없거나 모르는 값이면 가장 엄격하게 전부 막는다."""
    strict = mood not in config.MOODS
    words = set()
    if os.path.exists(DEFAULT_FILE):
        applies = True
        with open(DEFAULT_FILE, encoding="utf-8-sig") as f:
            for line in f:
                w = line.strip()
                if not w or w.startswith("#"):
                    continue
                if w.startswith("[") and w.endswith("]"):
                    names = [n.strip() for n in w[1:-1].split(",")]
                    applies = strict or "공통" in names or mood in names
                elif applies:
                    words.add(w)
    extra = db.get_setting("banned_words_extra", "") or ""
    words.update(w.strip() for w in extra.split(",") if w.strip())
    return words


def _normalize(text):
    # 띄어쓰기·특수문자로 금칙어를 피해 가는 경우를 줄이기 위해 제거 후 비교
    return re.sub(r"[\s\W_]+", "", text or "").lower()


def find_banned(text, mood=None):
    """걸린 금칙어 목록을 돌려준다. 빈 목록이면 통과."""
    norm = _normalize(text)
    return [w for w in _load_words(mood) if _normalize(w) and _normalize(w) in norm]


def is_clean(*texts, mood=None):
    return not any(find_banned(t, mood) for t in texts)
