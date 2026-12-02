from __future__ import annotations

import hashlib
import json
import math
import re
import socket
from collections import Counter, defaultdict
from contextlib import closing
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Iterable, Optional

try:
    from . import activity_board as board
except ImportError:
    import activity_board as board

MONTHS = (
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
)
WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
WORDS_PER_NOVEL = 47_000
FIRST_YEAR = 2026
MACHINE_KIND = "hermes-wrapped-machine"
MACHINE_VERSION = 1
MACHINE_FILE_LIMIT = 512_000
MACHINE_LIMIT = 12
_MACHINE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$")
_MACHINE_COUNTS = (
    "messages", "user_messages", "assistant_messages", "sessions", "words", "longest_message", "questions",
    "commands", "rewinds", "subagent_sessions", "previous_messages",
)
_MACHINE_TABLES = {"tools": 80, "shipping": 20, "mood": 20, "emoji": 24, "platforms": 20}
WORD_CAP_PER_MESSAGE = 2_000
STRETCH_GAP_SECONDS = board.STRETCH_GAP_SECONDS
SHELL_TOOLS = frozenset({"terminal", "bash", "shell", "run_command", "execute_command", "process"})
SEARCH_TOOLS = frozenset({"web_search", "x_search", "web_extract", "session_search", "search"})

_GIT = r"\bgit\s+(?:-[Cc]\s+\S+\s+|-{1,2}\S+\s+)*"
_PATTERNS = {
    "pushes": re.compile(_GIT + r"push\b"),
    "commits": re.compile(_GIT + r"commit\b"),
    "prs": re.compile(r"\bgh\s+pr\s+create\b"),
    "merges": re.compile(r"\bgh\s+pr\s+merge\b|" + _GIT + r"merge\b"),
    "tests": re.compile(
        r"\b(?:pytest|vitest|jest|unittest)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b"
        r"|\b(?:cargo|go|deno|mix)\s+test\b"
    ),
    "installs": re.compile(
        r"\b(?:pip3?|uv\s+pip|npm|pnpm|yarn|bun|brew|apt|apt-get|gem|cargo)\s+(?:install|add|i)\b|\buv\s+add\b"
    ),
    "rm_rf": re.compile(r"\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\b"),
    "sudo": re.compile(r"(?:^|[;&|]\s*|\s)sudo\s"),
    "docker": re.compile(r"\bdocker(?:-compose)?\s"),
}
