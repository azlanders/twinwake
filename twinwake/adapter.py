# -*- coding: utf-8 -*-
"""Benchmark 2.2 System adapter for twinwake (stdio Node worker + Gateway retrieve calls)."""
import atexit
import collections
import json
import os
import re
import subprocess
import sys
import threading
from pathlib import Path

PACKAGE_DIR = Path(__file__).resolve().parent
REPO_ROOT = PACKAGE_DIR.parent
RUNTIME_FALLBACK_DIR = PACKAGE_DIR / "_runtime"
DEFAULT_VENDOR_DIR = (
    (REPO_ROOT / "vendor" / "twinwake")
    if (REPO_ROOT / "vendor" / "twinwake" / "lib").is_dir()
    else (RUNTIME_FALLBACK_DIR / "vendor" / "twinwake")
)
DEFAULT_WORKER_PATH = (
    (REPO_ROOT / "engine" / "worker.mjs")
    if (REPO_ROOT / "engine" / "worker.mjs").is_file()
    else (RUNTIME_FALLBACK_DIR / "engine" / "worker.mjs")
)
FLASH_RETRIEVE_MODEL = "deepseek-v4.1-flash"
# Benchmark 2.2 prices.json (prices-2.2.0, usd_cny = 7.2) rates for deepseek-v4.1-flash:
FLASH_INPUT_CNY_PER_MTOK = 1.296
FLASH_OUTPUT_CNY_PER_MTOK = 5.184
BUDGET_SOFT_CNY_DEFAULT = 38.0
BUDGET_HARD_CNY_DEFAULT = 44.0
BUDGET_CEILING_CNY = 50.0


def ensure_bench22_importable(bench_root=None):
    """Locate and prepend optional pylibs and bench22 harness directory onto sys.path."""
    pylibs_env = os.environ.get("BENCH22_PYLIBS", "").strip()
    if pylibs_env:
        for part in pylibs_env.split(os.pathsep):
            p = Path(part).expanduser().resolve()
            if p.is_dir() and str(p) not in sys.path:
                sys.path.insert(0, str(p))

    candidates = []
    for raw in (
        bench_root,
        os.environ.get("BENCH22_HARNESS"),
        os.environ.get("BENCH22_ROOT"),
    ):
        if raw:
            p = Path(raw).expanduser().resolve()
            candidates.extend([p, p / "harness", p / "benchmark-2.2" / "harness"])

    cwd = Path.cwd().resolve()
    candidates.extend(
        [
            cwd / "harness",
            cwd / "benchmark-2.2" / "harness",
            REPO_ROOT.parent / "chat-memory-benchmark" / "benchmark-2.2" / "harness",
        ]
    )

    for cand in candidates:
        if (cand / "bench22" / "systems.py").is_file():
            s = str(cand)
            if s not in sys.path:
                sys.path.insert(0, s)
            return s
    return None


ensure_bench22_importable()

try:
    from bench22.systems import Retrieval as _BenchRetrieval  # type: ignore
    from bench22.systems import System as _BenchSystem  # type: ignore
except ImportError:

    class _BenchRetrieval:
        def __init__(self, prompt, used_turns, meta=None):
            self.prompt = prompt
            self.used_turns = list(used_turns)
            self.meta = meta or {}

    class _BenchSystem:
        name = "base"

        def ingest(self, turn):
            raise NotImplementedError

        def retrieve(self, question, now, cutoff_turn, item_id=None):
            raise NotImplementedError

        def mark(self):
            return len(getattr(self, "turns", []))

        def rewind(self, token):
            raise NotImplementedError


def _strip_reasoning_and_fences(raw_text):
    t = str(raw_text or "").strip()
    if not t:
        return ""
    t = re.sub(r"<think>.*?</think>", "", t, flags=re.S).strip()
    m = re.search(r"```(?:json)?\s*(.*?)```", t, flags=re.S | re.I)
    if m:
        t = m.group(1).strip()
    return t


def _coerce_turn_int(val):
    if isinstance(val, bool):
        return None
    if isinstance(val, int):
        return val if val >= 1 else None
    if isinstance(val, float) and val.is_integer():
        iv = int(val)
        return iv if iv >= 1 else None
    s = str(val or "").strip()
    m = re.search(r"(\d+)", s)
    if m:
        iv = int(m.group(1))
        return iv if iv >= 1 else None
    return None


def _parse_stage1_queries(raw_text):
    t = _strip_reasoning_and_fences(raw_text)
    if not t:
        return []
    t = re.sub(r"^(?:关键词|检索词|扩展词|输出)\s*[：:]\s*", "", t)
    parts = re.split(r"[\s,，、；;|/\r\n]+", t)
    cleaned = []
    seen = set()
    for p in parts:
        tok = p.strip().strip("\"'`[]{}()（）【】「」")
        if not tok or len(tok) > 20:
            continue
        if tok in seen:
            continue
        seen.add(tok)
        cleaned.append(tok)
        if len(cleaned) >= 14:
            break
    if not cleaned:
        return []
    step = 5 if len(cleaned) > 12 else 4
    return [" ".join(cleaned[i : i + step]) for i in range(0, len(cleaned), step)][:3]


def _parse_stage2_selection(raw_text, natural_mode=False):
    t = _strip_reasoning_and_fences(raw_text)
    if not t:
        return None

    parsed = None
    try:
        parsed = json.loads(t)
    except Exception:
        s_obj, e_obj = t.find("{"), t.rfind("}")
        if s_obj >= 0 and e_obj > s_obj:
            try:
                parsed = json.loads(t[s_obj : e_obj + 1])
            except Exception:
                parsed = None
        if parsed is None and not natural_mode:
            s_arr, e_arr = t.find("["), t.rfind("]")
            if s_arr >= 0 and e_arr > s_arr:
                try:
                    parsed = json.loads(t[s_arr : e_arr + 1])
                except Exception:
                    parsed = None

    valid_nat_modes = {"NONE", "PROACTIVE_DUE", "APPLY_MEMORY", "HEDGE_UNCERTAIN"}
    if natural_mode:
        if isinstance(parsed, dict):
            mode_val = str(parsed.get("mode") or "").upper().strip()
            if mode_val in valid_nat_modes:
                keep_raw = parsed.get("keep_clusters")
                keep_list = (
                    [str(x).upper().strip() for x in keep_raw if str(x).strip()]
                    if isinstance(keep_raw, list)
                    else []
                )
                cue_val = str(parsed.get("cue") or "").strip()[:48]
                return {"mode": mode_val, "keep_clusters": keep_list, "cue": cue_val}
        m_mode = re.search(r'"mode"\s*:\s*"([A-Za-z_]+)"', t)
        if m_mode and m_mode.group(1).upper() in valid_nat_modes:
            mode_val = m_mode.group(1).upper()
            m_keep = re.search(r'"keep_clusters"\s*:\s*\[([^\]]*)\]', t)
            keep_list = re.findall(r"(?:M_[A-Z]+|[DM])\d+", m_keep.group(1).upper()) if m_keep else []
            m_cue = re.search(r'"cue"\s*:\s*"([^"]*)"', t)
            cue_val = m_cue.group(1).strip()[:48] if m_cue else ""
            return {"mode": mode_val, "keep_clusters": keep_list, "cue": cue_val}
        return None

    if isinstance(parsed, dict):
        raw_ids = parsed.get("ids") if isinstance(parsed.get("ids"), list) else []
        raw_due = parsed.get("due_ids") if isinstance(parsed.get("due_ids"), list) else []
        raw_pts = parsed.get("points") if isinstance(parsed.get("points"), list) else []
        ids = [x for x in (_coerce_turn_int(v) for v in raw_ids) if x is not None]
        due_ids = [x for x in (_coerce_turn_int(v) for v in raw_due) if x is not None]
        points = [str(p).strip()[:85] for p in raw_pts if str(p).strip()][:3]
        raw_link = parsed.get("link")
        link = str(raw_link).strip()[:64] if isinstance(raw_link, str) and raw_link.strip() else ""
        raw_must = parsed.get("must") if isinstance(parsed.get("must"), list) else []
        must = [
            str(m).strip()[:48]
            for m in raw_must
            if isinstance(m, (str, int, float)) and not isinstance(m, bool) and str(m).strip()
        ][:4]
        raw_avoid = parsed.get("avoid")
        avoid = str(raw_avoid).strip()[:48] if isinstance(raw_avoid, str) and raw_avoid.strip() else ""
        explicit_none = "ids" in parsed and len(ids) == 0 and len(due_ids) == 0
        explicit_no_due = isinstance(parsed.get("due_ids"), list) and len(due_ids) == 0
        out = {
            "ids": ids,
            "due_ids": due_ids,
            "explicit_none": explicit_none,
            "explicit_no_due": explicit_no_due,
            "points": points,
        }
        if link or must or avoid or ("link" in parsed or "must" in parsed or "avoid" in parsed):
            out["link"] = link
            out["must"] = must
            out["avoid"] = avoid
        return out

    if isinstance(parsed, list):
        ids = [x for x in (_coerce_turn_int(v) for v in parsed) if x is not None]
        return {"ids": ids, "due_ids": [], "explicit_none": len(ids) == 0, "explicit_no_due": False, "points": []}

    m_ids = re.search(r'"ids"\s*:\s*\[([^\]]*)\]', t)
    if m_ids:
        ids = [int(n) for n in re.findall(r"\d+", m_ids.group(1)) if int(n) >= 1]
        m_due = re.search(r'"due_ids"\s*:\s*\[([^\]]*)\]', t)
        due_ids = [int(n) for n in re.findall(r"\d+", m_due.group(1)) if int(n) >= 1] if m_due else []
        m_pts = re.search(r'"points"\s*:\s*\[([^\]]*)\]', t)
        points = [s.strip()[:85] for s in re.findall(r'"([^"]+)"', m_pts.group(1)) if s.strip()][:3] if m_pts else []
        m_link = re.search(r'"link"\s*:\s*"([^"]*)"', t)
        link = m_link.group(1).strip()[:64] if m_link and m_link.group(1).strip() else ""
        m_must = re.search(r'"must"\s*:\s*\[([^\]]*)\]', t)
        must = [s.strip()[:48] for s in re.findall(r'"([^"]+)"', m_must.group(1)) if s.strip()][:4] if m_must else []
        m_avoid = re.search(r'"avoid"\s*:\s*"([^"]*)"', t)
        avoid = m_avoid.group(1).strip()[:48] if m_avoid and m_avoid.group(1).strip() else ""
        out = {
            "ids": ids,
            "due_ids": due_ids,
            "explicit_none": len(ids) == 0 and len(due_ids) == 0,
            "explicit_no_due": bool(m_due) and len(due_ids) == 0,
            "points": points,
        }
        if link or must or avoid or m_link or m_must or m_avoid:
            out["link"] = link
            out["must"] = must
            out["avoid"] = avoid
        return out

    return None


def _parse_stage3_verification(raw_text):
    t = _strip_reasoning_and_fences(raw_text)
    if not t:
        return None
    parsed = None
    try:
        parsed = json.loads(t)
    except Exception:
        s_obj, e_obj = t.find("{"), t.rfind("}")
        if s_obj >= 0 and e_obj > s_obj:
            try:
                parsed = json.loads(t[s_obj : e_obj + 1])
            except Exception:
                parsed = None
    slot_keys = ("premise_fix", "date_calc", "plan_or_rule", "agg_tally")
    if isinstance(parsed, dict):
        raw_keep = parsed.get("keep_ids")
        if not isinstance(raw_keep, list):
            raw_keep = parsed.get("ids") if isinstance(parsed.get("ids"), list) else []
        raw_due = parsed.get("due_ids") if isinstance(parsed.get("due_ids"), list) else []
        raw_brief = parsed.get("brief") if isinstance(parsed.get("brief"), list) else []
        keep_ids = [x for x in (_coerce_turn_int(v) for v in raw_keep) if x is not None]
        due_ids = [x for x in (_coerce_turn_int(v) for v in raw_due) if x is not None]
        brief = [str(b).strip()[:95] for b in raw_brief if str(b).strip()][:4]
        out = {
            "keep_ids": keep_ids,
            "due_ids": due_ids,
            "brief": brief,
            "explicit_none": ("keep_ids" in parsed or "ids" in parsed) and len(keep_ids) == 0 and len(due_ids) == 0,
        }
        for k in slot_keys:
            v = parsed.get(k)
            out[k] = str(v).strip()[:120] if isinstance(v, str) and v.strip() else ""
        return out

    m_keep = re.search(r'"(?:keep_ids|ids)"\s*:\s*\[([^\]]*)\]', t)
    m_brief = re.search(r'"brief"\s*:\s*\[([^\]]*)\]', t)
    if m_keep or m_brief:
        keep_ids = [int(n) for n in re.findall(r"\d+", m_keep.group(1)) if int(n) >= 1] if m_keep else []
        m_due = re.search(r'"due_ids"\s*:\s*\[([^\]]*)\]', t)
        due_ids = [int(n) for n in re.findall(r"\d+", m_due.group(1)) if int(n) >= 1] if m_due else []
        brief = [s.strip()[:95] for s in re.findall(r'"([^"]+)"', m_brief.group(1)) if s.strip()][:4] if m_brief else []
        out = {
            "keep_ids": keep_ids,
            "due_ids": due_ids,
            "brief": brief,
            "explicit_none": len(keep_ids) == 0 and len(due_ids) == 0,
        }
        for k in slot_keys:
            ms = re.search(rf'"{k}"\s*:\s*"([^"]*)"', t)
            out[k] = ms.group(1).strip()[:120] if ms and ms.group(1).strip() else ""
        return out
    return None


class TwinWakeSystem(_BenchSystem):
    name = "twinwake"
    _OFFLINE_GW_BASES = set()
    _BUDGET_LOCK = threading.Lock()
    _RUN_BUDGETS = {}

    def __init__(
        self,
        gw=None,
        *,
        config=None,
        core_dir=None,
        worker_path=None,
        node_bin=None,
        batch_size=500,
        leaky=False,
    ):
        self.gw = gw
        self.leaky = bool(leaky)
        self.config = dict(config or {})
        self.config.setdefault("mode", "v22-r18-1")
        self.config.setdefault("maxRecords", 50000)
        self.budget_soft_cny = float(
            self.config.get("budgetSoftCny", os.environ.get("TWINWAKE_BUDGET_SOFT_CNY", BUDGET_SOFT_CNY_DEFAULT))
        )
        self.budget_hard_cny = float(
            self.config.get("budgetHardCny", os.environ.get("TWINWAKE_BUDGET_HARD_CNY", BUDGET_HARD_CNY_DEFAULT))
        )
        self._budget_key = self._resolve_budget_key(gw)
        self._soft_warned = False
        self._hard_warned = False
        self.core_dir = str(
            Path(core_dir or os.environ.get("TWINWAKE_DIR") or DEFAULT_VENDOR_DIR).resolve()
        )
        self.worker_path = str(
            Path(worker_path or os.environ.get("TWINWAKE_WORKER") or DEFAULT_WORKER_PATH).resolve()
        )
        self.node_bin = node_bin or os.environ.get("NODE_BIN", "node")
        self.batch_size = max(1, int(batch_size))

        self.turns = []
        self._pending = []
        self._synced_len = 0
        self._tail_active = False
        self._had_retrieve_in_tail = False
        self._live_script_step = 0
        self._gw_offline = False
        self._companion_locked = False
        self._req_id = 0
        self._lock = threading.Lock()
        self._stderr_tail = collections.deque(maxlen=80)
        self._stderr_thread = None
        self._proc = None
        self._closed = False

        self._start_worker()
        atexit.register(self.close)

    def _drain_stderr(self, stream):
        debug = os.environ.get("TWINWAKE_DEBUG_STDERR") == "1"
        try:
            for line in iter(stream.readline, ""):
                if not line:
                    break
                text = line.rstrip("\r\n")
                self._stderr_tail.append(text)
                if debug:
                    sys.stderr.write(f"[twinwake:worker] {text}\n")
                    sys.stderr.flush()
        except Exception:
            pass

    def _recent_stderr(self):
        return "\n".join(self._stderr_tail)[-800:]

    def _start_worker(self):
        if not os.path.isfile(self.worker_path):
            raise FileNotFoundError(f"Worker script not found: {self.worker_path}")
        if not os.path.isdir(self.core_dir):
            raise FileNotFoundError(f"TwinWake core directory not found: {self.core_dir}")
        env = os.environ.copy()
        env["TWINWAKE_DIR"] = self.core_dir
        self._proc = subprocess.Popen(
            [self.node_bin, self.worker_path],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
            env=env,
        )
        self._stderr_thread = threading.Thread(
            target=self._drain_stderr,
            args=(self._proc.stderr,),
            name="twinwake-stderr-drain",
            daemon=True,
        )
        self._stderr_thread.start()
        self._rpc({"op": "init", "config": self.config})

    def _rpc(self, payload):
        with self._lock:
            if self._closed or self._proc is None or self._proc.poll() is not None:
                raise RuntimeError(
                    f"TwinWake Node worker is not running. {self._recent_stderr()}"
                )
            self._req_id += 1
            req = dict(payload)
            req["id"] = self._req_id
            line = json.dumps(req, ensure_ascii=False)
            self._proc.stdin.write(line + "\n")
            self._proc.stdin.flush()
            resp_line = self._proc.stdout.readline()
            if not resp_line:
                raise RuntimeError(
                    f"TwinWake Node worker closed stdout unexpectedly. {self._recent_stderr()}"
                )
            resp = json.loads(resp_line)
            if not resp.get("ok"):
                raise RuntimeError(
                    f"TwinWake worker error ({req.get('op')}): {resp.get('error')}"
                )
            return resp

    def flush(self):
        """Flush buffered ingest() turns to the persistent Node worker."""
        if not self._pending:
            return
        pending = self._pending
        self._pending = []
        if self.config.get("mode", "v22-r18-1") in ("v22-r14", "v22-r14-1", "v22-r15", "v22-r16", "v22-r17", "v22-r18", "v22-r18-1", "v22-r19") and not self._companion_locked:
            # Corpus-derived companion name needs the whole visible prefix before any record is indexed.
            pre = self._rpc({"op": "prescan", "users": [str(t.get("user", "")) for t in pending]})
            self._companion_locked = bool(pre.get("locked"))
        for i in range(0, len(pending), self.batch_size):
            chunk = pending[i : i + self.batch_size]
            self._rpc({"op": "ingest_batch", "turns": chunk})
            self._synced_len += len(chunk)

    def begin_tail(self):
        """Official bench22.natural hook marking the start of post-cutoff tail/live turns."""
        self.flush()
        self._tail_active = True
        self._had_retrieve_in_tail = False
        self._live_script_step = 0
        self._rpc({"op": "begin_tail"})

    def ingest(self, turn):
        t = {
            "turn": int(turn["turn"]),
            "time": str(turn["time"]),
            "user": str(turn.get("user", "")),
            "assistant": str(turn.get("assistant", "")),
        }
        if self._tail_active and self._had_retrieve_in_tail:
            self._live_script_step += 1
        self.turns.append(t)
        self._pending.append(t)

    def mark(self):
        return len(self.turns)

    def rewind(self, token):
        tok = int(token)
        if tok < 0 or tok > len(self.turns):
            raise ValueError(f"Invalid rewind token {tok} (turns={len(self.turns)})")
        del self.turns[tok:]
        self._had_retrieve_in_tail = False
        self._live_script_step = 0
        if self._synced_len <= tok and not self._tail_active:
            keep_pending = tok - self._synced_len
            del self._pending[keep_pending:]
        else:
            if self._synced_len < tok:
                keep_pending = tok - self._synced_len
                del self._pending[keep_pending:]
                self.flush()
            else:
                self._pending.clear()
            self._rpc({"op": "rewind", "token": tok})
            self._synced_len = tok
            self._tail_active = False

    @staticmethod
    def _resolve_budget_key(gw):
        if gw is None:
            return None
        for attr in ("run_id", "run", "run_name"):
            val = getattr(gw, attr, None)
            if val:
                base = getattr(gw, "base", "") or ""
                return ("run", str(base), str(val))
        return ("gw", id(gw))

    def _get_budget_ledger(self):
        key = self._budget_key
        if key is None:
            return None
        with self._BUDGET_LOCK:
            entry = self._RUN_BUDGETS.get(key)
            if entry is None:
                entry = {"sys_cny": 0.0, "eval_est_cny": 0.0, "calls": 0, "items": 0}
                self._RUN_BUDGETS[key] = entry
            return entry

    def _record_sys_usage(self, messages, content, usage):
        ledger = self._get_budget_ledger()
        if ledger is None:
            return 0.0
        usage = usage if isinstance(usage, dict) else {}
        in_tok = usage.get("prompt_tokens")
        if in_tok is None:
            in_tok = usage.get("input_tokens")
        if in_tok is None:
            in_chars = sum(len(str(m.get("content", ""))) for m in (messages or []))
            in_tok = max(1, int(in_chars * 0.85))
        out_tok = usage.get("completion_tokens")
        if out_tok is None:
            out_tok = usage.get("output_tokens")
        if out_tok is None:
            out_tok = max(0, int(len(str(content or "")) * 0.85))
        cost = (float(in_tok) * FLASH_INPUT_CNY_PER_MTOK + float(out_tok) * FLASH_OUTPUT_CNY_PER_MTOK) / 1_000_000.0
        with self._BUDGET_LOCK:
            ledger["sys_cny"] += cost
            ledger["calls"] += 1
        return cost

    def _record_eval_item_estimate(self, prompt_text):
        ledger = self._get_budget_ledger()
        if ledger is None:
            return 0.0
        # Conservative downstream ANSWER_MODEL + JUDGE_MODEL estimate (deepseek-v4.1-flash prices.json rates)
        est_in_tok = max(400, int(len(str(prompt_text or "")) * 0.85)) + 1020
        est_out_tok = 340
        cost = (est_in_tok * FLASH_INPUT_CNY_PER_MTOK + est_out_tok * FLASH_OUTPUT_CNY_PER_MTOK) / 1_000_000.0
        with self._BUDGET_LOCK:
            ledger["eval_est_cny"] += cost
            ledger["items"] += 1
        return cost

    def estimated_run_cost_cny(self):
        ledger = self._get_budget_ledger()
        tracked = 0.0
        if ledger is not None:
            with self._BUDGET_LOCK:
                tracked = float(ledger["sys_cny"]) + float(ledger["eval_est_cny"])
        gw_reported = 0.0
        for attr in ("total_cost_cny", "cost_cny", "spent_cny"):
            val = getattr(self.gw, attr, None)
            if isinstance(val, (int, float)):
                gw_reported = max(gw_reported, float(val))
        return max(tracked, gw_reported)

    def budget_state(self):
        est = self.estimated_run_cost_cny()
        if est >= self.budget_hard_cny:
            tier = "hard"
        elif est >= self.budget_soft_cny:
            tier = "soft"
        else:
            tier = "normal"
        ledger = self._get_budget_ledger()
        with self._BUDGET_LOCK:
            sys_cny = float(ledger["sys_cny"]) if ledger else 0.0
            eval_cny = float(ledger["eval_est_cny"]) if ledger else 0.0
            calls = int(ledger["calls"]) if ledger else 0
            items = int(ledger["items"]) if ledger else 0
        return {
            "tier": tier,
            "estimated_total_cny": round(est, 6),
            "sys_cny": round(sys_cny, 6),
            "eval_est_cny": round(eval_cny, 6),
            "soft_cny": self.budget_soft_cny,
            "hard_cny": self.budget_hard_cny,
            "ceiling_cny": BUDGET_CEILING_CNY,
            "calls": calls,
            "items": items,
        }

    def _can_use_gateway(self):
        if self.gw is None or self._gw_offline:
            return False
        if os.environ.get("TWINWAKE_OFFLINE") == "1":
            return False
        base = getattr(self.gw, "base", None)
        if base and base in self._OFFLINE_GW_BASES:
            return False
        return True

    def _call_flash_retrieve(self, messages, tag, max_tokens=180):
        try:
            resp = self.gw.chat(
                FLASH_RETRIEVE_MODEL,
                messages,
                "retrieve",
                tag,
                temperature=0,
                max_tokens=max_tokens,
                thinking={"type": "disabled"},
            )
            choices = resp.get("choices") or []
            if not choices:
                self._record_sys_usage(messages, "", resp.get("usage"))
                return ""
            msg = choices[0].get("message") or {}
            content = str(msg.get("content") or "")
            self._record_sys_usage(messages, content, resp.get("usage"))
            return content
        except Exception as exc:
            err_str = str(exc)
            if exc.__class__.__name__ == "CeilingExceeded" or "RUN_COST_CEILING" in err_str:
                raise
            if any(
                k in err_str or k in exc.__class__.__name__
                for k in ("ConnectionRefused", "WinError 10061", "Errno 111", "Errno 61", "urlopen error")
            ):
                self._gw_offline = True
                base = getattr(self.gw, "base", None)
                if base:
                    self._OFFLINE_GW_BASES.add(base)
            return None

    def _retrieve_deterministic(self, q_str, now_str, cutoff, is_leaky, step):
        return self._rpc(
            {
                "op": "retrieve",
                "question": q_str,
                "now": now_str,
                "cutoff_turn": cutoff,
                "leaky": is_leaky,
                "liveScriptStep": step,
            }
        )

    def retrieve(self, question, now, cutoff_turn, item_id=None):
        # Strictly ignore item_id per RULES.md §4 (never inspect or transmit exam IDs).
        del item_id
        self.flush()
        is_leaky = bool(getattr(self, "leaky", False))
        cutoff = int(cutoff_turn)
        q_str = str(question)
        now_str = str(now)
        step = int(self._live_script_step)

        mode_name = self.config.get("mode", "v22-r18-1")
        is_r9 = mode_name in ("v22-r9", "v22-r10")
        is_r8 = mode_name in ("v22-r8", "v22-r9", "v22-r10", "v22-r11", "v22-r14", "v22-r14-1", "v22-r15", "v22-r16", "v22-r17", "v22-r18", "v22-r18-1", "v22-r19")
        supported_llm_modes = ("v22-r5", "v22-r6", "v22-r7", "v22-r8", "v22-r9", "v22-r10", "v22-r11", "v22-r14", "v22-r14-1", "v22-r15", "v22-r16", "v22-r17", "v22-r18", "v22-r18-1", "v22-r19")

        # Run-level cost circuit breaker before gateway ¥50 ceiling (soft ¥38 -> economy / local-only; hard ¥44 -> force local-only).
        budget_tier = "normal"
        budget_est_before = 0.0
        if not is_leaky and self._can_use_gateway():
            budget_est_before = self.estimated_run_cost_cny()
            if budget_est_before >= self.budget_hard_cny:
                budget_tier = "hard"
                if not self._hard_warned:
                    self._hard_warned = True
                    sys.stderr.write(
                        f"[twinwake:budget] HARD circuit breaker triggered (est=¥{budget_est_before:.2f} >= ¥{self.budget_hard_cny:.2f}); forcing local-only skipLlm.\n"
                    )
                    sys.stderr.flush()
            elif budget_est_before >= self.budget_soft_cny:
                budget_tier = "soft"
                if not self._soft_warned:
                    self._soft_warned = True
                    sys.stderr.write(
                        f"[twinwake:budget] SOFT threshold reached (est=¥{budget_est_before:.2f} >= ¥{self.budget_soft_cny:.2f}); forcing local-only economy skipLlm.\n"
                    )
                    sys.stderr.flush()

        if is_leaky or not self._can_use_gateway() or mode_name not in supported_llm_modes or budget_tier in ("soft", "hard"):
            resp = self._retrieve_deterministic(q_str, now_str, cutoff, is_leaky, step)
            if budget_tier in ("soft", "hard"):
                meta_obj = resp.setdefault("meta", {})
                meta_obj["budget_guard"] = "hard_local_only" if budget_tier == "hard" else "soft_local_only"
                meta_obj["budget_est_cny"] = round(budget_est_before, 4)
        else:
            prep = self._rpc(
                {
                    "op": "prepare_r5",
                    "question": q_str,
                    "now": now_str,
                    "cutoff_turn": cutoff,
                    "liveScriptStep": step,
                }
            )
            if prep.get("skipLlm"):
                resp = prep["result"]
            else:
                expanded_queries = []
                s2 = prep
                if prep.get("needsStage1"):
                    s1_raw = self._call_flash_retrieve(
                        prep["stage1Messages"], tag="r5-qexp", max_tokens=(72 if is_r8 else 96)
                    )
                    if s1_raw is None and not self._can_use_gateway():
                        resp = self._retrieve_deterministic(q_str, now_str, cutoff, False, step)
                        s2 = None
                    else:
                        expanded_queries = _parse_stage1_queries(s1_raw) if s1_raw else []
                        s2 = self._rpc(
                            {
                                "op": "build_stage2_r5",
                                "question": q_str,
                                "now": now_str,
                                "cutoff_turn": cutoff,
                                "liveScriptStep": step,
                                "expandedQueries": expanded_queries,
                            }
                        )

                if s2 is not None:
                    if s2.get("skipLlm"):
                        resp = s2["result"]
                    else:
                        nat_mode = bool(s2.get("naturalMode"))
                        merged_s3 = bool(s2.get("mergedStage3")) and not nat_mode
                        s2_tag = s2.get("stage2Tag") or ("r5-nat-gate" if nat_mode else "r5-pin")
                        s2_max_tok = int(s2.get("stage2MaxTokens") or (180 if nat_mode else (340 if is_r8 else 180)))
                        s2_raw = self._call_flash_retrieve(
                            s2["stage2Messages"], tag=s2_tag, max_tokens=s2_max_tok
                        )
                        if merged_s3:
                            verification = (
                                _parse_stage3_verification(s2_raw)
                                if s2_raw is not None
                                else None
                            )
                            if verification is None:
                                resp = self._retrieve_deterministic(q_str, now_str, cutoff, False, step)
                            else:
                                merged_sel = {
                                    "ids": verification.get("keep_ids", []),
                                    "due_ids": verification.get("due_ids", []),
                                    "explicit_none": bool(verification.get("explicit_none")),
                                }
                                resp = self._rpc(
                                    {
                                        "op": "finalize_r9",
                                        "question": q_str,
                                        "now": now_str,
                                        "cutoff_turn": cutoff,
                                        "liveScriptStep": step,
                                        "expandedQueries": expanded_queries,
                                        "selection": merged_sel,
                                        "verification": verification,
                                    }
                                )
                        else:
                            selection = (
                                _parse_stage2_selection(s2_raw, natural_mode=nat_mode)
                                if s2_raw is not None
                                else None
                            )
                            if selection is None:
                                resp = self._retrieve_deterministic(q_str, now_str, cutoff, False, step)
                            elif is_r9 and not nat_mode:
                                s3 = self._rpc(
                                    {
                                        "op": "build_stage3_r9",
                                        "question": q_str,
                                        "now": now_str,
                                        "cutoff_turn": cutoff,
                                        "liveScriptStep": step,
                                        "expandedQueries": expanded_queries,
                                        "selection": selection,
                                    }
                                )
                                if s3.get("skipStage3"):
                                    resp = s3["result"]
                                else:
                                    s3_tag = s3.get("stage3Tag") or "r9-verify"
                                    s3_max_tok = int(s3.get("stage3MaxTokens") or 420)
                                    s3_raw = self._call_flash_retrieve(
                                        s3["stage3Messages"], tag=s3_tag, max_tokens=s3_max_tok
                                    )
                                    verification = (
                                        _parse_stage3_verification(s3_raw)
                                        if s3_raw is not None
                                        else None
                                    )
                                    if verification is None:
                                        resp = self._rpc(
                                            {
                                                "op": "finalize_r5",
                                                "question": q_str,
                                                "now": now_str,
                                                "cutoff_turn": cutoff,
                                                "liveScriptStep": step,
                                                "expandedQueries": expanded_queries,
                                                "selection": selection,
                                            }
                                        )
                                    else:
                                        resp = self._rpc(
                                            {
                                                "op": "finalize_r9",
                                                "question": q_str,
                                                "now": now_str,
                                                "cutoff_turn": cutoff,
                                                "liveScriptStep": step,
                                                "expandedQueries": expanded_queries,
                                                "selection": selection,
                                                "verification": verification,
                                            }
                                        )
                            else:
                                resp = self._rpc(
                                    {
                                        "op": "finalize_r5",
                                        "question": q_str,
                                        "now": now_str,
                                        "cutoff_turn": cutoff,
                                        "liveScriptStep": step,
                                        "expandedQueries": expanded_queries,
                                        "selection": selection,
                                    }
                                )

        if self._tail_active:
            self._had_retrieve_in_tail = True
        if self.gw is not None and not is_leaky:
            self._record_eval_item_estimate(resp.get("prompt", ""))
        used = [int(t) for t in resp.get("used_turns", [])]
        if not is_leaky:
            used = [t for t in used if t <= cutoff]
        try:
            from bench22.systems import Retrieval as LiveRetrieval  # type: ignore
        except ImportError:
            LiveRetrieval = _BenchRetrieval
        return LiveRetrieval(resp["prompt"], used, resp.get("meta") or {})

    def debug_state(self):
        self.flush()
        return self._rpc({"op": "debug_state"})["state"]

    def verify_parity(self, question, now, cutoff_turn):
        self.flush()
        return self._rpc(
            {
                "op": "verify_parity",
                "question": str(question),
                "now": str(now),
                "cutoff_turn": int(cutoff_turn),
            }
        )

    def close(self):
        if self._closed:
            return
        self._closed = True
        proc = self._proc
        self._proc = None
        if proc is not None and proc.poll() is None:
            try:
                proc.stdin.write(json.dumps({"op": "shutdown"}) + "\n")
                proc.stdin.flush()
                proc.wait(timeout=3)
            except Exception:
                try:
                    proc.terminate()
                    proc.wait(timeout=2)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
            finally:
                for stream in (proc.stdin, proc.stdout, proc.stderr):
                    try:
                        if stream:
                            stream.close()
                    except Exception:
                        pass

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass


def register_twinwake(name="twinwake", registry=None, **kwargs):
    """Register TwinWakeSystem in bench22.systems.REGISTRY without modifying harness files."""
    if registry is None:
        ensure_bench22_importable()
        from bench22.systems import REGISTRY as target_registry  # type: ignore
    else:
        target_registry = registry

    def _factory(gw):
        inst = TwinWakeSystem(gw, **kwargs)
        inst.name = name
        return inst

    target_registry[name] = _factory
    return name
