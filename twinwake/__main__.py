# -*- coding: utf-8 -*-
"""Zero-edit CLI wrapper for bench22.{runner, natural, natural_sentinel, report}.

Registers 'twinwake' into bench22.systems.REGISTRY in-memory before invoking the
official Bench 2.2 CLI entrypoints so zero files in Ornn8/chat-memory-benchmark are modified.

Usage:
    python -m twinwake [--bench-root PATH] [--work-root PATH] {runner|natural|natural_sentinel|report} [args...]
"""
import os
import runpy
import sys
from pathlib import Path

from .adapter import ensure_bench22_importable, register_twinwake

SUBCOMMANDS = ("runner", "natural", "natural_sentinel", "report")


def _configure_localhost_no_proxy():
    existing = os.environ.get("NO_PROXY") or os.environ.get("no_proxy") or ""
    items = [x.strip() for x in existing.split(",") if x.strip()]
    for host in ("127.0.0.1", "localhost"):
        if host not in items:
            items.append(host)
    joined = ",".join(items)
    os.environ["NO_PROXY"] = joined
    os.environ["no_proxy"] = joined


def _pop_wrapper_options(argv):
    bench_root = os.environ.get("BENCH22_ROOT") or None
    work_root = os.environ.get("BENCH22_WORK_ROOT") or None
    rest = []
    i = 0
    while i < len(argv):
        tok = argv[i]
        if tok == "--bench-root" and i + 1 < len(argv):
            bench_root = argv[i + 1]
            i += 2
        elif tok.startswith("--bench-root="):
            bench_root = tok.split("=", 1)[1]
            i += 1
        elif tok == "--work-root" and i + 1 < len(argv):
            work_root = argv[i + 1]
            i += 2
        elif tok.startswith("--work-root="):
            work_root = tok.split("=", 1)[1]
            i += 1
        else:
            rest.append(tok)
            i += 1
    return bench_root, work_root, rest


def main(argv=None):
    _configure_localhost_no_proxy()
    raw_args = list(sys.argv[1:] if argv is None else argv)
    bench_root, work_root, rest = _pop_wrapper_options(raw_args)

    if not rest or rest[0] not in SUBCOMMANDS:
        print(
            "Usage: python -m twinwake [--bench-root PATH] [--work-root PATH] "
            "{runner|natural|natural_sentinel|report} [bench22 args...]",
            file=sys.stderr,
        )
        sys.exit(2)

    ensure_bench22_importable(bench_root)
    try:
        import bench22.systems  # type: ignore  # noqa: F401
    except ImportError as exc:
        print(
            "Error: Could not import 'bench22'. Set BENCH22_ROOT=/path/to/chat-memory-benchmark/benchmark-2.2 "
            "or pass --bench-root PATH.",
            file=sys.stderr,
        )
        raise SystemExit(2) from exc

    register_twinwake("twinwake")

    mode = rest[0]
    sub_args = rest[1:]
    sys.argv = [f"bench22.{mode}"] + sub_args

    resolved_work = str(Path(work_root).resolve()) if work_root else None

    if mode == "runner":
        from bench22 import runner  # type: ignore

        if resolved_work:
            runner.ROOT = resolved_work
        runner.main()
    elif mode == "natural":
        from bench22 import natural  # type: ignore

        if resolved_work:
            natural.ROOT = resolved_work
        natural.main()
    elif mode == "natural_sentinel":
        if resolved_work:
            from bench22 import natural  # type: ignore

            natural.ROOT = resolved_work
        runpy.run_module("bench22.natural_sentinel", run_name="__main__")
    elif mode == "report":
        from bench22 import report, runner  # type: ignore

        if resolved_work:
            report.ROOT = resolved_work
            runner.ROOT = resolved_work
        report.NAMES.setdefault("twinwake", "TwinWake")
        report.main()


if __name__ == "__main__":
    main()
