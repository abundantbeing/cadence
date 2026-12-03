from __future__ import annotations

import hashlib
import json
import math
import re
import socket
import time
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
MOOD_SAMPLE_CHARS = 4_000
CACHE_KIND = "hermes-wrapped-cache"
CACHE_VERSION = 1
CHECKPOINT_SECONDS = 4.0
TEXT_STEP = 400
_TEXT_COUNTS = ("user_messages", "assistant_messages", "words", "questions", "commands")
_TEXT_TABLES = ("mood", "emoji", "mad_days", "tools", "shipping")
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
_UPPER = re.compile(r"[A-Z]")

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


def _is_mad(text: str, match: Optional[re.Match] = None) -> bool:
    if match is not None:
        return True
    letters = len(_LETTERS.findall(text))
    if letters >= 8 and len(_UPPER.findall(text)) / letters > 0.8:
        return len(_CAPS_WORD.findall(text)) >= 2
    return text.count("!") >= 3 and "?" in text


def _project_name(raw: Any) -> Optional[str]:
    if not isinstance(raw, str) or not raw.strip():
        return None
    name = Path(raw.strip().rstrip("/\\")).name
    return name or None


def _duration_label(seconds: float) -> str:
    return board._duration_label(seconds)


class _Tally:
    def __init__(self, year: int) -> None:
        self.year = year
        self.start = date(year, 1, 1)
        span = (date(year + 1, 1, 1) - self.start).days
        self.daily = [0] * span
        self.hourly = [0] * 24
        self.weekday = [0] * 7
        self.monthly = [0] * 12
        self.streak_days: set[str] = set()
        self.messages = 0
        self.user_messages = 0
        self.assistant_messages = 0
        self.sessions: set[str] = set()
        self.session_messages: Counter[str] = Counter()
        self.session_info: dict[str, dict[str, Any]] = {}
        self.tokens = 0.0
        self.models: Counter[tuple[str, str]] = Counter()
        self.tools: Counter[str] = Counter()
        self.shipping: Counter[str] = Counter()
        self.commands = 0
        self.mood: Counter[str] = Counter()
        self.emoji: Counter[str] = Counter()
        self.mad_days: Counter[str] = Counter()
        self.phrases: dict[str, Counter[str]] = {"mad": Counter(), "thanks": Counter()}
        self.words = 0
        self.longest_message = 0
        self.questions = 0
        self.projects: dict[str, Counter[str]] = defaultdict(Counter)
        self.platforms: Counter[str] = Counter()
        self.rewinds = 0
        self.subagent_sessions = 0
        self.stretch: Optional[dict[str, Any]] = None
        self.busiest: Optional[dict[str, Any]] = None
        self.first: Optional[tuple[float, str]] = None
        self.last: Optional[tuple[float, str]] = None
        self.previous_messages = 0
        self.profiles: list[str] = []
        self.agents: list[dict[str, Any]] = []
        self.store_days: set[str] = set()
        self.extra_sessions = 0
        self.machines: list[dict[str, Any]] = []
        self.machines_skipped: list[dict[str, str]] = []
        self.progress = 1.0


def _personal_sessions(conn, cols: set[str]) -> dict[str, dict[str, Any]]:
    wanted = (
        "id", "source", "parent_session_id", "title", "model", "billing_provider",
        "git_repo_root", "cwd", "rewind_count",
    )
    select = ", ".join(name if name in cols else f"NULL AS {name}" for name in wanted)
    tokens = board._token_sql(cols)
    rows = conn.execute(f"SELECT {select}, ({tokens}) AS tokens FROM sessions").fetchall()
    by_id = {row["id"]: dict(row) for row in rows}
    personal: dict[str, dict[str, Any]] = {}
    for sid, row in by_id.items():
        source = row["source"] or ""
        parent = by_id.get(row["parent_session_id"]) if row["parent_session_id"] else None
        if source in board.EXCLUDED_SOURCES:
            continue
        if parent is not None and (parent["source"] or "") in board.EXCLUDED_SOURCES:
            continue
        personal[sid] = row
    return personal


def _usage(conn, usage_cols: set[str]) -> dict[str, list[tuple[str, str, float]]]:
    if not {"session_id", "model"} <= usage_cols:
        return {}
    tokens = board._token_sql(usage_cols)
    provider = "billing_provider" if "billing_provider" in usage_cols else "''"
    found: dict[str, list[tuple[str, str, float]]] = defaultdict(list)
    for row in conn.execute(
        f"SELECT session_id, model, {provider} AS provider, ({tokens}) AS tokens FROM session_model_usage"
    ):
        if row["model"]:
            found[row["session_id"]].append((row["model"], row["provider"] or "", float(row["tokens"] or 0)))
    return found


class _Clock:
    def __init__(self, budget: Optional[float]) -> None:
        self.deadline = None if budget is None else time.monotonic() + max(float(budget), 1.0)

    def out(self) -> bool:
        return self.deadline is not None and time.monotonic() >= self.deadline


def cache_dir() -> Optional[Path]:
    try:
        return board.db_path().parent / "cadence" / "wrapped-cache"
    except Exception:
        return None


def _cache_file(folder: Path, path: Path, year: int) -> Path:
    key = hashlib.sha1(f"{path.resolve()}|{year}".encode("utf-8")).hexdigest()[:20]
    return folder / f"{key}.json"


def _blank_state(path: Path, year: int) -> dict[str, Any]:
    return {
        "kind": CACHE_KIND, "version": CACHE_VERSION, "path": str(path.resolve()), "year": year,
        "start": None, "rowid": 0, "calls": 0, "longest": 0, "summaries": [],
        "phrases": {"mad": {}, "thanks": {}},
        **{key: 0 for key in _TEXT_COUNTS}, **{key: {} for key in _TEXT_TABLES},
    }


def _load_state(folder: Optional[Path], path: Path, year: int, top: int) -> dict[str, Any]:
    blank = _blank_state(path, year)
    if folder is None:
        return blank
    try:
        state = json.loads(_cache_file(folder, path, year).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return blank
    if (
        not isinstance(state, dict) or state.get("kind") != CACHE_KIND or state.get("version") != CACHE_VERSION
        or state.get("path") != blank["path"] or state.get("year") != year
        or not isinstance(state.get("rowid"), int) or state["rowid"] > top
    ):
        return blank
    return state


def _save_state(folder: Optional[Path], path: Path, year: int, state: dict[str, Any]) -> None:
    if folder is None:
        return
    target = _cache_file(folder, path, year)
    try:
        folder.mkdir(parents=True, exist_ok=True)
        scratch = target.with_suffix(".tmp")
        scratch.write_text(json.dumps(state, separators=(",", ":")), encoding="utf-8")
        scratch.replace(target)
    except OSError:
        pass


def _part_from(state: dict[str, Any], year: int) -> _Tally:
    part = _Tally(year)
    for key in _TEXT_COUNTS:
        setattr(part, key, int(state.get(key) or 0))
    part.longest_message = int(state.get("longest") or 0)
    for key in _TEXT_TABLES:
        getattr(part, key).update(state.get(key) or {})
    for key in ("mad", "thanks"):
        part.phrases[key].update((state.get("phrases") or {}).get(key) or {})
    return part


def _part_into(state: dict[str, Any], part: _Tally) -> None:
    for key in _TEXT_COUNTS:
        state[key] = getattr(part, key)
    state["longest"] = part.longest_message
    for key in _TEXT_TABLES:
        state[key] = dict(getattr(part, key))
    state["phrases"] = {key: dict(part.phrases[key]) for key in ("mad", "thanks")}


def _merge_text(tally: _Tally, part: _Tally) -> None:
    for key in _TEXT_COUNTS:
        setattr(tally, key, getattr(tally, key) + getattr(part, key))
    tally.longest_message = max(tally.longest_message, part.longest_message)
    for key in _TEXT_TABLES:
        getattr(tally, key).update(getattr(part, key))
    for key in ("mad", "thanks"):
        tally.phrases[key].update(part.phrases[key])


def _timeline_index(conn) -> Optional[str]:
    try:
        for row in conn.execute("PRAGMA index_list(messages)"):
            name = row[1]
            if len(row) > 4 and row[4]:
                continue
            columns = [info[2] for info in conn.execute(f"PRAGMA index_info({json.dumps(name)})")]
            if columns[:2] == ["session_id", "timestamp"]:
                return name
    except Exception:
        return None
    return None


def _read_text(conn, tally: _Tally, path: Path, message_cols: set[str], personal, clock: _Clock,
               folder: Optional[Path], timeline: str) -> tuple[dict[str, Any], float]:
    start, end = _year_bounds(tally.year)
    top = conn.execute("SELECT COALESCE(MAX(rowid), 0) FROM messages").fetchone()[0]
    state = _load_state(folder, path, tally.year, top)
    if state["start"] is None:
        first = conn.execute(
            f"SELECT MIN(rowid) FROM messages {timeline} WHERE {_range_sql('timestamp')}", _range_params(start, end)
        ).fetchone()[0]
        state["start"] = int(first) if first is not None else top + 1
        state["rowid"] = max(state["rowid"], state["start"] - 1)
    span = max(top - state["start"] + 1, 1)
    if "role" not in message_cols or state["rowid"] >= top:
        state["rowid"] = max(state["rowid"], top)
        _save_state(folder, path, tally.year, state)
        return state, 1.0
    part = _part_from(state, tally.year)
    calls = int(state.get("calls") or 0)
    content = "CASE WHEN role = 'user' THEN content END" if "content" in message_cols else "NULL"
    tool_calls = "CASE WHEN role = 'assistant' THEN tool_calls END" if "tool_calls" in message_cols else "NULL"
    summary = "COALESCE(_compressed_summary, 0)" if "_compressed_summary" in message_cols else "0"
    cursor = conn.execute(
        f"""SELECT rowid AS rid, session_id, role, {content} AS content, {tool_calls} AS tool_calls,
                   timestamp, {summary} AS summary
            FROM messages
            WHERE rowid > ? AND role IN ('user', 'assistant') AND {_range_sql('timestamp')}
            ORDER BY rowid""",
        (state["rowid"], *_range_params(start, end)),
    )
    saved = time.monotonic()
    done = state["rowid"]
    finished = True
    for count, row in enumerate(cursor, 1):
        done = row["rid"]
        ts = _seconds(row["timestamp"])
        if row["session_id"] in personal and ts is not None and start <= ts < end:
            if row["summary"]:
                state["summaries"].append(done)
            elif row["role"] == "user":
                part.user_messages += 1
                _read_user_text(part, row["content"], datetime.fromtimestamp(ts).date().isoformat())
            else:
                part.assistant_messages += 1
                for name, arguments in _tool_calls(row["tool_calls"]):
                    calls += 1
                    part.tools[name] += 1
                    if name in SHELL_TOOLS:
                        _read_command(part, _command_text(arguments))
        if count % TEXT_STEP == 0:
            if clock.out():
                finished = False
                break
            if time.monotonic() - saved >= CHECKPOINT_SECONDS:
                state["rowid"], state["calls"] = done, calls
                _part_into(state, part)
                _save_state(folder, path, tally.year, state)
                saved = time.monotonic()
    state["rowid"] = done if not finished else max(done, top)
    state["calls"] = calls
    _part_into(state, part)
    _save_state(folder, path, tally.year, state)
    if not finished:
        return state, min((done - state["start"] + 1) / span, 0.99)
    return state, 1.0


def _read_store(tally: _Tally, path: Path, prefix: str, clock: Optional[_Clock] = None,
                folder: Optional[Path] = None) -> float:
    clock = clock if clock is not None and folder is not None else _Clock(None)
    conn = board._connect(path)
    with closing(conn):
        session_cols = board._columns(conn, "sessions")
        message_cols = board._columns(conn, "messages")
        if not {"id", "source"} <= session_cols or not {"session_id", "timestamp"} <= message_cols:
            return 1.0
        personal = _personal_sessions(conn, session_cols)
        index = _timeline_index(conn)
        timeline = f"INDEXED BY {index}" if index else ""
        state, progress = _read_text(conn, tally, path, message_cols, personal, clock, folder, timeline)
        if progress < 1.0:
            return progress
        usage_cols = board._columns(conn, "session_model_usage") if board._table(conn, "session_model_usage") else set()
        usage = _usage(conn, usage_cols)
        start, end = _year_bounds(tally.year)
        prev_start, _prev_end = _year_bounds(tally.year - 1)
        summaries = set(state["summaries"])
        totals = Counter()
        for row in conn.execute("SELECT session_id, COUNT(*) AS n FROM messages GROUP BY session_id"):
            totals[row["session_id"]] = row["n"]
        order = "" if index else "ORDER BY session_id, timestamp"
        cursor = conn.execute(
            f"""SELECT rowid AS rid, session_id, timestamp FROM messages {timeline}
                WHERE {_range_sql('timestamp')} {order}""",
            _range_params(prev_start, end),
        )
        in_year: Counter[str] = Counter()
        current: Optional[str] = None
        cluster_start = cluster_end = None
        for row in cursor:
            sid = row["session_id"]
            info = personal.get(sid)
            if info is None or row["rid"] in summaries:
                continue
            ts = _seconds(row["timestamp"])
            if ts is None or ts >= end:
                continue
            if ts < start:
                if ts >= prev_start:
                    tally.previous_messages += 1
                continue
            if sid != current:
                _close_cluster(tally, current, cluster_start, cluster_end, personal, prefix)
                current, cluster_start, cluster_end = sid, ts, ts
            elif ts - cluster_end > STRETCH_GAP_SECONDS:
                _close_cluster(tally, current, cluster_start, cluster_end, personal, prefix)
                cluster_start = cluster_end = ts
            else:
                cluster_end = ts
            moment = datetime.fromtimestamp(ts)
            day_iso = moment.date().isoformat()
            tally.messages += 1
            in_year[sid] += 1
            tally.daily[(moment.date() - tally.start).days] += 1
            tally.hourly[moment.hour] += 1
            tally.weekday[moment.weekday()] += 1
            tally.monthly[moment.month - 1] += 1
            tally.store_days.add(day_iso)
            if (info["source"] or "") not in board.STREAK_EXCLUDED_SOURCES:
                tally.streak_days.add(day_iso)
            title = info["title"] or ""
            if tally.first is None or ts < tally.first[0]:
                tally.first = (ts, title)
            if tally.last is None or ts > tally.last[0]:
                tally.last = (ts, title)
        _close_cluster(tally, current, cluster_start, cluster_end, personal, prefix)
        _merge_text(tally, _part_from(state, tally.year))
        if not state.get("calls") and "tool_name" in message_cols and "role" in message_cols:
            summary_filter = "AND COALESCE(_compressed_summary, 0) = 0" if "_compressed_summary" in message_cols else ""
            for row in conn.execute(
                f"""SELECT session_id, tool_name, timestamp FROM messages
                    WHERE role = 'tool' AND tool_name IS NOT NULL AND {_range_sql('timestamp')} {summary_filter}""",
                _range_params(start, end),
            ):
                ts = _seconds(row["timestamp"])
                if row["session_id"] in personal and ts is not None and start <= ts < end:
                    tally.tools[row["tool_name"]] += 1
        for sid, count in in_year.items():
            info = personal[sid]
            key = f"{prefix}{sid}"
            tally.sessions.add(key)
            tally.session_messages[key] = count
            fraction = count / max(totals[sid], count, 1)
            session_tokens = float(info["tokens"] or 0)
            tally.tokens += session_tokens * fraction
            parts = usage.get(sid)
            if parts:
                for model, provider, tokens in parts:
                    tally.models[(model, provider)] += tokens * fraction
            elif info["model"]:
                tally.models[(info["model"], info["billing_provider"] or "")] += session_tokens * fraction
            source = info["source"] or "unknown"
            tally.platforms[source] += 1
            if source == "subagent":
                tally.subagent_sessions += 1
            project = _project_name(info["git_repo_root"])
            if project:
                tally.projects[project]["sessions"] += 1
                tally.projects[project]["messages"] += count
            if isinstance(info["rewind_count"], int):
                tally.rewinds += info["rewind_count"]
            if tally.busiest is None or count > tally.busiest["messages"]:
                tally.busiest = {"messages": count, "title": info["title"] or "", "session_id": key}
        return 1.0


def _close_cluster(tally: _Tally, sid, begin, finish, personal, prefix: str) -> None:
    if sid is None or begin is None or finish is None:
        return
    seconds = finish - begin
    if tally.stretch is None or seconds > tally.stretch["seconds"]:
        tally.stretch = {
            "seconds": int(seconds),
            "label": _duration_label(seconds),
            "date": datetime.fromtimestamp(begin).date().isoformat(),
            "title": personal[sid]["title"] or "",
            "session_id": f"{prefix}{sid}",
        }


def _read_user_text(tally: _Tally, text: Any, day_iso: str) -> None:
    if not isinstance(text, str) or not text.strip():
        return
    words = len(text.split())
    tally.words += min(words, WORD_CAP_PER_MESSAGE)
    tally.longest_message = max(tally.longest_message, words)
    if "?" in text:
        tally.questions += 1
    sample = text[:MOOD_SAMPLE_CHARS]
    mad = _MAD.search(sample)
    if _is_mad(sample, mad):
        tally.mood["mad"] += 1
        tally.mad_days[day_iso] += 1
        mad_phrase = _phrase(mad)
        if mad_phrase:
            tally.phrases["mad"][mad_phrase] += 1
    thanks = _THANKS.search(sample)
    if thanks:
        tally.mood["thanks"] += 1
        tally.phrases["thanks"][_phrase(thanks)] += 1
    for key, pattern in (
        ("please", _PLEASE), ("love", _LOVE), ("sorry", _SORRY), ("hermes", _HERMES), ("keep_going", _KEEP_GOING),
    ):
        if pattern.search(sample):
            tally.mood[key] += 1
    tally.emoji.update(_EMOJI.findall(sample))


def _read_command(tally: _Tally, command: str) -> None:
    if not command:
        return
    tally.commands += 1
    for key, pattern in _PATTERNS.items():
        hits = len(pattern.findall(command))
        if hits:
            tally.shipping[key] += hits


def _longest_run(days: Iterable[str]) -> dict[str, Any]:
    best = {"days": 0, "start": None, "end": None}
    run_start = previous = None
    length = 0
    for raw in sorted(days):
        current = date.fromisoformat(raw)
        if previous is not None and current == previous + timedelta(days=1):
            length += 1
        else:
            run_start, length = current, 1
        if length > best["days"]:
            best = {"days": length, "start": run_start.isoformat(), "end": current.isoformat()}
        previous = current
    return best


def _chronotype(hourly: list[int]) -> dict[str, Any]:
    total = sum(hourly) or 1
    buckets = {
        "night": sum(hourly[0:5]),
        "dawn": sum(hourly[5:9]),
        "day": sum(hourly[9:17]),
        "evening": sum(hourly[17:24]),
    }
    labels = {"night": "Night owl", "dawn": "Early bird", "day": "Daylight operator", "evening": "Evening shift"}
    if buckets["night"] / total >= 0.18:
        key = "night"
    elif buckets["dawn"] / total >= 0.18:
        key = "dawn"
    else:
        key = max(("day", "evening"), key=lambda name: buckets[name])
    return {"key": key, "label": labels[key], "share": round(buckets[key] / total, 3)}


def _scaled(value: float, cap: float) -> float:
    if value <= 0:
        return 0.0
    return min(1.0, math.sqrt(value / cap))


def _ascent(tally: _Tally, longest: int) -> dict[str, Any]:
    parts = (
        _scaled(tally.messages, 20_000),
        _scaled(len(tally.streak_days), 300),
        _scaled(sum(tally.tools.values()), 20_000),
        _scaled(tally.tokens, 2_000_000_000),
        _scaled(longest, 120),
    )
    score = round(100 * sum(parts) / len(parts))
    index = 0
    for position, (floor, _name) in enumerate(ASCENT_TIERS):
        if score >= floor:
            index = position
    following = ASCENT_TIERS[index + 1] if index + 1 < len(ASCENT_TIERS) else None
    return {
        "score": score,
        "tier": ASCENT_TIERS[index][1],
        "tier_index": index,
        "tiers": [name for _floor, name in ASCENT_TIERS],
        "next_tier": following[1] if following else None,
        "next_at": following[0] if following else None,
    }


def _archetype(tally: _Tally, longest: int, chronotype: dict[str, Any]) -> dict[str, Any]:
    user = max(tally.user_messages, 1)
    hourly_total = max(sum(tally.hourly), 1)
    agentic = tally.tools.get("delegate_task", 0) + tally.subagent_sessions
    signals = {
        "night": (sum(tally.hourly[0:5]) / hourly_total) / 0.25,
        "dawn": (sum(tally.hourly[5:9]) / hourly_total) / 0.25,
        "shipper": (tally.shipping["pushes"] + tally.shipping["prs"] * 2) / 120,
        "conductor": (agentic / user) / 0.05,
        "polyglot": len({model for model, _provider in tally.models}) / 9,
        "marathoner": longest / 75,
        "inventor": (len(tally.tools) / 16) * min(1.0, sum(tally.tools.values()) / 3_000),
        "diplomat": ((tally.mood["thanks"] + tally.mood["please"]) / user) / 0.35,
        "storm": (tally.mood["mad"] / user) / 0.06,
        "seeker": (tally.questions / user) / 0.6,
        "orator": tally.words / 120_000,
        "teacher": (tally.tools.get("skill_manage", 0) / user) / 0.008,
    }
    if chronotype["key"] != "night":
        signals["night"] *= 0.5
    key = max(signals, key=lambda name: (signals[name], name))
    if signals[key] <= 0:
        key = "seeker"
    name, tagline, colorway = ARCHETYPES[key]
    ranked = sorted(signals.items(), key=lambda item: -item[1])
    return {
        "key": key,
        "name": name,
        "tagline": tagline,
        "colorway": colorway,
        "runners_up": [ARCHETYPES[other][0] for other, value in ranked[1:3] if value > 0],
    }


def _peak(values: list[int]) -> Optional[int]:
    if not any(values):
        return None
    return max(range(len(values)), key=lambda index: (values[index], -index))


def _snapshot(tally: _Tally) -> dict[str, Any]:
    return {
        "messages": tally.messages,
        "sessions": len(tally.sessions) + tally.extra_sessions,
        "tokens": tally.tokens,
        "tool_calls": sum(tally.tools.values()),
        "pushes": tally.shipping["pushes"],
        "commits": tally.shipping["commits"],
        "mad": tally.mood["mad"],
        "models": Counter(tally.models),
    }


def _agent_entry(tally: _Tally, name: str, before: dict[str, Any]) -> dict[str, Any]:
    after = _snapshot(tally)
    models = after["models"]
    models.subtract(before["models"])
    top = max(((tokens, model) for (model, _provider), tokens in models.items() if tokens > 0), default=None)
    return {
        "name": name,
        "messages": after["messages"] - before["messages"],
        "sessions": after["sessions"] - before["sessions"],
        "active_days": len(tally.store_days),
        "tokens": int(after["tokens"] - before["tokens"]),
        "tool_calls": after["tool_calls"] - before["tool_calls"],
        "pushes": after["pushes"] - before["pushes"],
        "commits": after["commits"] - before["commits"],
        "mad": after["mad"] - before["mad"],
        "top_model": top[1] if top else None,
    }


def _collect(
    year: Optional[int],
    path: Optional[Path],
    scope: Optional[str],
    agent: Optional[str],
    stores: Optional[list[tuple[str, Path]]],
    today: date,
    budget: Optional[float] = None,
    cache: Optional[Path] = None,
) -> tuple[_Tally, str, list[tuple[str, Path]]]:
    year = year or today.year
    if year < FIRST_YEAR:
        raise board.ActivityError(f"Hermes Agent arrived in {FIRST_YEAR}, so Wrapped starts there")
    if year > today.year + 1:
        raise board.ActivityError("year is out of range")
    if scope is not None and scope not in board.SCOPES:
        raise board.ActivityError("scope must be 'profile' or 'all'")
    found: list[tuple[str, Path]] = []
    if path is None:
        try:
            found = board.profile_stores(exclude=()) if stores is None else list(stores)
        except Exception:
            found = []
    if path is not None:
        chosen_scope = "profile"
        targets = [("", path)]
    elif agent:
        chosen_scope = "agent"
        targets = [(name, target) for name, target in found if name == agent]
        if not targets:
            raise board.ActivityError(f"no agent profile named {agent!r}")
    elif scope == "profile":
        chosen_scope = "profile"
        targets = [("", board.db_path())]
    else:
        chosen_scope = "all"
        targets = board.profile_stores() if stores is None else stores
        if not targets:
            raise board.ActivityError("no profile session stores found")
    tally = _Tally(year)
    clock = _Clock(budget)
    progress: list[float] = []
    for name, target in targets:
        prefix = f"{name}/" if chosen_scope == "all" else ""
        before = _snapshot(tally)
        tally.store_days = set()
        try:
            progress.append(_read_store(tally, Path(target), prefix, clock, cache))
        except board.ActivityError:
            if chosen_scope != "all":
                raise
            continue
        except Exception:
            if chosen_scope != "all":
                raise board.ActivityError("could not read the session store")
            continue
        if chosen_scope != "profile":
            tally.profiles.append(name)
            tally.agents.append(_agent_entry(tally, name, before))
    if progress and min(progress) < 1.0:
        tally.progress = sum(progress) / len(progress)
    return tally, chosen_scope, found


def wrapped(
    *,
    year: Optional[int] = None,
    path: Optional[Path] = None,
    scope: Optional[str] = None,
    agent: Optional[str] = None,
    stores: Optional[list[tuple[str, Path]]] = None,
    today: Optional[date] = None,
    machines: Optional[Path] = None,
    budget: Optional[float] = None,
    cache: Optional[Path] = None,
) -> dict[str, Any]:
    today = today or date.today()
    if cache is None and path is None:
        cache = cache_dir()
    tally, chosen_scope, found = _collect(year, path, scope, agent, stores, today, budget, cache)
    if tally.progress < 1.0:
        return _pending(tally)
    if chosen_scope == "all" and path is None:
        folder = machines if machines is not None else machines_dir()
        if folder is not None:
            _fold_machines(tally, folder)
    report = _report(tally, today, chosen_scope)
    report["available_agents"] = [name for name, _target in found]
    report["machines"] = tally.machines
    report["machines_skipped"] = tally.machines_skipped
    return report


def machines_dir() -> Optional[Path]:
    try:
        return board.db_path().parent / "cadence" / "wrapped-machines"
    except Exception:
        return None


def machine_id() -> str:
    try:
        home = str(board.db_path().parent.resolve())
    except Exception:
        home = ""
    return hashlib.sha256(f"{socket.gethostname()}|{home}".encode()).hexdigest()[:16]


def _clean_name(raw: Any) -> str:
    name = str(raw or "").strip()
    if not _MACHINE_NAME.match(name):
        raise board.ActivityError("machine names use letters, numbers, spaces, dots, dashes or underscores, up to 40")
    return name


def _pending(tally: _Tally) -> dict[str, Any]:
    return {
        "pending": True,
        "progress": round(min(max(tally.progress, 0.0), 0.99), 3),
        "year": tally.year,
        "plugin_version": board.PLUGIN_VERSION,
    }


def export_machine(
    *,
    year: Optional[int] = None,
    name: Optional[str] = None,
    stores: Optional[list[tuple[str, Path]]] = None,
    today: Optional[date] = None,
    budget: Optional[float] = None,
    cache: Optional[Path] = None,
) -> dict[str, Any]:
    today = today or date.today()
    label = _clean_name(name or socket.gethostname().split(".")[0] or "machine")
    if cache is None and stores is None:
        cache = cache_dir()
    tally, _scope, _found = _collect(year, None, "all", None, stores, today, budget, cache)
    if tally.progress < 1.0:
        return _pending(tally)
    return {
        "kind": MACHINE_KIND,
        "version": MACHINE_VERSION,
        "machine": label,
        "machine_id": machine_id(),
        "year": tally.year,
        "generated_on": today.isoformat(),
        "plugin_version": board.PLUGIN_VERSION,
        "counts": {key: int(_machine_count(tally, key)) for key in _MACHINE_COUNTS},
        "tokens": int(tally.tokens),
        "daily": list(tally.daily),
        "hourly": list(tally.hourly),
        "weekday": list(tally.weekday),
        "monthly": list(tally.monthly),
        "mad_daily": [tally.mad_days.get((tally.start + timedelta(days=index)).isoformat(), 0) for index in range(len(tally.daily))],
        "models": [[model, provider, int(tokens)] for (model, provider), tokens in tally.models.most_common(40)],
        **{field: dict(getattr(tally, field).most_common(limit)) for field, limit in _MACHINE_TABLES.items()},
        "agents": [
            {key: entry[key] for key in ("name", "messages", "sessions", "active_days", "tokens", "tool_calls", "pushes", "commits", "mad", "top_model")}
            for entry in tally.agents
        ],
    }


def _machine_count(tally: _Tally, key: str) -> int:
    if key == "sessions":
        return len(tally.sessions) + tally.extra_sessions
    return getattr(tally, key)


def _whole(value: Any, cap: int = 10**12) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0 or value > cap:
        raise ValueError("bad count")
    return value


def _series(value: Any, length: int) -> list[int]:
    if not isinstance(value, list) or len(value) != length:
        raise ValueError("bad series")
    return [_whole(item) for item in value]


def _table(value: Any, limit: int) -> dict[str, int]:
    if not isinstance(value, dict) or len(value) > limit:
        raise ValueError("bad table")
    return {str(key)[:64]: _whole(count) for key, count in value.items()}


def _parse_machine(payload: Any, year: int) -> dict[str, Any]:
    if not isinstance(payload, dict) or payload.get("kind") != MACHINE_KIND:
        raise ValueError("not a Hermes Wrapped machine file")
    if payload.get("version") != MACHINE_VERSION:
        raise ValueError("made by a different Cadence version")
    if payload.get("year") != year:
        raise ValueError(f"covers {payload.get('year')}, not {year}")
    span = (date(year + 1, 1, 1) - date(year, 1, 1)).days
    counts = payload.get("counts")
    if not isinstance(counts, dict):
        raise ValueError("missing counts")
    models = payload.get("models")
    if not isinstance(models, list) or len(models) > 40:
        raise ValueError("bad models")
    agents = payload.get("agents")
    if not isinstance(agents, list) or len(agents) > 64:
        raise ValueError("bad agents")
    return {
        "machine": _clean_name(payload.get("machine")),
        "machine_id": str(payload.get("machine_id") or "")[:32],
        "generated_on": str(payload.get("generated_on") or "")[:10],
        "counts": {key: _whole(counts.get(key, 0)) for key in _MACHINE_COUNTS},
        "tokens": _whole(payload.get("tokens", 0), 10**15),
        "daily": _series(payload.get("daily"), span),
        "hourly": _series(payload.get("hourly"), 24),
        "weekday": _series(payload.get("weekday"), 7),
        "monthly": _series(payload.get("monthly"), 12),
        "mad_daily": _series(payload.get("mad_daily"), span),
        "models": [(str(model)[:80], str(provider)[:40], _whole(tokens, 10**15)) for model, provider, tokens in models],
        **{field: _table(payload.get(field, {}), limit) for field, limit in _MACHINE_TABLES.items()},
        "agents": [
            {
                "name": re.sub(r"[^A-Za-z0-9._-]+", "-", str(entry.get("name") or ""))[:40] or "default",
                **{key: _whole(entry.get(key, 0), 10**15) for key in ("messages", "sessions", "active_days", "tokens", "tool_calls", "pushes", "commits", "mad")},
                "top_model": str(entry.get("top_model") or "")[:80] or None,
            }
            for entry in agents
            if isinstance(entry, dict)
        ],
    }


def _fold(tally: _Tally, machine: dict[str, Any]) -> None:
    counts = machine["counts"]
    for key in ("messages", "user_messages", "assistant_messages", "words", "questions", "commands", "rewinds", "subagent_sessions", "previous_messages"):
        setattr(tally, key, getattr(tally, key) + counts[key])
    tally.extra_sessions += counts["sessions"]
    tally.longest_message = max(tally.longest_message, counts["longest_message"])
    tally.tokens += machine["tokens"]
    for field in ("hourly", "weekday", "monthly"):
        target = getattr(tally, field)
        for index, value in enumerate(machine[field]):
            target[index] += value
    for index, value in enumerate(machine["daily"]):
        tally.daily[index] += value
        if value:
            tally.streak_days.add((tally.start + timedelta(days=index)).isoformat())
    for index, value in enumerate(machine["mad_daily"]):
        if value:
            tally.mad_days[(tally.start + timedelta(days=index)).isoformat()] += value
    for model, provider, tokens in machine["models"]:
        tally.models[(model, provider)] += tokens
    for field in _MACHINE_TABLES:
        getattr(tally, field).update(machine[field])
    for entry in machine["agents"]:
        tally.agents.append({**entry, "name": f"{entry['name']}@{machine['machine']}"})


def _fold_machines(tally: _Tally, folder: Path) -> None:
    if not folder.is_dir():
        return
    here = machine_id()
    seen: set[str] = set()
    for file in sorted(folder.glob("*.json"))[:MACHINE_LIMIT]:
        try:
            if file.stat().st_size > MACHINE_FILE_LIMIT:
                raise ValueError("file is too large")
            payload = json.loads(file.read_text(encoding="utf-8"))
            if isinstance(payload, dict) and payload.get("kind") == MACHINE_KIND and payload.get("year") != tally.year:
                continue
            machine = _parse_machine(payload, tally.year)
            if machine["machine_id"] and machine["machine_id"] == here:
                raise ValueError("this is this machine")
            if machine["machine"] in seen:
                raise ValueError("another file has this machine name")
        except (OSError, ValueError, TypeError, AttributeError, json.JSONDecodeError) as exc:
            tally.machines_skipped.append({"file": file.name, "reason": str(exc)})
            continue
        seen.add(machine["machine"])
        _fold(tally, machine)
        tally.machines.append({
            "name": machine["machine"],
            "messages": machine["counts"]["messages"],
            "generated_on": machine["generated_on"],
        })


def _machine_file(folder: Path, name: str) -> Path:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", name).strip("-.") or "machine"
    return folder / f"{slug}.json"


def add_machine(payload: Any, *, folder: Optional[Path] = None, today: Optional[date] = None) -> dict[str, Any]:
    folder = folder if folder is not None else machines_dir()
    if folder is None:
        raise board.ActivityError("could not find the Hermes home folder")
    year = payload.get("year") if isinstance(payload, dict) else None
    if not isinstance(year, int):
        raise board.ActivityError("not a Hermes Wrapped machine file")
    try:
        machine = _parse_machine(payload, year)
    except (ValueError, TypeError, AttributeError) as exc:
        raise board.ActivityError(f"could not add that machine: {exc}") from None
    if machine["machine_id"] and machine["machine_id"] == machine_id():
        raise board.ActivityError("that file came from this machine, which is already counted")
    folder.mkdir(parents=True, exist_ok=True)
    target = _machine_file(folder, f"{machine['machine']}-{year}")
    target.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    return {"added": machine["machine"], "year": year, "messages": machine["counts"]["messages"]}


def remove_machine(name: str, *, year: int, folder: Optional[Path] = None) -> dict[str, Any]:
    folder = folder if folder is not None else machines_dir()
    label = _clean_name(name)
    if folder is None:
        raise board.ActivityError("could not find the Hermes home folder")
    target = _machine_file(folder, f"{label}-{year}")
    if not target.is_file():
        raise board.ActivityError(f"no machine named {label!r} for {year}")
    target.unlink()
    return {"removed": label, "year": year}


def _agents(tally: _Tally) -> list[dict[str, Any]]:
    total = tally.messages or 1
    ranked = sorted(tally.agents, key=lambda item: (-item["messages"], item["name"]))
    return [{**item, "share": round(item["messages"] / total, 4)} for item in ranked]


def _report(tally: _Tally, today: date, scope: str) -> dict[str, Any]:
    run = _longest_run(tally.streak_days)
    current = board._streaks(tally.streak_days, today)["current"] if tally.year == today.year else 0
    chronotype = _chronotype(tally.hourly)
    day_index = _peak(tally.daily)
    month_index = _peak(tally.monthly)
    weekday_index = _peak(tally.weekday)
    hour_index = _peak(tally.hourly)
    model_total = sum(tally.models.values()) or 1
    top_models = [
        {"model": model, "provider": provider, "tokens": int(tokens), "share": round(tokens / model_total, 4)}
        for (model, provider), tokens in tally.models.most_common(6)
    ]
    tool_total = sum(tally.tools.values())
    top_projects = sorted(
        ({"name": name, "sessions": stats["sessions"], "messages": stats["messages"]} for name, stats in tally.projects.items()),
        key=lambda item: (-item["messages"], item["name"]),
    )[:5]
    emoji = tally.emoji.most_common(1)
    mad_day = tally.mad_days.most_common(1)
    first = tally.first
    last = tally.last
    return {
        "plugin_version": board.PLUGIN_VERSION,
        "year": tally.year,
        "scope": scope,
        "included_profiles": tally.profiles if scope == "all" else None,
        "agent": tally.profiles[0] if scope == "agent" and tally.profiles else None,
        "agents": _agents(tally),
        "generated_on": today.isoformat(),
        "complete": tally.year < today.year,
        "empty": tally.messages == 0,
        "totals": {
            "messages": tally.messages,
            "user_messages": tally.user_messages,
            "assistant_messages": tally.assistant_messages,
            "sessions": len(tally.sessions) + tally.extra_sessions,
            "active_days": len(tally.streak_days),
            "tokens": int(tally.tokens),
            "tool_calls": tool_total,
            "previous_year_messages": tally.previous_messages,
        },
        "streak": {"longest": run["days"], "start": run["start"], "end": run["end"], "current": current},
        "calendar": {
            "start": tally.start.isoformat(),
            "daily": tally.daily,
            "monthly": tally.monthly,
            "hourly": tally.hourly,
            "weekday": tally.weekday,
        },
        "peaks": {
            "day": None if day_index is None else {
                "date": (tally.start + timedelta(days=day_index)).isoformat(),
                "messages": tally.daily[day_index],
            },
            "month": None if month_index is None else {
                "index": month_index, "name": MONTHS[month_index], "messages": tally.monthly[month_index],
            },
            "weekday": None if weekday_index is None else {
                "index": weekday_index, "name": WEEKDAYS[weekday_index], "messages": tally.weekday[weekday_index],
            },
            "hour": None if hour_index is None else {
                "hour": hour_index, "label": board._hour_label(hour_index), "messages": tally.hourly[hour_index],
            },
            "chronotype": chronotype,
        },
        "models": {"distinct": len({model for model, _provider in tally.models}), "top": top_models},
        "tools": {
            "calls": tool_total,
            "distinct": len(tally.tools),
            "top": [{"name": name, "calls": calls} for name, calls in tally.tools.most_common(6)],
        },
        "shipping": {
            "commands": tally.commands,
            **{key: tally.shipping[key] for key in _PATTERNS},
        },
        "agentic": {
            "delegations": tally.tools.get("delegate_task", 0),
            "subagent_sessions": tally.subagent_sessions,
            "skills_used": tally.tools.get("skill_view", 0),
            "skills_written": tally.tools.get("skill_manage", 0),
            "memories": tally.tools.get("memory", 0),
            "images": tally.tools.get("image_generate", 0),
            "videos": tally.tools.get("video_generate", 0),
            "browser": sum(calls for name, calls in tally.tools.items() if name.startswith("browser")),
            "searches": sum(calls for name, calls in tally.tools.items() if name in SEARCH_TOOLS),
            "code_runs": tally.tools.get("execute_code", 0),
        },
        "mood": {
            "mad": tally.mood["mad"],
            "mad_peak_day": mad_day[0][0] if mad_day else None,
            "thanks": tally.mood["thanks"],
            "mad_phrase": _top_phrase(tally.phrases["mad"]),
            "thanks_phrase": _top_phrase(tally.phrases["thanks"]),
            "please": tally.mood["please"],
            "love": tally.mood["love"],
            "sorry": tally.mood["sorry"],
            "hermes": tally.mood["hermes"],
            "keep_going": tally.mood["keep_going"],
            "questions": tally.questions,
            "emoji_count": sum(tally.emoji.values()),
            "top_emoji": emoji[0][0] if emoji else None,
        },
        "words": {
            "total": tally.words,
            "longest_message": tally.longest_message,
            "novels": round(tally.words / WORDS_PER_NOVEL, 1),
        },
        "projects": {"distinct": len(tally.projects), "top": top_projects},
        "platforms": [{"source": source, "sessions": count} for source, count in tally.platforms.most_common(6)],
        "moments": {
            "longest_stretch": tally.stretch,
            "busiest_session": tally.busiest,
            "first": None if first is None else {"date": datetime.fromtimestamp(first[0]).date().isoformat(), "title": first[1]},
            "last": None if last is None else {"date": datetime.fromtimestamp(last[0]).date().isoformat(), "title": last[1]},
            "rewinds": tally.rewinds,
        },
        "archetype": _archetype(tally, run["days"], chronotype),
        "ascent": _ascent(tally, run["days"]),
        "colorways": list(COLORWAYS),
    }
