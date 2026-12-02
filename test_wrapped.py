from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from datetime import date, datetime
from pathlib import Path

import activity_board
import wrapped
from wrapped import wrapped as recap

_SCHEMA_SQL = """
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, source TEXT, model TEXT, billing_provider TEXT,
  parent_session_id TEXT, started_at REAL, title TEXT,
  input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
  reasoning_tokens INTEGER DEFAULT 0, git_repo_root TEXT, rewind_count INTEGER DEFAULT 0
);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT,
  tool_calls TEXT, tool_name TEXT, timestamp REAL, _compressed_summary INTEGER DEFAULT 0
);
CREATE TABLE session_model_usage (
  session_id TEXT, model TEXT, billing_provider TEXT,
  input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
  cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
  reasoning_tokens INTEGER DEFAULT 0
);
"""


def _call(name: str, **arguments) -> dict:
    return {"id": f"call_{name}", "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}


class _Store:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.conn = sqlite3.connect(path)
        self.conn.executescript(_SCHEMA_SQL)

    def session(self, sid: str, *, source: str = "desktop", model: str = "hermes-4", tokens: int = 0,
                parent: str | None = None, repo: str | None = None, rewinds: int = 0, title: str | None = None) -> None:
        self.conn.execute(
            """INSERT INTO sessions (id, source, model, billing_provider, parent_session_id, started_at, title,
                                     input_tokens, git_repo_root, rewind_count)
               VALUES (?, ?, ?, 'nous', ?, ?, ?, ?, ?, ?)""",
            (sid, source, model, parent, datetime(2026, 1, 1).timestamp(), title or sid, tokens, repo, rewinds),
        )

    def say(self, sid: str, when: datetime, text: str, role: str = "user") -> None:
        self.conn.execute(
            "INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)",
            (sid, role, text, when.timestamp()),
        )

    def act(self, sid: str, when: datetime, *calls: dict) -> None:
        self.conn.execute(
            "INSERT INTO messages (session_id, role, content, tool_calls, timestamp) VALUES (?, 'assistant', '', ?, ?)",
            (sid, json.dumps(list(calls)), when.timestamp()),
        )

    def tool(self, sid: str, when: datetime, name: str) -> None:
        self.conn.execute(
            "INSERT INTO messages (session_id, role, content, tool_name, timestamp) VALUES (?, 'tool', 'ok', ?, ?)",
            (sid, name, when.timestamp()),
        )

    def usage(self, sid: str, model: str, tokens: int) -> None:
        self.conn.execute(
            "INSERT INTO session_model_usage (session_id, model, billing_provider, input_tokens) VALUES (?, ?, 'nous', ?)",
            (sid, model, tokens),
        )

    def close(self) -> None:
        self.conn.commit()
        self.conn.close()


