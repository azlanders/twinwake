# twinwake (`v1.8.1`)

Hybrid conversational memory library (`--system twinwake`).

## Architecture

- **Local multi-index recall (`engine/worker.mjs`, `vendor/twinwake/`)**: Indexes turns with zero model calls using Chinese BM25, clean-text BM25, clause BM25, sub-document paragraph+assistant+carry BM25, 9 life-domain facet registers, session co-occurrence graph, date/lunar resolution (`2020–2030`), standing-rule tracking, and 2-hop companions.
- **Cutoff isolation & rewind**: Filters every index, facet register, co-occurrence edge, alias, and candidate list by `turn <= cutoff_turn`; supports `begin_tail()`, `mark()`, and exact `O(tail)` `rewind(token)`.
- **Gateway retrieval stage (`twinwake/adapter.py`)**: Calls `deepseek-v4.1-flash` (`phase="retrieve"`) through `OPENAI_BASE_URL` for optional query expansion, candidate selection, and full-text episode verification, with deterministic offline fallback.
- **Zero external dependencies**: Python `>= 3.10` standard library and Node.js `>= 18` built-in modules only.
- 
## License

MIT

不建议下载1.8.1版本 因为是3天搓出来的做题区 过拟合这块
理论上过一个星期我会搓出来一个性能和成本和速度都超过的v2.0重构 
用于我自己搓的qqbot系统
