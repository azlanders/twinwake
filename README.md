# twinwake (`v0.10.0`)

Hybrid conversational memory library (`--system twinwake`).

## Architecture

- **Local multi-index recall (`engine/worker.mjs`, `vendor/twinwake/`)**: Indexes turns with zero model calls using Chinese BM25, clean-text BM25, clause BM25, sub-document paragraph+assistant+carry BM25, 9 life-domain facet registers, session co-occurrence graph, date/lunar resolution (`2020–2030`), standing-rule tracking, and 2-hop companions.
- **Cutoff isolation & rewind**: Filters every index, facet register, co-occurrence edge, alias, and candidate list by `turn <= cutoff_turn`; supports `begin_tail()`, `mark()`, and exact `O(tail)` `rewind(token)`.
- **Gateway retrieval stage (`twinwake/adapter.py`)**: Calls `deepseek-v4.1-flash` (`phase="retrieve"`) through `OPENAI_BASE_URL` for optional query expansion, candidate selection, and full-text episode verification, with deterministic offline fallback.
- **Zero external dependencies**: Python `>= 3.10` standard library and Node.js `>= 18` built-in modules only.

## Usage

Set `BENCH22_ROOT` to `benchmark-2.2` and `OPENAI_BASE_URL` to the evaluator gateway:

```bash
python -m twinwake runner --release "$BENCH22_ROOT/dataset" --system twinwake --split dev --run R1
python -m twinwake runner --release "$BENCH22_ROOT/dataset" --system twinwake --split dev --run S1 --sentinel --sentinel-n 12
python -m twinwake natural run --release "$BENCH22_ROOT/dataset" --natural "$BENCH22_ROOT/dataset/natural" --system twinwake --split dev --run NR1
python -m twinwake natural_sentinel --release "$BENCH22_ROOT/dataset" --natural "$BENCH22_ROOT/dataset/natural" --system twinwake --gateway "$OPENAI_BASE_URL" --run NS1
```

Or register directly in Python:

```python
from twinwake import TwinWakeSystem
REGISTRY["twinwake"] = TwinWakeSystem
```

## Tests

```bash
python -B scripts/audit_submission.py
node --check engine/worker.mjs
node --test tests/test_core.mjs tests/test_worker_r6.mjs tests/test_worker_r7.mjs tests/test_worker_r8.mjs tests/test_worker_r9.mjs tests/test_worker_r10.mjs
python -B -m unittest discover -s tests -p "test_*.py" -v
```

## License

MIT
