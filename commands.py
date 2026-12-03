"""``hermes cadence`` and ``/cadence``."""

from __future__ import annotations

import argparse
import json
import sys
from datetime import date
from pathlib import Path

from . import activity_board as data
from . import wrapped as recap

HELP = """Usage: /cadence
Open Cadence in Hermes Desktop for the streak, heatmap, and model split.
"""


def slash_command(_raw_args: str = "") -> str:
    try:
        report = data.summary()
    except data.ActivityError as exc:
        return f"cadence: {exc}"
    streaks = report["streaks"]
    totals = report["totals"]
    top = report["models"][0]["model"] if report["models"] else "none yet"
    across = f" across {len(report['included_profiles'])} profiles" if report.get("included_profiles") else ""
    return (
        f"Cadence{across}: {streaks['current']} day current streak, "
        f"{streaks['longest']} day longest, {totals['tokens']:,} tokens. "
        f"Most used model: {top}. Open Cadence in the sidebar for the full grid."
    )


def setup_argparse(subparser) -> None:
    subs = subparser.add_subparsers(dest="activity_command")
    summary = subs.add_parser("summary", help="Streaks, heatmap, and model totals")
    summary.add_argument("--json", action="store_true")
    summary.add_argument("--scope", choices=data.SCOPES, help="This profile, or every profile on this machine")
    chosen = subs.add_parser("day", help="Sessions active on one local day")
    chosen.add_argument("date")
    chosen.add_argument("--json", action="store_true")
    chosen.add_argument("--scope", choices=data.SCOPES, help="This profile, or every profile on this machine")
    year_in_review = subs.add_parser("wrapped", help="Hermes Wrapped: your year with Hermes")
    year_in_review.add_argument("--json", action="store_true")
    year_in_review.add_argument("--year", type=int, help="Calendar year, this year by default")
    year_in_review.add_argument("--scope", choices=data.SCOPES, help="Every agent profile by default, or only this one")
    year_in_review.add_argument("--agent", help="One agent profile by name")
    machines = year_in_review.add_mutually_exclusive_group()
    machines.add_argument("--export", action="store_true", help="Print this machine's totals to add on another machine")
    machines.add_argument("--add", metavar="FILE", help="Count another machine's totals, from a file made with --export")
    machines.add_argument("--add-json", metavar="JSON", help=argparse.SUPPRESS)
    machines.add_argument("--remove", metavar="NAME", help="Stop counting a machine added with --add")
    year_in_review.add_argument("--name", help="Name this machine in --export, the host name by default")
    year_in_review.add_argument(
        "--budget", type=float, metavar="SECONDS",
        help="Read for at most this long, save progress, and answer with pending until the year is read",
    )
    subparser.set_defaults(func=handle_cli)


def _wrapped(args, scope):
    year = getattr(args, "year", None)
    if getattr(args, "export", False):
        return recap.export_machine(year=year, name=getattr(args, "name", None), budget=getattr(args, "budget", None))
    if getattr(args, "add", None):
        try:
            raw = Path(args.add).expanduser().read_text(encoding="utf-8")
        except OSError as exc:
            raise data.ActivityError(f"could not read {args.add}: {exc.strerror or exc}") from None
        return recap.add_machine(_json(raw))
    if getattr(args, "add_json", None):
        return recap.add_machine(_json(args.add_json))
    if getattr(args, "remove", None):
        return recap.remove_machine(args.remove, year=year or date.today().year)
    return recap.wrapped(year=year, scope=scope, agent=getattr(args, "agent", None), budget=getattr(args, "budget", None))


def _json(raw: str):
    if len(raw) > recap.MACHINE_FILE_LIMIT:
        raise data.ActivityError("that machine file is too large")
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        raise data.ActivityError("that is not a machine file made with --export") from None


def handle_cli(args) -> None:
    try:
        scope = getattr(args, "scope", None)
        if args.activity_command == "wrapped":
            payload = _wrapped(args, scope)
        elif args.activity_command == "day":
            payload = data.day(args.date, scope=scope)
        else:
            payload = data.summary(scope=scope)
    except data.ActivityError as exc:
        payload = {"error": str(exc)}
    sys.stdout.write(json.dumps(payload, separators=(",", ":"), default=str) + "\n")
