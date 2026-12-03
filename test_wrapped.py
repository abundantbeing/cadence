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


class WrappedTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.store = _Store(self.root / "state.db")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _run(self, **kwargs):
        self.store.close()
        return recap(path=self.store.path, today=date(2026, 12, 2), **kwargs)

    def test_empty_store_is_marked_empty(self) -> None:
        report = self._run(year=2026)
        self.assertTrue(report["empty"])
        self.assertEqual(report["totals"]["messages"], 0)
        self.assertIsNone(report["peaks"]["day"])
        self.assertEqual(len(report["calendar"]["daily"]), 365)

    def test_years_before_hermes_are_refused(self) -> None:
        with self.assertRaisesRegex(activity_board.ActivityError, "arrived in 2026"):
            self._run(year=wrapped.FIRST_YEAR - 1)
        with self.assertRaisesRegex(activity_board.ActivityError, "out of range"):
            recap(path=self.store.path, today=date(2026, 12, 2), year=2028)

    def test_counts_only_the_chosen_year(self) -> None:
        self.store.session("a")
        self.store.say("a", datetime(2025, 12, 31, 23, 50), "last year")
        self.store.say("a", datetime(2026, 1, 1, 0, 10), "new year")
        self.store.say("a", datetime(2027, 1, 1, 0, 10), "next year")
        report = self._run(year=2026)
        self.assertEqual(report["totals"]["messages"], 1)
        self.assertEqual(report["totals"]["previous_year_messages"], 1)
        self.assertEqual(report["calendar"]["daily"][0], 1)

    def test_terminal_commands_count_pushes_commits_prs_and_tests(self) -> None:
        self.store.session("a")
        moment = datetime(2026, 3, 4, 10)
        self.store.act(
            "a", moment,
            _call("terminal", command="git add -A && git commit -m x && git push -u origin main"),
            _call("terminal", command="gh pr create --fill"),
            _call("terminal", command="python -m pytest -q && npm run test"),
            _call("terminal", command="git -C repo push"),
            _call("terminal", command="sudo rm -rf build"),
            _call("read_file", path="README.md"),
        )
        report = self._run(year=2026)
        shipping = report["shipping"]
        self.assertEqual(shipping["pushes"], 2)
        self.assertEqual(shipping["commits"], 1)
        self.assertEqual(shipping["prs"], 1)
        self.assertEqual(shipping["tests"], 2)
        self.assertEqual(shipping["rm_rf"], 1)
        self.assertEqual(shipping["sudo"], 1)
        self.assertEqual(shipping["commands"], 5)
        self.assertEqual(report["tools"]["calls"], 6)
        self.assertEqual(report["tools"]["top"][0], {"name": "terminal", "calls": 5})

    def test_string_arguments_and_bad_json_do_not_break_the_read(self) -> None:
        self.store.session("a")
        moment = datetime(2026, 3, 4, 10)
        raw = {"function": {"name": "terminal", "arguments": "git push"}}
        self.store.conn.execute(
            "INSERT INTO messages (session_id, role, content, tool_calls, timestamp) VALUES ('a', 'assistant', '', ?, ?)",
            (json.dumps([raw]), moment.timestamp()),
        )
        self.store.conn.execute(
            "INSERT INTO messages (session_id, role, content, tool_calls, timestamp) VALUES ('a', 'assistant', '', '{not json', ?)",
            (moment.timestamp(),),
        )
        report = self._run(year=2026)
        self.assertEqual(report["shipping"]["pushes"], 1)

    def test_tool_rows_count_when_no_assistant_tool_calls_exist(self) -> None:
        self.store.session("a")
        moment = datetime(2026, 3, 4, 10)
        self.store.tool("a", moment, "web_search")
        self.store.tool("a", moment, "web_search")
        self.store.tool("a", moment, "image_generate")
        report = self._run(year=2026)
        self.assertEqual(report["tools"]["calls"], 3)
        self.assertEqual(report["agentic"]["searches"], 2)
        self.assertEqual(report["agentic"]["images"], 1)

    def test_mood_reads_only_user_messages(self) -> None:
        self.store.session("a")
        moment = datetime(2026, 5, 1, 9)
        self.store.say("a", moment, "wtf, why did you delete that")
        self.store.say("a", moment, "STOP DOING THAT RIGHT NOW")
        self.store.say("a", moment, "thanks, please keep going \N{FIRE}")
        self.store.say("a", moment, "perfect, love it \N{FIRE}\N{FIRE}")
        self.store.say("a", moment, "wtf thanks", role="assistant")
        report = self._run(year=2026)
        mood = report["mood"]
        self.assertEqual(mood["mad"], 2)
        self.assertEqual(mood["mad_peak_day"], "2026-05-01")
        self.assertEqual(mood["thanks"], 1)
        self.assertEqual(mood["please"], 1)
        self.assertEqual(mood["love"], 1)
        self.assertEqual(mood["top_emoji"], "\N{FIRE}")
        self.assertEqual(mood["emoji_count"], 3)
        self.assertEqual(report["totals"]["user_messages"], 4)

    def test_mood_counts_everyday_phrases_and_keeps_the_favourite(self) -> None:
        self.store.session("a")
        moment = datetime(2026, 6, 2, 22)
        for text in ("what are you doing", "bro what are you doing??", "what the fuck is wrong with you", "WHAT ARE YOU DOING"):
            self.store.say("a", moment, text)
        for text in ("this is awesome, thank you", "thank you!!", "tysm", "much appreciated", "thank you so much"):
            self.store.say("a", moment, text)
        mood = self._run(year=2026)["mood"]
        self.assertEqual(mood["mad"], 4)
        self.assertEqual(mood["thanks"], 5)
        self.assertEqual(mood["mad_phrase"], "what are you doing")
        self.assertEqual(mood["thanks_phrase"], "thank you")

    def test_mood_phrases_are_masked_and_absent_when_unused(self) -> None:
        self.store.session("a")
        self.store.say("a", datetime(2026, 6, 2, 22), "fuck")
        mood = self._run(year=2026)["mood"]
        self.assertEqual(mood["mad_phrase"], "f**k")
        self.assertIsNone(mood["thanks_phrase"])

    def test_long_pastes_are_capped_in_the_word_count(self) -> None:
        self.store.session("a")
        self.store.say("a", datetime(2026, 2, 2, 9), "word " * 5000)
        report = self._run(year=2026)
        self.assertEqual(report["words"]["total"], wrapped.WORD_CAP_PER_MESSAGE)
        self.assertEqual(report["words"]["longest_message"], 5000)

    def test_excluded_sources_and_their_children_are_left_out(self) -> None:
        self.store.session("job", source="cron")
        self.store.session("child", source="subagent", parent="job")
        self.store.session("mine")
        moment = datetime(2026, 6, 1, 9)
        for sid in ("job", "child", "mine"):
            self.store.say(sid, moment, "hello")
        report = self._run(year=2026)
        self.assertEqual(report["totals"]["messages"], 1)
        self.assertEqual(report["totals"]["sessions"], 1)

    def test_subagent_days_do_not_keep_the_streak(self) -> None:
        self.store.session("mine")
        self.store.session("helper", source="subagent", parent="mine")
        self.store.say("mine", datetime(2026, 6, 1, 9), "one")
        self.store.say("helper", datetime(2026, 6, 2, 9), "two")
        self.store.say("mine", datetime(2026, 6, 3, 9), "three")
        report = self._run(year=2026)
        self.assertEqual(report["streak"]["longest"], 1)
        self.assertEqual(report["totals"]["active_days"], 2)
        self.assertEqual(report["agentic"]["subagent_sessions"], 1)

    def test_longest_run_reports_its_dates(self) -> None:
        self.store.session("a")
        for day_of_month in (3, 4, 5, 6, 9, 10):
            self.store.say("a", datetime(2026, 7, day_of_month, 12), "hi")
        report = self._run(year=2026)
        self.assertEqual(report["streak"], {"longest": 4, "start": "2026-07-03", "end": "2026-07-06", "current": 0})

    def test_peaks_and_chronotype(self) -> None:
        self.store.session("a")
        for minute in range(0, 50, 10):
            self.store.say("a", datetime(2026, 8, 14, 2, minute), "late")
        self.store.say("a", datetime(2026, 8, 15, 15), "day")
        report = self._run(year=2026)
        peaks = report["peaks"]
        self.assertEqual(peaks["day"], {"date": "2026-08-14", "messages": 5})
        self.assertEqual(peaks["month"]["name"], "August")
        self.assertEqual(peaks["weekday"]["name"], "Friday")
        self.assertEqual(peaks["hour"]["label"], "2 AM")
        self.assertEqual(peaks["chronotype"]["key"], "night")

    def test_stretch_breaks_on_a_thirty_minute_gap(self) -> None:
        self.store.session("a", title="Big refactor")
        for minute in (0, 20, 40, 59):
            self.store.say("a", datetime(2026, 9, 1, 10, minute), "go")
        self.store.say("a", datetime(2026, 9, 1, 12, 0), "back")
        self.store.say("a", datetime(2026, 9, 1, 12, 5), "more")
        report = self._run(year=2026)
        stretch = report["moments"]["longest_stretch"]
        self.assertEqual(stretch["seconds"], 59 * 60)
        self.assertEqual(stretch["title"], "Big refactor")

    def test_models_use_the_per_model_split_and_year_fraction(self) -> None:
        self.store.session("a", model="hermes-4", tokens=1000)
        self.store.usage("a", "hermes-4", 600)
        self.store.usage("a", "kimi-k2", 400)
        self.store.say("a", datetime(2025, 12, 31, 12), "old")
        self.store.say("a", datetime(2026, 1, 2, 12), "new")
        report = self._run(year=2026)
        self.assertEqual(report["totals"]["tokens"], 500)
        top = {row["model"]: row["tokens"] for row in report["models"]["top"]}
        self.assertEqual(top, {"hermes-4": 300, "kimi-k2": 200})
        self.assertEqual(report["models"]["distinct"], 2)

    def test_projects_rewinds_and_platforms(self) -> None:
        self.store.session("a", repo="/home/me/code/cadence", rewinds=2)
        self.store.session("b", repo="/home/me/code/cadence/", source="telegram", rewinds=1)
        self.store.session("c", repo="/home/me/code/sourcebook")
        moment = datetime(2026, 10, 1, 12)
        for sid in ("a", "a", "b", "c"):
            self.store.say(sid, moment, "x")
        report = self._run(year=2026)
        self.assertEqual(report["projects"]["top"][0], {"name": "cadence", "sessions": 2, "messages": 3})
        self.assertEqual(report["projects"]["distinct"], 2)
        self.assertEqual(report["moments"]["rewinds"], 3)
        self.assertEqual({row["source"] for row in report["platforms"]}, {"desktop", "telegram"})

    def test_mood_reads_the_start_of_a_long_paste(self) -> None:
        self.store.session("a")
        moment = datetime(2026, 4, 4, 9)
        self.store.say("a", moment, "thank you, here is the log " + "line ok\n" * 4000 + " wtf")
        report = self._run(year=2026)
        self.assertEqual(report["mood"]["thanks"], 1)
        self.assertEqual(report["mood"]["mad"], 0)
        self.assertEqual(report["words"]["longest_message"], 8007)

    def test_compressed_summaries_are_not_counted(self) -> None:
        self.store.session("a")
        self.store.conn.execute(
            "INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary) VALUES ('a', 'user', 'wtf', ?, 1)",
            (datetime(2026, 4, 4, 9).timestamp(),),
        )
        report = self._run(year=2026)
        self.assertTrue(report["empty"])

    def test_millisecond_timestamps_are_read(self) -> None:
        self.store.session("a")
        self.store.conn.execute(
            "INSERT INTO messages (session_id, role, content, timestamp) VALUES ('a', 'user', 'hi', ?)",
            (datetime(2026, 4, 4, 9).timestamp() * 1000,),
        )
        report = self._run(year=2026)
        self.assertEqual(report["totals"]["messages"], 1)

    def test_older_schema_without_content_columns(self) -> None:
        self.store.close()
        path = self.root / "old.db"
        conn = sqlite3.connect(path)
        conn.executescript(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL);"
            "CREATE TABLE messages (session_id TEXT, timestamp REAL);"
        )
        conn.execute("INSERT INTO sessions VALUES ('a', 'cli', 0)")
        conn.execute("INSERT INTO messages VALUES ('a', ?)", (datetime(2026, 4, 4, 9).timestamp(),))
        conn.commit()
        conn.close()
        report = recap(path=path, year=2026, today=date(2026, 12, 2))
        self.assertEqual(report["totals"]["messages"], 1)
        self.assertEqual(report["mood"]["mad"], 0)

    def test_ascent_and_archetype_are_always_present(self) -> None:
        self.store.session("a")
        self.store.say("a", datetime(2026, 4, 4, 9), "what does this do?")
        report = self._run(year=2026)
        self.assertIn(report["ascent"]["tier"], report["ascent"]["tiers"])
        self.assertIn(report["archetype"]["key"], wrapped.ARCHETYPES)
        self.assertIn(report["archetype"]["colorway"], wrapped.COLORWAYS)

    def test_ascent_starts_low_for_a_light_year(self) -> None:
        self.store.session("a")
        self.store.say("a", datetime(2026, 4, 4, 9), "hello")
        report = self._run(year=2026)
        self.assertEqual(report["ascent"]["tier"], "Mortal")
        self.assertEqual(report["ascent"]["next_tier"], "Initiate")
        self.assertLess(report["ascent"]["score"], report["ascent"]["next_at"])

    def test_out_of_range_year_is_an_error(self) -> None:
        with self.assertRaises(activity_board.ActivityError):
            self._run(year=1999)

    def test_all_profiles_merge_and_prefix_session_ids(self) -> None:
        self.store.session("same")
        self.store.say("same", datetime(2026, 4, 4, 9), "a")
        self.store.close()
        other = _Store(self.root / "other.db")
        other.session("same")
        other.say("same", datetime(2026, 4, 5, 9), "b")
        other.close()
        report = recap(
            scope="all", year=2026, today=date(2026, 12, 2),
            stores=[("default", self.store.path), ("work", other.path)],
        )
        self.assertEqual(report["totals"]["sessions"], 2)
        self.assertEqual(report["included_profiles"], ["default", "work"])
        self.assertEqual(report["streak"]["longest"], 2)

    def _two_agents(self) -> list[tuple[str, Path]]:
        self.store.session("same", model="hermes-4", tokens=100)
        self.store.say("same", datetime(2026, 4, 4, 9), "wtf why did you do that")
        self.store.act("same", datetime(2026, 4, 4, 9, 1), _call("terminal", command="git push origin main"))
        self.store.close()
        other = _Store(self.root / "work.db")
        other.session("same", model="claude", tokens=50)
        other.session("two", model="claude", tokens=50)
        other.say("same", datetime(2026, 4, 5, 9), "b")
        other.say("two", datetime(2026, 4, 6, 9), "c")
        other.say("two", datetime(2026, 4, 6, 10), "d")
        other.close()
        return [("default", self.store.path), ("work", other.path)]

    def test_every_agent_is_counted_by_default(self) -> None:
        stores = self._two_agents()
        report = recap(year=2026, today=date(2026, 12, 2), stores=stores)
        self.assertEqual(report["scope"], "all")
        self.assertEqual(report["totals"]["messages"], 5)
        self.assertEqual([agent["name"] for agent in report["agents"]], ["work", "default"])

    def test_agent_breakdown_splits_the_totals(self) -> None:
        report = recap(year=2026, today=date(2026, 12, 2), stores=self._two_agents())
        by_name = {agent["name"]: agent for agent in report["agents"]}
        self.assertEqual(by_name["default"]["messages"], 2)
        self.assertEqual(by_name["default"]["pushes"], 1)
        self.assertEqual(by_name["default"]["mad"], 1)
        self.assertEqual(by_name["default"]["top_model"], "hermes-4")
        self.assertEqual(by_name["default"]["active_days"], 1)
        self.assertEqual(by_name["work"]["sessions"], 2)
        self.assertEqual(by_name["work"]["active_days"], 2)
        self.assertEqual(by_name["work"]["top_model"], "claude")
        self.assertEqual(by_name["work"]["pushes"], 0)
        self.assertAlmostEqual(sum(agent["share"] for agent in report["agents"]), 1.0, places=3)
        self.assertEqual(sum(agent["messages"] for agent in report["agents"]), report["totals"]["messages"])

    def test_one_agent_can_be_chosen(self) -> None:
        report = recap(year=2026, today=date(2026, 12, 2), stores=self._two_agents(), agent="work")
        self.assertEqual(report["scope"], "agent")
        self.assertEqual(report["agent"], "work")
        self.assertEqual(report["totals"]["messages"], 3)
        self.assertEqual(report["included_profiles"], None)
        self.assertEqual([agent["name"] for agent in report["agents"]], ["work"])
        self.assertEqual(report["available_agents"], ["default", "work"])

    def test_unknown_agent_is_an_error(self) -> None:
        with self.assertRaises(activity_board.ActivityError):
            recap(year=2026, today=date(2026, 12, 2), stores=self._two_agents(), agent="ghost")

    def test_unreadable_agent_is_skipped_in_the_all_view(self) -> None:
        stores = self._two_agents() + [("broken", self.root / "missing.db")]
        report = recap(year=2026, today=date(2026, 12, 2), stores=stores)
        self.assertEqual(report["included_profiles"], ["default", "work"])

    def test_single_profile_scope_has_no_agent_list(self) -> None:
        self.store.session("s")
        self.store.say("s", datetime(2026, 4, 4, 9), "a")
        report = self._run(year=2026)
        self.assertEqual(report["scope"], "profile")
        self.assertEqual(report["agents"], [])

    def test_bad_scope_is_an_error(self) -> None:
        with self.assertRaises(activity_board.ActivityError):
            recap(year=2026, today=date(2026, 12, 2), stores=self._two_agents(), scope="everyone")

    def test_more_agents_alone_do_not_change_the_archetype(self) -> None:
        for i in range(40):
            sid = f"s{i}"
            self.store.session(sid)
            when = datetime(2026, 3, 1 + i % 28, 14)
            self.store.say(sid, when, "why did you do that, this is useless" if i % 2 else "ok next")
            self.store.act(sid, when, *[_call(name) for name in ("read_file", "patch", "web_search", "terminal")])
            self.store.act(sid, when, _call("skill_manage"), _call("delegate_task"))
        self.store.close()
        alone = recap(year=2026, today=date(2026, 12, 2), stores=[("default", self.store.path)])
        copies = [(f"agent{i}", self.store.path) for i in range(6)]
        together = recap(year=2026, today=date(2026, 12, 2), stores=copies)
        self.assertEqual(together["totals"]["messages"], alone["totals"]["messages"] * 6)
        self.assertEqual(together["archetype"]["key"], alone["archetype"]["key"])


class MachineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.folder = self.root / "machines"
        self.today = date(2026, 12, 2)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _store(self, name: str, days: list[int], text: str = "ship it") -> Path:
        store = _Store(self.root / f"{name}.db")
        for day in days:
            sid = f"{name}{day}"
            store.session(sid, tokens=100)
            store.say(sid, datetime(2026, 3, day, 22), text)
            store.act(sid, datetime(2026, 3, day, 22, 5), _call("terminal", command="git push origin main"))
        store.close()
        return store.path

    def _export(self, name: str, days: list[int], **kwargs) -> dict:
        stores = [("default", self._store(name, days, **kwargs))]
        payload = wrapped.export_machine(year=2026, name=name, stores=stores, today=self.today)
        payload["machine_id"] = f"other-{name}"
        return payload

    def test_export_carries_totals_and_no_text(self) -> None:
        payload = self._export("laptop", [1, 2], text="secret plans for launch day")
        blob = json.dumps(payload)
        self.assertEqual(payload["kind"], wrapped.MACHINE_KIND)
        self.assertEqual(payload["counts"]["messages"], 4)
        self.assertEqual(payload["shipping"]["pushes"], 2)
        self.assertNotIn("secret", blob)
        self.assertNotIn("laptop1", blob)
        self.assertNotIn("title", blob)

    def test_added_machines_fold_into_the_year(self) -> None:
        local = [("default", self._store("desk", [1, 2]))]
        alone = recap(year=2026, today=self.today, stores=local, machines=self.folder)
        wrapped.add_machine(self._export("vps", [3, 4, 5]), folder=self.folder)
        both = recap(year=2026, today=self.today, stores=local, machines=self.folder)
        self.assertEqual(both["totals"]["messages"], alone["totals"]["messages"] + 6)
        self.assertEqual(both["totals"]["sessions"], 5)
        self.assertEqual(both["streak"]["longest"], 5)
        self.assertEqual(both["shipping"]["pushes"], 5)
        self.assertEqual([row["name"] for row in both["machines"]], ["vps"])
        self.assertIn("default@vps", [agent["name"] for agent in both["agents"]])

    def test_one_agent_view_leaves_machines_out(self) -> None:
        local = [("default", self._store("desk", [1]))]
        wrapped.add_machine(self._export("vps", [3]), folder=self.folder)
        report = recap(year=2026, today=self.today, stores=local, agent="default", machines=self.folder)
        self.assertEqual(report["totals"]["messages"], 2)
        self.assertEqual(report["machines"], [])

    def test_other_years_are_ignored_quietly(self) -> None:
        local = [("default", self._store("desk", [1]))]
        wrapped.add_machine(self._export("vps", [3]), folder=self.folder)
        report = recap(year=2027, today=self.today, stores=local, machines=self.folder)
        self.assertEqual(report["machines"], [])
        self.assertEqual(report["machines_skipped"], [])

    def test_this_machine_cannot_be_added_twice(self) -> None:
        payload = self._export("desk", [1])
        payload["machine_id"] = wrapped.machine_id()
        with self.assertRaises(activity_board.ActivityError):
            wrapped.add_machine(payload, folder=self.folder)

    def test_bad_files_are_skipped_with_a_reason(self) -> None:
        self.folder.mkdir()
        good = self._export("vps", [3])
        broken = dict(good, machine="other", hourly=[1] * 23)
        (self.folder / "broken.json").write_text(json.dumps(broken))
        (self.folder / "junk.json").write_text("{not json")
        (self.folder / "huge.json").write_text(" " * (wrapped.MACHINE_FILE_LIMIT + 1))
        local = [("default", self._store("desk", [1]))]
        report = recap(year=2026, today=self.today, stores=local, machines=self.folder)
        self.assertEqual(report["totals"]["messages"], 2)
        self.assertEqual(sorted(row["file"] for row in report["machines_skipped"]), ["broken.json", "huge.json", "junk.json"])

    def test_negative_or_fake_counts_are_refused(self) -> None:
        payload = self._export("vps", [3])
        for field, value in (("tokens", -5), ("tokens", True), ("tokens", "9")):
            with self.assertRaises(activity_board.ActivityError):
                wrapped.add_machine(dict(payload, **{field: value}), folder=self.folder)
        with self.assertRaises(activity_board.ActivityError):
            wrapped.add_machine(dict(payload, machine="../../etc"), folder=self.folder)

    def test_remove_stops_counting_a_machine(self) -> None:
        local = [("default", self._store("desk", [1]))]
        wrapped.add_machine(self._export("vps", [3]), folder=self.folder)
        wrapped.remove_machine("vps", year=2026, folder=self.folder)
        report = recap(year=2026, today=self.today, stores=local, machines=self.folder)
        self.assertEqual(report["machines"], [])
        with self.assertRaises(activity_board.ActivityError):
            wrapped.remove_machine("vps", year=2026, folder=self.folder)


class ReadAheadTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.cache = self.root / "cache"
        self.today = date(2026, 12, 2)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _store(self, name: str, *, index: bool = False, rows: int = 30) -> Path:
        store = _Store(self.root / f"{name}.db")
        if index:
            store.conn.execute("CREATE INDEX idx_messages_session ON messages(session_id, timestamp)")
        store.session("a", repo="/w/cadence")
        store.session("b", source="telegram")
        for n in range(rows):
            when = datetime(2026, 1 + n % 11, 1 + n % 27, 8 + n % 12, n % 60)
            sid = "a" if n % 3 else "b"
            store.say(sid, when, "thank you" if n % 4 == 0 else "wtf is this" if n % 5 == 0 else "ship it")
            store.act(sid, when, _call("terminal", command="git push origin main"))
            store.tool(sid, when, "terminal")
        store.say("a", datetime(2025, 6, 1, 9), "last year")
        store.close()
        return store.path

    def _pick(self, report: dict) -> tuple:
        return (
            report["totals"], report["calendar"], report["mood"], report["shipping"], report["tools"],
            report["streak"], report["moments"]["longest_stretch"], report["words"],
        )

    def _read_in_steps(self, **kwargs) -> tuple[dict, int]:
        out = wrapped._Clock.out
        step = wrapped.TEXT_STEP
        wrapped._Clock.out = lambda self: True
        wrapped.TEXT_STEP = 4
        try:
            for calls in range(1, 200):
                report = recap(today=self.today, cache=self.cache, budget=1, **kwargs)
                if not report.get("pending"):
                    return report, calls
                self.assertGreater(report["progress"], 0)
                self.assertLess(report["progress"], 1)
                self.assertEqual(set(report), {"pending", "progress", "year", "plugin_version"})
        finally:
            wrapped._Clock.out = out
            wrapped.TEXT_STEP = step
        self.fail("the year was never read")

    def test_the_session_index_reads_the_same_year(self) -> None:
        plain = recap(year=2026, path=self._store("plain"), today=self.today)
        indexed = recap(year=2026, path=self._store("indexed", index=True), today=self.today)
        self.assertEqual(self._pick(plain), self._pick(indexed))
        self.assertEqual(plain["totals"]["previous_year_messages"], 1)

    def test_a_budget_reads_the_year_in_steps(self) -> None:
        whole = recap(year=2026, path=self._store("whole", index=True), today=self.today)
        stepped, calls = self._read_in_steps(year=2026, path=self._store("stepped", index=True))
        self.assertGreater(calls, 3)
        self.assertEqual(self._pick(whole), self._pick(stepped))

    def test_every_agent_reads_in_steps(self) -> None:
        stores = [("default", self._store("one", index=True)), ("work", self._store("two", rows=12))]
        whole = recap(year=2026, today=self.today, stores=stores, machines=self.root / "none")
        stepped, _calls = self._read_in_steps(year=2026, stores=stores, machines=self.root / "none")
        self.assertEqual(self._pick(whole), self._pick(stepped))
        self.assertEqual(whole["agents"], stepped["agents"])

    def test_the_cache_only_reads_new_messages(self) -> None:
        path = self._store("grow", index=True)
        first = recap(year=2026, path=path, today=self.today, cache=self.cache)
        self.assertEqual(first["mood"]["thanks"], 8)
        conn = sqlite3.connect(path)
        conn.execute("UPDATE messages SET content = 'ship it' WHERE content = 'thank you'")
        conn.execute(
            "INSERT INTO messages (session_id, role, content, timestamp) VALUES ('a', 'user', 'thanks!', ?)",
            (datetime(2026, 11, 30, 10).timestamp(),),
        )
        conn.commit()
        conn.close()
        again = recap(year=2026, path=path, today=self.today, cache=self.cache)
        self.assertEqual(again["mood"]["thanks"], 9)
        self.assertEqual(again["totals"]["messages"], first["totals"]["messages"] + 1)

    def test_a_replaced_store_is_read_again(self) -> None:
        path = self._store("swap", index=True)
        recap(year=2026, path=path, today=self.today, cache=self.cache)
        path.unlink()
        self._store("swap", index=True, rows=3)
        report = recap(year=2026, path=path, today=self.today, cache=self.cache)
        self.assertEqual(report["mood"]["thanks"], 1)
        self.assertEqual(report["totals"]["user_messages"], 3)

    def test_the_cache_holds_no_chat_text_or_titles(self) -> None:
        recap(year=2026, path=self._store("private", index=True), today=self.today, cache=self.cache)
        saved = "".join(item.read_text() for item in self.cache.iterdir())
        for secret in ("ship it", "git push origin main", "cadence", "telegram"):
            self.assertNotIn(secret, saved)


if __name__ == "__main__":
    unittest.main()
