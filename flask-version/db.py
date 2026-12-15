"""SQLite 연결과 작은 도우미 함수들. 스레드마다 새 연결을 연다."""
import os
import random
import sqlite3
from contextlib import contextmanager

import config


def connect():
    conn = sqlite3.connect(config.DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    return conn


@contextmanager
def session():
    conn = connect()
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db():
    with open(os.path.join(config.BASE_DIR, "schema.sql"), encoding="utf-8") as f:
        sql = f.read()
    with session() as c:
        c.executescript(sql)
        _migrate(c)


def _migrate(c):
    """가상 회원(persona)을 쓰던 예전 DB를 익명 방식으로 바꾼다."""
    for table in ("post", "comment"):
        cols = {r["name"] for r in c.execute(f"PRAGMA table_info({table})")}
        if "anon_ip" in cols:
            continue
        c.execute(f"ALTER TABLE {table} ADD COLUMN anon_ip TEXT")
        if "persona_id" in cols:
            for r in c.execute(f"SELECT id FROM {table} WHERE persona_id IS NOT NULL").fetchall():
                c.execute(f"UPDATE {table} SET anon_ip=? WHERE id=?", (random_ip(), r["id"]))


# 통신사 IP는 수많은 사람이 함께 쓰므로, 같은 IP가 보여도 같은 사람인지 알 수 없다.
MOBILE_IPS = ["223.38", "223.39", "211.234", "118.235", "106.101", "39.7", "175.223"]


def random_ip():
    """익명 작성자에게 붙일 IP 앞 두 자리. 글·댓글마다 새로 뽑는다."""
    if random.random() < 0.5:
        return random.choice(MOBILE_IPS)
    return f"{random.choice([1, 14, 58, 59, 61, 110, 112, 121, 125, 180, 210, 218, 220, 221, 222])}.{random.randint(0, 255)}"


def get_setting(key, default=None):
    with session() as c:
        row = c.execute("SELECT value FROM setting WHERE key=?", (key,)).fetchone()
    return row["value"] if row else default


def set_setting(key, value):
    with session() as c:
        c.execute("INSERT INTO setting(key, value) VALUES(?, ?) "
                  "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, str(value)))
