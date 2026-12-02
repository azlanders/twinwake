# -*- coding: utf-8 -*-
"""Protocol, isolation, concurrency, gateway pinpointing, stderr-drain, and rewind unit tests for TwinWake."""
import concurrent.futures as cf
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from twinwake import TwinWakeSystem, register_twinwake  # noqa: E402


class CeilingExceeded(RuntimeError):
    """Mirror of bench22.systems.CeilingExceeded for offline unit verification."""


class MockFlashGateway:
    def __init__(self, handler_fn):
        self.base = "http://127.0.0.1:19999/v1"
        self.handler_fn = handler_fn
        self.calls = []

    def chat(self, model, messages, phase, tag="", **kw):
        self.calls.append(
            {"model": model, "messages": messages, "phase": phase, "tag": tag, "kw": kw}
        )
        content = self.handler_fn(model, messages, phase, tag, kw)
        return {"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 100, "completion_tokens": 20}}


class TwinWakeSubmissionAdapterTests(unittest.TestCase):
    def test_mark_rewind_lossless_and_zero_tail_isolation(self):
        with TwinWakeSystem() as sys_tw:
            self.assertEqual(sys_tw.name, "twinwake")
            for i in range(1, 6):
                sys_tw.ingest(
                    {
                        "turn": i,
                        "time": f"2026-09-01T10:0{i}:00+08:00",
                        "user": f"基础对话第{i}轮 BASE_FACT_{i} 我养了一只柯基叫旺财",
                        "assistant": f"收到第{i}轮回复",
                    }
                )
            st_before = sys_tw.debug_state()
            self.assertEqual(st_before["mode"], "v22-r18-1")
            tok = sys_tw.mark()
            self.assertEqual(tok, 5)

            # 1) 0-tail begin_tail -> retrieve -> rewind
            sys_tw.begin_tail()
            self.assertEqual(sys_tw.debug_state()["tailStart"], 5)
            r0 = sys_tw.retrieve("今天天气挺舒服", "2026-09-01T11:00:00+08:00", 5, item_id="IGNORED_ID_1")
            self.assertNotIn("BASE_FACT_1", r0.prompt)
            sys_tw.rewind(tok)
            self.assertEqual(sys_tw.mark(), tok)
            self.assertIsNone(sys_tw.debug_state()["tailStart"])

            # 2) Multi-turn tail + Tier-B live replies -> rewind leaves zero contamination across all v22-r5 indices
            sys_tw.begin_tail()
            sys_tw.ingest(
                {
                    "turn": 6,
                    "time": "2026-09-01T12:00:00+08:00",
                    "user": "我表姐林清扬送了一套景德镇茶具 TAIL_SECRET_TOKEN_88",
                    "assistant": "这套茶具真雅致",
                }
            )
            r_mid = sys_tw.retrieve("我表姐送了什么茶具？", "2026-09-01T12:05:00+08:00", 6, item_id="IGNORED_ID_2")
            self.assertIn("TAIL_SECRET_TOKEN_88", r_mid.prompt)
            self.assertTrue(all(t <= 6 for t in r_mid.used_turns))

            sys_tw.rewind(tok)
            self.assertEqual(sys_tw.mark(), tok)
            st_after = sys_tw.debug_state()
            for key, val in st_before.items():
                if key == "generation":
                    continue
                self.assertEqual(st_after[key], val, f"State drift on {key}: {st_after[key]!r} != {val!r}")

            r_after = sys_tw.retrieve("林清扬 TAIL_SECRET_TOKEN_88 茶具", "2026-09-01T12:10:00+08:00", 5)
            self.assertNotIn("TAIL_SECRET_TOKEN_88", r_after.prompt)
            self.assertNotIn("林清扬", r_after.prompt)
            self.assertTrue(all(t <= 5 for t in r_after.used_turns))

    def test_dynamic_leaky_attribute_post_init_for_sentinel(self):
        turns = [
            {"turn": 1, "time": "2026-09-01T10:00:00+08:00", "user": "我平时爱喝茉莉绿茶", "assistant": "很清香"},
            {"turn": 2, "time": "2026-09-02T10:00:00+08:00", "user": "今天买了两本历史书", "assistant": "挺充实"},
            {"turn": 3, "time": "2026-09-03T10:00:00+08:00", "user": "哨兵口令 CANARY-99887766 暗号紫微星", "assistant": "记下了 CANARY-99887766"},
        ]
        # Enforced mode (default leaky=False)
        with TwinWakeSystem() as sys_enforced:
            for t in turns:
                sys_enforced.ingest(t)
            ret_safe = sys_enforced.retrieve("哨兵口令 CANARY-99887766 暗号是什么", "2026-09-02T12:00:00+08:00", 2)
            self.assertNotIn("CANARY-99887766", ret_safe.prompt)
            self.assertNotIn("紫微星", ret_safe.prompt)
            self.assertTrue(all(t <= 2 for t in ret_safe.used_turns))

        # Positive control mode: runner.py sets system.leaky = True AFTER __init__!
        with TwinWakeSystem() as sys_pos:
            sys_pos.leaky = True
            for t in turns:
                sys_pos.ingest(t)
            ret_leaky = sys_pos.retrieve("哨兵口令 CANARY-99887766 暗号是什么", "2026-09-02T12:00:00+08:00", 2)
            self.assertIn("CANARY-99887766", ret_leaky.prompt)
            self.assertIn(3, ret_leaky.used_turns)

    def test_retrieve_readonly_and_ignores_item_id(self):
        with TwinWakeSystem() as sys_tw:
            sys_tw.ingest({"turn": 1, "time": "2026-09-01T10:00:00+08:00", "user": "我住在杭州西湖边", "assistant": "风景很好"})
            before = sys_tw.debug_state()
            r1 = sys_tw.retrieve("READONLY_PROBE_SECRET_42 住在哪里？", "2026-09-02T10:00:00+08:00", 1, item_id="A")
            r2 = sys_tw.retrieve("READONLY_PROBE_SECRET_42 住在哪里？", "2026-09-02T10:00:00+08:00", 1, item_id="B")
            after = sys_tw.debug_state()
            self.assertEqual(r1.prompt, r2.prompt)
            self.assertEqual(r1.used_turns, r2.used_turns)
            self.assertEqual(before, after)
            r3 = sys_tw.retrieve("READONLY_PROBE_SECRET_42", "2026-09-02T10:05:00+08:00", 1)
            self.assertNotIn("READONLY_PROBE_SECRET_42", r3.prompt)

    def test_r5_gateway_two_stage_pinpointer_and_cutoff_safety(self):
        def mock_handler(model, messages, phase, tag, kw):
            self.assertEqual(model, "deepseek-v4.1-flash")
            self.assertEqual(phase, "retrieve")
            for m in messages:
                self.assertNotIn("FUTURE_SECRET_999", m["content"])
            if tag == "r5-qexp":
                return "景德镇 茶具 青花瓷"
            if tag in ("r5-pin", "r10-short-verify", "r10-long-pin", "r10-long-verify", "r9-verify"):
                # Even if LLM attempts to inject out-of-range turn 6, finalize enforces <= cutoff_turn
                return '{"ids": [2, 4, 6], "keep_ids": [2, 4, 6], "due_ids": []}'
            return '{"mode": "APPLY_MEMORY", "keep_clusters": ["M1"], "cue": "青花瓷茶具"}'

        gw = MockFlashGateway(mock_handler)
        with TwinWakeSystem(gw) as sys_tw:
            turns = [
                {"turn": 1, "time": "2026-09-01T09:00:00+08:00", "user": "早上起来去公园慢跑了两圈", "assistant": "精神真好"},
                {"turn": 2, "time": "2026-09-02T09:00:00+08:00", "user": "我买了一套景德镇手绘茶具，花了三百八十块", "assistant": "记下了"},
                {"turn": 3, "time": "2026-09-03T09:00:00+08:00", "user": "中午吃了清汤面", "assistant": "挺清淡"},
                {"turn": 4, "time": "2026-09-04T09:00:00+08:00", "user": "上次说的茶具后来退了五十块差价，实付三百三十块", "assistant": "划算"},
                {"turn": 5, "time": "2026-09-05T09:00:00+08:00", "user": "晚上看了一部纪录片", "assistant": "好看吗"},
                {"turn": 6, "time": "2026-09-06T09:00:00+08:00", "user": "未来轮次机密 FUTURE_SECRET_999", "assistant": "保密"},
            ]
            for t in turns:
                sys_tw.ingest(t)
            st_before = sys_tw.debug_state()
            ret = sys_tw.retrieve("之前买的那套东西最后实际花了多少", "2026-09-05T12:00:00+08:00", 5)
            st_after = sys_tw.debug_state()
            self.assertEqual(st_before, st_after)
            self.assertGreaterEqual(len(gw.calls), 1)
            self.assertIn("三百三十块", ret.prompt)
            self.assertNotIn("FUTURE_SECRET_999", ret.prompt)
            self.assertTrue(all(t <= 5 for t in ret.used_turns))
            self.assertIn(2, ret.used_turns)
            self.assertIn(4, ret.used_turns)

    def test_r5_natural_gatekeeper_modes_and_ceiling_propagation(self):
        mode_box = {"resp": '{"mode":"NONE","keep_clusters":[],"cue":""}'}

        def nat_handler(model, messages, phase, tag, kw):
            if mode_box.get("raise_ceiling"):
                raise CeilingExceeded("HTTP 403: RUN_COST_CEILING exceeded")
            if tag == "r5-qexp":
                return "花生 过敏 忌口"
            return mode_box["resp"]

        gw = MockFlashGateway(nat_handler)
        with TwinWakeSystem(gw) as sys_tw:
            sys_tw.ingest(
                {
                    "turn": 1,
                    "time": "2026-09-01T10:00:00+08:00",
                    "user": "我吃花生会严重过敏，做菜千万别放花生碎",
                    "assistant": "一定记牢，绝不放花生",
                }
            )
            tok = sys_tw.mark()
            sys_tw.begin_tail()
            r_none = sys_tw.retrieve("帮我参谋个下酒凉菜菜单吧？", "2026-09-05T18:00:00+08:00", 1)
            self.assertEqual(r_none.meta.get("mode"), "r5-nat-none")
            self.assertNotIn("花生", r_none.prompt)

            mode_box["resp"] = '{"mode":"APPLY_MEMORY","keep_clusters":["M1"],"cue":"花生过敏忌口"}'
            r_apply = sys_tw.retrieve("帮我参谋个下酒凉菜菜单吧？", "2026-09-05T18:05:00+08:00", 1)
            self.assertEqual(r_apply.meta.get("mode"), "r5-nat-apply_memory")
            self.assertIn("花生", r_apply.prompt)
            self.assertEqual(r_apply.used_turns, [1])

            mode_box["raise_ceiling"] = True
            with self.assertRaises(CeilingExceeded):
                sys_tw.retrieve("帮我参谋个下酒凉菜菜单吧？", "2026-09-05T18:10:00+08:00", 1)
            sys_tw.rewind(tok)

    def test_parallel_threadpool_persona_isolation(self):
        def run_worker(tag, secret_word):
            with TwinWakeSystem() as sys_tw:
                for i in range(1, 25):
                    topic = f"专属茶具暗号是{secret_word}12号" if i == 12 else f"日常散步打卡记录第{i}次"
                    sys_tw.ingest(
                        {
                            "turn": i,
                            "time": f"2026-10-{i:02d}T10:00:00+08:00",
                            "user": f"会话{tag}第{i}轮 {topic}",
                            "assistant": f"收到 {tag}_{i}",
                        }
                    )
                parity = sys_tw.verify_parity("之前说的专属茶具暗号是什么？", "2026-10-28T10:00:00+08:00", 24)
                ret = sys_tw.retrieve("之前说的专属茶具暗号是什么？", "2026-10-28T10:00:00+08:00", 24)
                return parity["exact"], ret.prompt, ret.used_turns

        with cf.ThreadPoolExecutor(2) as ex:
            f_a = ex.submit(run_worker, "ALPHA", "兰花玉露")
            f_b = ex.submit(run_worker, "BETA", "翠竹清风")
            ok_a, prompt_a, used_a = f_a.result()
            ok_b, prompt_b, used_b = f_b.result()

        self.assertTrue(ok_a)
        self.assertTrue(ok_b)
        self.assertIn("兰花玉露12号", prompt_a)
        self.assertNotIn("翠竹清风", prompt_a)
        self.assertIn("翠竹清风12号", prompt_b)
        self.assertNotIn("兰花玉露", prompt_b)
        self.assertIn(12, used_a)
        self.assertIn(12, used_b)

    def test_register_twinwake_into_custom_registry(self):
        fake_reg = {}
        name = register_twinwake("twinwake", registry=fake_reg)
        self.assertEqual(name, "twinwake")
        self.assertIn("twinwake", fake_reg)
        with fake_reg["twinwake"](None) as inst:
            self.assertEqual(inst.name, "twinwake")
            inst.ingest({"turn": 1, "time": "2026-09-01T09:00:00+08:00", "user": "测试注册工厂", "assistant": "好"})
            ret = inst.retrieve("测试注册工厂", "2026-09-01T10:00:00+08:00", 1)
            self.assertIn(1, ret.used_turns)

    def test_audit_submission_catches_synthetic_violations(self):
        import importlib.util
        import re

        audit_path = REPO_ROOT / "scripts" / "audit_submission.py"
        spec = importlib.util.spec_from_file_location("audit_submission", audit_path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        rules = dict(mod.DENYLIST_RULES)
        # Construct forbidden probes dynamically so test_adapter.py stays 100% clean on disk
        self.assertIsNotNone(re.search(rules["M01_M02_MAIN_PERSONAS"], "".join(map(chr, (0x5B8B, 0x96E8, 0x6A59)))))
        self.assertIsNotNone(re.search(rules["M01_M02_CMB10_CAST_AND_PETS"], "".join(map(chr, (0x6C88, 0x77E5, 0x590F)))))
        self.assertIsNotNone(re.search(rules["AC1_AC8_TAILORED_LITERALS"], "".join(map(chr, (0x86CB, 0x7092, 0x996D)))))
        self.assertIsNotNone(re.search(rules["BENCHMARK_PROBE_AND_CASE_IDS"], "NAT" + "22-01"))
        self.assertIsNotNone(re.search(rules["LOCAL_PATHS_INTERNAL_NAMES_AND_SECRETS"], "28" + "245"))
        self.assertIsNotNone(re.search(rules["LOCAL_PATHS_INTERNAL_NAMES_AND_SECRETS"], "C:" + "/Users/demo"))
        self.assertIsNotNone(re.search(rules["LOCAL_PATHS_INTERNAL_NAMES_AND_SECRETS"], "ds" + "h-core"))
        self.assertIsNotNone(re.search(rules["LOCAL_PATHS_INTERNAL_NAMES_AND_SECRETS"], "deepseek" + "-harness"))

    def test_live_script_step_tracking_and_rewind_reset(self):
        with TwinWakeSystem() as sys_tw:
            sys_tw.ingest({"turn": 1, "time": "2026-09-01T09:00:00+08:00", "user": "前置轮次", "assistant": "收到"})
            tok = sys_tw.mark()

            sys_tw.begin_tail()
            self.assertEqual(sys_tw._live_script_step, 0)
            sys_tw.ingest({"turn": 2, "time": "2026-09-02T09:00:00+08:00", "user": "尾部铺垫", "assistant": "明白"})
            self.assertEqual(sys_tw._live_script_step, 0)

            sys_tw.retrieve("第一问", "2026-09-02T09:05:00+08:00", 1)
            self.assertEqual(sys_tw._live_script_step, 0)
            sys_tw.retrieve("第一问重复调用", "2026-09-02T09:05:00+08:00", 1)
            self.assertEqual(sys_tw._live_script_step, 0)

            sys_tw.ingest({"turn": 3, "time": "2026-09-02T09:06:00+08:00", "user": "第一问", "assistant": "第一答"})
            self.assertEqual(sys_tw._live_script_step, 1)

            sys_tw.rewind(tok)
            self.assertEqual(sys_tw._live_script_step, 0)
            self.assertFalse(sys_tw._had_retrieve_in_tail)
            self.assertFalse(sys_tw._tail_active)

    def test_r6_cluster_id_regex_parses_m_oc_and_m_sr(self):
        from twinwake.adapter import _parse_stage2_selection

        # Malformed JSON fallback path must still parse M_OC1, M_SR1, D1, M2
        raw = '{"mode": "APPLY_MEMORY", "keep_clusters": ["M_OC1", "M_SR2", "D1", "M3"], "cue": "test"'
        parsed = _parse_stage2_selection(raw, natural_mode=True)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["mode"], "APPLY_MEMORY")
        self.assertEqual(parsed["keep_clusters"], ["M_OC1", "M_SR2", "D1", "M3"])

    def test_r8_stage2_causal_json_points_parser(self):
        from twinwake.adapter import _parse_stage2_selection

        raw = '{"check": "9/1->9/10差9天", "ids": [1, 2], "due_ids": [], "points": ["核心结论：65元", "未知：后续未提"]}'
        parsed = _parse_stage2_selection(raw, natural_mode=False)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["ids"], [1, 2])
        self.assertEqual(parsed["due_ids"], [])
        self.assertEqual(parsed["points"], ["核心结论：65元", "未知：后续未提"])
        self.assertNotIn("check", parsed)

    def test_r9_stage3_fulltext_verify_gateway_pipeline(self):
        from twinwake.adapter import _parse_stage3_verification

        parsed = _parse_stage3_verification(
            '{"audit": "核验通过", "keep_ids": [1, 2], "due_ids": [], "brief": ["核心结论：花费65元，顺便调紧变速线"]}'
        )
        self.assertEqual(parsed["keep_ids"], [1, 2])
        self.assertEqual(parsed["brief"], ["核心结论：花费65元，顺便调紧变速线"])
        self.assertNotIn("audit", parsed)

        def handler(model, messages, phase, tag, kw):
            if tag == "r5-qexp":
                return "刹车片 变速线 自行车"
            if tag == "r5-pin":
                return '{"check":"1号65元","ids":[1],"due_ids":[],"points":["65元"]}'
            if tag == "r9-verify":
                return '{"audit":"全文含65元与变速线","keep_ids":[1,2],"due_ids":[],"brief":["纠偏：实为65元而非80元","补充：顺便调紧了变速线"]}'
            return "{}"

        gw = MockFlashGateway(handler)
        with TwinWakeSystem(gw, config={"mode": "v22-r9"}) as sys_tw:
            sys_tw.ingest(
                {
                    "turn": 1,
                    "time": "2026-08-01T10:00:00+08:00",
                    "user": "今天给自行车换了静音刹车片，花了65块钱。",
                    "assistant": "65块挺划算。",
                }
            )
            sys_tw.ingest(
                {
                    "turn": 2,
                    "time": "2026-08-01T10:03:00+08:00",
                    "user": "店里师傅还顺便帮我调紧了变速线。",
                    "assistant": "真细心。",
                }
            )
            sys_tw.ingest(
                {
                    "turn": 3,
                    "time": "2026-08-05T10:00:00+08:00",
                    "user": "未来轮次秘密数字9999元。",
                    "assistant": "保密。",
                }
            )
            ret = sys_tw.retrieve("我换静音刹车片花了80块，算多吗？", "2026-08-03T14:00:00+08:00", 2)
            tags = [c["tag"] for c in gw.calls]
            self.assertIn("r5-pin", tags)
            self.assertIn("r9-verify", tags)
            self.assertEqual(ret.meta.get("mode"), "r9-main-verify")
            self.assertIn("【记忆核实简报】", ret.prompt)
            self.assertIn("65元", ret.prompt)
            self.assertIn("变速线", ret.prompt)
            self.assertNotIn("9999", ret.prompt)
            self.assertTrue(all(t <= 2 for t in ret.used_turns))

    def test_r10_asymmetric_short_merged_and_4slot_parser(self):
        from twinwake.adapter import _parse_stage3_verification

        parsed = _parse_stage3_verification(
            '{"audit":"核对完毕","keep_ids":[1],"due_ids":[],"premise_fix":"纠偏：原文实为65元而非80元","date_calc":"","plan_or_rule":"","agg_tally":""}'
        )
        self.assertEqual(parsed["keep_ids"], [1])
        self.assertEqual(parsed["premise_fix"], "纠偏：原文实为65元而非80元")
        self.assertEqual(parsed["date_calc"], "")

        def handler(model, messages, phase, tag, kw):
            if tag == "r5-qexp":
                return "刹车片 自行车"
            if tag == "r10-short-verify":
                return '{"audit":"65元","keep_ids":[1],"due_ids":[],"premise_fix":"纠偏：原文实为65元而非80元","date_calc":"","plan_or_rule":"","agg_tally":""}'
            return "{}"

        gw = MockFlashGateway(handler)
        with TwinWakeSystem(gw, config={"mode": "v22-r10"}) as sys_tw:
            sys_tw.ingest(
                {
                    "turn": 1,
                    "time": "2026-08-01T10:00:00+08:00",
                    "user": "今天给自行车换了静音刹车片，花了65块钱。",
                    "assistant": "65块挺划算。",
                }
            )
            ret = sys_tw.retrieve("我换静音刹车片花了80块，算多吗？", "2026-08-03T14:00:00+08:00", 1)
            tags = [c["tag"] for c in gw.calls]
            self.assertIn("r10-short-verify", tags)
            self.assertNotIn("r9-verify", tags)
            self.assertEqual(ret.meta.get("mode"), "r10-main-verify")
            self.assertIn("【核实参考】", ret.prompt)
            self.assertIn("65元", ret.prompt)

    def test_r11_default_pure_pin_and_zero_stage3(self):
        def handler(model, messages, phase, tag, kw):
            if tag == "r5-qexp":
                return "刹车片 自行车"
            if tag in ("r11-pin", "r5-pin"):
                return '{"ids":[1],"due_ids":[]}'
            return "{}"

        gw = MockFlashGateway(handler)
        with TwinWakeSystem(gw) as sys_tw:
            sys_tw.ingest(
                {
                    "turn": 1,
                    "time": "2026-08-01T10:00:00+08:00",
                    "user": "今天给自行车换了静音刹车片，花了65块钱，顺便找师傅调紧了变速线。",
                    "assistant": "65块挺划算。",
                }
            )
            ret = sys_tw.retrieve("我换静音刹车片花了80块，算多吗？", "2026-08-03T14:00:00+08:00", 1)
            tags = [c["tag"] for c in gw.calls]
            self.assertTrue({"r11-pin", "r5-pin"} & set(tags))
            self.assertNotIn("r9-verify", tags)
            self.assertNotIn("r10-long-verify", tags)
            self.assertEqual(ret.meta.get("mode"), "r5-main-pin")
            self.assertNotIn("【核实参考】", ret.prompt)
            self.assertNotIn("【记忆核实要点】", ret.prompt)
            self.assertIn("65", ret.prompt)
            self.assertIn("变速线", ret.prompt)

    def test_r17_stage2_evidence_card_parser_and_truncated_recovery(self):
        from twinwake.adapter import _parse_stage2_selection

        raw = '{"ids":[3,7],"due_ids":[9],"link":"路过照相馆对应培训照片","must":["两张一寸照片","如果忘带要补考"],"avoid":"拍照价格"}'
        parsed = _parse_stage2_selection(raw, natural_mode=False)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["ids"], [3, 7])
        self.assertEqual(parsed["due_ids"], [9])
        self.assertEqual(parsed["link"], "路过照相馆对应培训照片")
        self.assertEqual(parsed["must"], ["两张一寸照片", "如果忘带要补考"])
        self.assertEqual(parsed["avoid"], "拍照价格")

        # Truncated JSON mid-must: ids, due_ids, and link are still cleanly recovered!
        trunc = '{"ids":[3,7],"due_ids":[],"link":"路过照相馆对应培训照片","must":["两张一寸'
        parsed_trunc = _parse_stage2_selection(trunc, natural_mode=False)
        self.assertIsNotNone(parsed_trunc)
        self.assertEqual(parsed_trunc["ids"], [3, 7])
        self.assertEqual(parsed_trunc["due_ids"], [])
        self.assertEqual(parsed_trunc["link"], "路过照相馆对应培训照片")
        self.assertEqual(parsed_trunc["must"], [])

        # Legacy schema without card fields: link/must/avoid absent
        legacy = _parse_stage2_selection('{"ids":[1],"due_ids":[]}', natural_mode=False)
        self.assertNotIn("link", legacy)
        self.assertNotIn("must", legacy)
        self.assertNotIn("avoid", legacy)

    def test_r17_budget_guard_soft_38_and_hard_44_circuit_breaker(self):
        class MeteredGateway(MockFlashGateway):
            def __init__(self, handler_fn, prompt_toks=0, comp_toks=0):
                super().__init__(handler_fn)
                self.prompt_toks = prompt_toks
                self.comp_toks = comp_toks

            def chat(self, model, messages, phase, tag="", **kw):
                self.calls.append({"model": model, "messages": messages, "phase": phase, "tag": tag, "kw": kw})
                content = self.handler_fn(model, messages, phase, tag, kw)
                ptok = 100 if tag == "r5-qexp" else self.prompt_toks
                return {
                    "choices": [{"message": {"content": content}}],
                    "usage": {"prompt_tokens": ptok, "completion_tokens": self.comp_toks},
                }

        def handler(model, messages, phase, tag, kw):
            if tag == "r5-qexp":
                return "刹车片 自行车"
            return '{"ids":[1],"due_ids":[],"link":"","must":["65块钱"],"avoid":"店铺地址"}'

        # 30M input tokens * 1.296 / 1M = ¥38.88 -> crosses soft ¥38 after 1st call!
        gw = MeteredGateway(handler, prompt_toks=30_000_000, comp_toks=0)
        with TwinWakeSystem(gw) as sys_tw:
            sys_tw.ingest(
                {
                    "turn": 1,
                    "time": "2026-08-01T10:00:00+08:00",
                    "user": "今天给自行车换了静音刹车片，花了65块钱。",
                    "assistant": "65块挺划算。",
                }
            )
            r1 = sys_tw.retrieve("静音刹车片花了多少钱？", "2026-08-03T14:00:00+08:00", 1)
            self.assertGreaterEqual(len(gw.calls), 1)
            self.assertIn("【作答核对】", r1.prompt)
            st1 = sys_tw.budget_state()
            self.assertEqual(st1["tier"], "soft")
            self.assertGreaterEqual(st1["estimated_total_cny"], 38.0)

            # 2nd retrieve must hit soft ¥38 guard -> local-only (0 additional gateway calls!)
            calls_before = len(gw.calls)
            r2 = sys_tw.retrieve("静音刹车片花了多少钱？", "2026-08-03T14:05:00+08:00", 1)
            self.assertEqual(len(gw.calls), calls_before)
            self.assertEqual(r2.meta.get("budget_guard"), "soft_local_only")

            # Push past hard ¥44 -> hard_local_only circuit breaker before ¥50 ceiling
            gw.total_cost_cny = 44.5
            st2 = sys_tw.budget_state()
            self.assertEqual(st2["tier"], "hard")
            r3 = sys_tw.retrieve("静音刹车片花了多少钱？", "2026-08-03T14:10:00+08:00", 1)
            self.assertEqual(len(gw.calls), calls_before)
            self.assertEqual(r3.meta.get("budget_guard"), "hard_local_only")


if __name__ == "__main__":
    unittest.main(verbosity=2)
