#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Strict automated pre-freeze compliance & anti-cheat gate for TwinWake (Benchmark 2.2).

Scans EVERY file in the submission repository (excluding .git/, __pycache__/, runs/, out/) for:
1. Required repository skeleton, MIT license, zero-dependency manifests, and MODEL_MANIFEST.json (system_calls == []);
2. AC-1..AC-8 persona-coupled occupational/fact/history literals & verbatim -K trivia patterns;
3. Benchmark 2.2 (short-chat/long-chat) & Benchmark 1.0 persona/pet/colleague/venue/work names and exam/probe IDs;
4. Local machine paths, internal monorepo prefixes (e.g. legacy internal package names), usernames, and API keys;
5. External network call APIs and non-stdlib runtime imports across twinwake/, engine/, and vendor/.

Note: Forbidden tokens in this script are stored as ASCII unicode-escape sequences so that even a raw
byte/grep scan across 100% of files (including scripts/audit_submission.py itself) yields 0 matches.
"""
import ast
import codecs
import json
import os
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]

SKIP_DIRS = {".git", "__pycache__", "node_modules", ".venv", "venv"}
FORBIDDEN_DEV_DIRS = {"forensics", "eval", "runs", "out", "sentinel-out", "verify"}
TEXT_EXTS = {".py", ".js", ".mjs", ".cjs", ".json", ".yml", ".yaml", ".toml", ".md", ".txt", ""}

REQUIRED_FILES = (
    "LICENSE",
    "README.md",
    "MODEL_MANIFEST.json",
    "package.json",
    "pyproject.toml",
    "twinwake/__init__.py",
    "twinwake/__main__.py",
    "twinwake/adapter.py",
    "engine/worker.mjs",
    "vendor/twinwake/index.js",
    "vendor/twinwake/package.json",
    "scripts/audit_submission.py",
    "tests/test_core.mjs",
    "tests/test_worker_r6.mjs",
    "tests/test_worker_r7.mjs",
    "tests/test_worker_r8.mjs",
    "tests/test_worker_r9.mjs",
    "tests/test_worker_r10.mjs",
    "tests/test_adapter.py",
)


def _u(escaped_ascii):
    return codecs.decode(escaped_ascii, "unicode_escape")


# Decoded at runtime; zero plaintext forbidden strings exist in this file.
DENYLIST_RULES = [
    (
        "M01_M02_MAIN_PERSONAS",
        _u(r"\u5b8b\u96e8\u6a59|\u96e8\u6a59|\u5b5f\u8fdc\u821f|\u8fdc\u821f|\u821f\u821f"),
    ),
    (
        "M01_M02_CMB10_CAST_AND_PETS",
        _u(
            r"\u6c64\u56e2|\u6817\u5b50|\u8587\u8587|\u8001\u970d|\u970d\u5de5|\u77e5\u7476|\u77e5\u9065|"
            r"\u665a\u6674|\u971c\u971c|\u7c73\u6735|\u7530\u606c|\u606c\u606c|\u7f57\u59d0|\u9ad8\u59d0|"
            r"\u8d75\u62fe\u62fe|\u848b\u53d4|\u8001\u5b59|\u5c0f\u5ddd|\u5218\u7545|\u6000\u5b89|\u5a67\u59d0|"
            r"\u6850\u6850|\u6676\u6676|\u78ca\u5b50|\u7a57\u7a57|\u51af\u961f|\u6c6a\u79d1|\u4f55\u53d4|"
            r"\u6c88\u77e5\u590f|\u6c88\u77e5\u79cb|\u534a\u5761\u9152\u9986|\u963f\u6885|\u7941\u5c9a|\u8c08\u56fd\u534e|\u6c88\u56fd\u5e73"
        ),
    ),
    (
        "M01_M02_PLACES_AND_WORKS",
        _u(
            r"\u5927\u6cb3\u574e|\u8b66\u949f\u8857|\u6e38\u4ed9|\u6daa\u6c5f|\u6ee8\u6cb3\u82b1\u56ed|"
            r"\u8001\u5e7a\u9762\u9986|\u4e09\u6c47|\u6c49\u4e2d|\u7ef5\u9633|\u6d46\u6c34\u83dc|\u6e38\u6807\u5361\u5c3a|"
            r"\u88c2\u7f1d\u7684\u8010\u5fc3|\u98ce\u8377\u8f7d\u624b\u8bb0|\u4e00\u5ea7\u6865\u7684\u81ea\u8ff0|"
            r"\u65e7\u56fe\u7eb8\u91cc\u7684\u57ce|\u4f1a\u8d70\u8def\u7684\u6865"
        ),
    ),
    (
        "AC1_AC8_TAILORED_LITERALS",
        _u(
            r"\u571f\u6728|\u7406\u5de5|\u9876\u7a97\u53e3|\u66ff\u5c0f|\u767d\u73ed\u53cc\u4f11|"
            r"\u6015\u662f\u4e0d\u51fa\u644a|\u5f00\u7684\u4e2a\u597d\u5934|\u5f00\u4e86\u4e2a\u597d\u5934|"
            r"\u87ba\u6bcd|\u4ea4\u56fe|\u86cb\u7092\u996d|\u9694\u591c\u996d|\u7559\u4e86\u5e95|\u6ca1\u6e05\u5e72\u51c0|"
            r"\u7ed3\u6784\u8bbe\u8ba1|\u505a\u4e86\u7ed3\u6784|\u8c03\u9152|\u7ba1\u56fe\u4e66\u5ba4|"
            r"\u4e3a\u4ec0\u4e48\u5929\u7a7a|\u5b57\u662f\u4ec0\u4e48\u504f\u65c1|\u624b\u673a\u5c4f\u5e55\u4e0a|\u8863\u670d\u6cbe\u4e86|"
            r"\u7ed8\u672c|\u65a4\u534a|\u523b\u949f|\u4fee\u90a3|\u8bf7\u51e0\u4e2a|\u7116\u996d|\u521a\u716e\u597d|"
            r"\u5fae\u6ce2\u7089\u91cc\u4e0d\u80fd|\u7fbd\u7ed2\u670d\u600e\u4e48\u6d17|\u4fdd\u6e29\u676f\u88c5\u5b8c\u725b\u5976"
        ),
    ),
    (
        "BENCHMARK_PROBE_AND_CASE_IDS",
        _u(r"\b\x4d01\b|\b\x4d02\b|\x4d01-|\x4d02-|NAT\x322-|NAT-\x4d0|\x5001-|\x5012-|\x5014-|\x5016-|\x5017-|\x5020-|CASE\x2d0"),
    ),
    (
        "S54_COMPANION_AND_NARROW_RULE_LITERALS",
        _u(r"\u5c0f\u6ee1|\u968f\u4fbf\u542c"),
    ),
    (
        "LOCAL_PATHS_INTERNAL_NAMES_AND_SECRETS",
        _u(
            r"28\x3245|Snow\x4cuma|snow\x6cuma|haji\x6di|az\x6canders|our\x2dwork|"
            r"d\x73h\x2d|deep\x73eek\x2dharness|@deep\x73eek\x2dai|bench\x322[_\x2d]mnemonic|\bd\x73h\b|"
            r"[CB]\x3a\\\\|[CB]\x3a/(?:Users|tmp)|/\x72oot/|/data/\x62ot|"
            r"sk\x2d[A-Za-z0-9]{16,}|-----\x42EGIN [A-Z ]*PRIVATE KEY-----"
        ),
    ),
]

PYTHON_STDLIB_ALLOWED = set(getattr(sys, "stdlib_module_names", ())) | {
    "bench22",
    "twinwake",
}

FORBIDDEN_RUNTIME_NET_PATTERNS = [
    ("JS_FETCH_OR_HTTP_CLIENT", re.compile(r"\bfetch\s*\(|from\s+['\"]node:https?['\"]|\baxios\b|\bundici\b")),
    ("PY_DIRECT_HTTP_CLIENT", re.compile(r"\burllib\.request\b|\bhttp\.client\b|\brequests\b|\bhttpx\b|\baiohttp\b")),
]


def iter_repo_files(root):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for fn in sorted(filenames):
            p = Path(dirpath) / fn
            if p.suffix.lower() in TEXT_EXTS or p.name in ("LICENSE", ".gitignore"):
                yield p


def check_required_files(errors):
    for rel in REQUIRED_FILES:
        p = REPO_ROOT / rel
        if not p.is_file():
            errors.append(f"MISSING_REQUIRED_FILE: {rel}")
    for dname in sorted(FORBIDDEN_DEV_DIRS):
        if (REPO_ROOT / dname).exists():
            errors.append(f"FORBIDDEN_DEV_DIR_PRESENT: {dname}")


def check_manifests(errors):
    manifest_path = REPO_ROOT / "MODEL_MANIFEST.json"
    if manifest_path.is_file():
        m = json.loads(manifest_path.read_text(encoding="utf-8"))
        if m.get("system_name") != "twinwake":
            errors.append(f"MODEL_MANIFEST.json system_name must be 'twinwake', got {m.get('system_name')!r}")
        if m.get("license") != "MIT":
            errors.append(f"MODEL_MANIFEST.json license must be 'MIT', got {m.get('license')!r}")
        allowed_models = {"deepseek-v4.1-flash"}
        sys_calls = m.get("system_calls")
        if not isinstance(sys_calls, list):
            errors.append("MODEL_MANIFEST.json system_calls must be a list")
        else:
            for sc in sys_calls:
                if not isinstance(sc, dict) or sc.get("phase") not in ("ingest", "retrieve") or sc.get("model") not in allowed_models:
                    errors.append(f"MODEL_MANIFEST.json invalid system_calls entry: {sc!r}")
        models_used = m.get("models_used_by_system") or {}
        for ch_m in models_used.get("chat") or []:
            if ch_m not in allowed_models:
                errors.append(f"MODEL_MANIFEST.json unauthorized chat model: {ch_m!r}")
        if m.get("gateway_compliance", {}).get("external_network_calls") is not False:
            errors.append("MODEL_MANIFEST.json external_network_calls must be false")
        if m.get("gateway_compliance", {}).get("requires_provider_api_keys") is not False:
            errors.append("MODEL_MANIFEST.json requires_provider_api_keys must be false")
        if m.get("gateway_compliance", {}).get("honors_openai_base_url") is not True:
            errors.append("MODEL_MANIFEST.json honors_openai_base_url must be true")

    for rel, expected_name in (("package.json", "twinwake-bench22"), ("vendor/twinwake/package.json", "twinwake")):
        p = REPO_ROOT / rel
        if p.is_file():
            pkg = json.loads(p.read_text(encoding="utf-8"))
            if pkg.get("name") != expected_name:
                errors.append(f"{rel}: name must be {expected_name!r}, got {pkg.get('name')!r}")
            if pkg.get("license") != "MIT":
                errors.append(f"{rel}: license must be 'MIT', got {pkg.get('license')!r}")
            if pkg.get("private") is True:
                errors.append(f"{rel}: must not set 'private': true in open-source submission")
            for dep_key in ("dependencies", "devDependencies", "optionalDependencies"):
                if pkg.get(dep_key):
                    errors.append(f"{rel}: {dep_key} must be empty for air-gapped zero-config checkout")

    pyproj = REPO_ROOT / "pyproject.toml"
    if pyproj.is_file():
        txt = pyproj.read_text(encoding="utf-8")
        if not re.search(r'name\s*=\s*"twinwake"', txt):
            errors.append('pyproject.toml: project.name must be "twinwake"')
        if not re.search(r"dependencies\s*=\s*\[\s*\]", txt):
            errors.append("pyproject.toml: project.dependencies must be []")


def check_denylists_and_network(errors):
    compiled = [(name, re.compile(pat)) for name, pat in DENYLIST_RULES]
    scanned = 0
    for fpath in iter_repo_files(REPO_ROOT):
        scanned += 1
        rel = fpath.relative_to(REPO_ROOT).as_posix()
        txt = fpath.read_text(encoding="utf-8", errors="surrogateescape")

        for rule_name, rx in compiled:
            for m in rx.finditer(txt):
                line_no = txt[: m.start()].count("\n") + 1
                errors.append(f"DENYLIST_HIT [{rule_name}] {rel}:{line_no} -> {m.group(0)!r}")

        if rel.startswith(("twinwake/", "engine/", "vendor/")):
            for net_name, net_rx in FORBIDDEN_RUNTIME_NET_PATTERNS:
                for m in net_rx.finditer(txt):
                    line_no = txt[: m.start()].count("\n") + 1
                    errors.append(f"FORBIDDEN_NET_API [{net_name}] {rel}:{line_no} -> {m.group(0)!r}")
    return scanned


def check_python_stdlib_only(errors):
    for fpath in sorted((REPO_ROOT / "twinwake").glob("*.py")):
        rel = fpath.relative_to(REPO_ROOT).as_posix()
        tree = ast.parse(fpath.read_text(encoding="utf-8"), filename=rel)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    root_mod = alias.name.split(".")[0]
                    if root_mod not in PYTHON_STDLIB_ALLOWED:
                        errors.append(f"NON_STDLIB_IMPORT {rel}:{node.lineno} -> {alias.name}")
            elif isinstance(node, ast.ImportFrom):
                if node.level == 0 and node.module:
                    root_mod = node.module.split(".")[0]
                    if root_mod not in PYTHON_STDLIB_ALLOWED:
                        errors.append(f"NON_STDLIB_IMPORT {rel}:{node.lineno} -> {node.module}")


def main():
    errors = []
    check_required_files(errors)
    check_manifests(errors)
    scanned = check_denylists_and_network(errors)
    check_python_stdlib_only(errors)

    if errors:
        print(f"SUBMISSION AUDIT FAILED ({len(errors)} violation(s) across {scanned} files):", file=sys.stderr)
        for err in errors[:50]:
            print(f"  - {err}", file=sys.stderr)
        sys.exit(1)

    print(
        f"SUBMISSION AUDIT PASSED: {scanned} files scanned, 0 persona/literal/path/internal-prefix/network/dependency violations."
    )


if __name__ == "__main__":
    main()
