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
_MAD = re.compile(
    r"\b(?:wtf|ffs|fuck\w*|shit\w*|damn(?:it)?|goddamn\w*|bullshit|crap|stupid|useless|idiot\w*|dumbass|garbage|pathetic"
    r"|ridiculous|unbelievable|smh|ugh+|argh+)\b"
    r"|what the (?:hell|heck|fuck)|the fuck|what (?:are|r) (?:you|u) doing|what(?:'s| is) wrong with (?:you|u)"
    r"|are (?:you|u) (?:kidding|serious|dumb|stupid|blind)|i (?:already )?(?:told|asked) (?:you|u)|how many times"
    r"|that(?:'s| is) not what i (?:asked|said|wanted)|why (?:did|would|are) (?:you|u)|you broke|stop (?:it|doing)"
    r"|for the love of|jesus christ|are you even listening|\bno+\s+no+\b|come on+\b",
    re.IGNORECASE,
)
_THANKS = re.compile(
    r"\bthank(?:s| you|ya| u)\b|\bthanku\b|\bthx\b|\bty\b|\bty(?:sm|vm)\b|\bmany thanks\b|\bmuch appreciated\b"
    r"|\bappreciate (?:it|you|that|this)\b|\bappreciate\b|\bcheers\b|\bgrateful\b|\blife ?saver\b|\bbless (?:you|u)\b"
    r"|\bthis is (?:awesome|amazing|beautiful|incredible|perfect|fire)\b|\bthat(?:'s| is) (?:awesome|amazing|perfect)\b"
    r"|\byou(?:'re| are) (?:the man|a lifesaver|a legend)\b",
    re.IGNORECASE,
)
_PLEASE = re.compile(r"\bplease\b|\bpls\b|\bplz\b", re.IGNORECASE)
_LOVE = re.compile(
    r"\blove (?:you|it|this)\b|\byou(?:'re| are) (?:the best|amazing|awesome|a legend)\b|\byou rock\b"
    r"|\b(?:good|great|nice) (?:job|work)\b|\bwell done\b|\bperfect\b|\blegend\b|\bgoat\b|\bnailed it\b",
    re.IGNORECASE,
)
_SORRY = re.compile(r"\bsorry\b|\bmy bad\b|\bapologi[sz]e\b", re.IGNORECASE)
_HERMES = re.compile(r"\bhermes\b", re.IGNORECASE)
_KEEP_GOING = re.compile(
    r"^\s*(?:continue|keep going|go on|go ahead|proceed|carry on|do it|ship it)\b", re.IGNORECASE
)
_EMOJI = re.compile("[\U0001F300-\U0001FAFF☀-➿\U0001F1E6-\U0001F1FF]")
_CAPS_WORD = re.compile(r"\b[A-Z]{3,}\b")
_LETTERS = re.compile(r"[A-Za-z]")

ARCHETYPES = {
    "night": ("The Night Courier", "Most of your best work happened while the world slept.", "teal"),
    "dawn": ("The Dawn Runner", "You and Hermes were up before the sun, every time.", "ember"),
    "shipper": ("The Deliverer", "Messenger of the gods, and of your main branch.", "neon"),
    "conductor": ("The Conductor", "You ran a whole pantheon of agents in parallel.", "blue"),
    "polyglot": ("The Interpreter", "You spoke to more minds than most people know exist.", "rose"),
    "marathoner": ("The Marathoner", "Day after day after day. Hermes could set a clock by you.", "verdant"),
    "inventor": ("The Inventor", "Every tool on the belt, used and then some.", "neon"),
    "diplomat": ("The Herald", "The politest operator on Olympus. Hermes noticed.", "nous"),
    "storm": ("The Storm", "You raised your voice. Hermes kept shipping anyway.", "ember"),
    "seeker": ("The Seeker", "Question after question. Curiosity was your engine.", "blue"),
    "orator": ("The Orator", "You wrote whole books worth of prompts this year.", "mono"),
    "teacher": ("The Teacher", "You taught Hermes skills it will keep for good.", "teal"),
}
ASCENT_TIERS = (
    (0, "Mortal"),
    (10, "Initiate"),
    (25, "Adept"),
    (40, "Hero"),
    (55, "Demigod"),
    (70, "Olympian"),
    (85, "Messenger of the Gods"),
)
COLORWAYS = ("blue", "teal", "ember", "rose", "neon", "verdant", "marble", "nous", "mono", "wing")


def _year_bounds(year: int) -> tuple[float, float]:
    return datetime(year, 1, 1).timestamp(), datetime(year + 1, 1, 1).timestamp()


def _seconds(raw: Any) -> Optional[float]:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    return board._normalize_unix_seconds(raw)


def _range_sql(column: str) -> str:
    return f"(({column} >= ? AND {column} < ?) OR ({column} >= ? AND {column} < ?))"


def _range_params(start: float, end: float) -> tuple[float, float, float, float]:
    return start, end, start * 1000, end * 1000


def _tool_calls(raw: Any) -> list[tuple[str, Any]]:
    if not raw or not isinstance(raw, str):
        return []
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return []
    if isinstance(parsed, dict):
        parsed = [parsed]
    if not isinstance(parsed, list):
        return []
    calls: list[tuple[str, Any]] = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        function = item.get("function") if isinstance(item.get("function"), dict) else item
        name = function.get("name")
        if not isinstance(name, str) or not name:
            continue
        arguments = function.get("arguments", function.get("input"))
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments)
            except (TypeError, ValueError):
                arguments = {"command": arguments}
        calls.append((name, arguments))
    return calls


def _command_text(arguments: Any) -> str:
    if isinstance(arguments, dict):
        for key in ("command", "cmd", "script", "input"):
            value = arguments.get(key)
            if isinstance(value, str):
                return value
            if isinstance(value, list):
                return " ".join(str(part) for part in value)
    if isinstance(arguments, str):
        return arguments
    return ""


_REPEATS = re.compile(r"(\w)\1{2,}")
_MASKS = (
    (re.compile(r"fuck", re.IGNORECASE), "f**k"),
    (re.compile(r"shit", re.IGNORECASE), "sh*t"),
    (re.compile(r"\bdamn", re.IGNORECASE), "d*mn"),
    (re.compile(r"dumbass", re.IGNORECASE), "dumb*ss"),
)


def _phrase(match: Optional[re.Match]) -> Optional[str]:
    if not match:
        return None
    text = _REPEATS.sub(r"\1\1", " ".join(match.group(0).lower().split()))
    for pattern, masked in _MASKS:
        text = pattern.sub(masked, text)
    return text


def _top_phrase(counts: Counter[str]) -> Optional[str]:
    if not counts:
        return None
    return sorted(counts.items(), key=lambda item: (-item[1], item[0]))[0][0]


def _is_mad(text: str) -> bool:
    if _MAD.search(text):
        return True
    letters = _LETTERS.findall(text)
    if len(letters) >= 8 and sum(1 for ch in letters if ch.isupper()) / len(letters) > 0.8:
        return len(_CAPS_WORD.findall(text)) >= 2
    return text.count("!") >= 3 and "?" in text


def _project_name(raw: Any) -> Optional[str]:
    if not isinstance(raw, str) or not raw.strip():
        return None
    name = Path(raw.strip().rstrip("/\\")).name
    return name or None


def _duration_label(seconds: float) -> str:
    return board._duration_label(seconds)


