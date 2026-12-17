# dsh-fact-memory

Long-term fact memory for [DeepSeek Harness](https://github.com/deepseek-ai) agents, on a
built-in SQLite store. No external services, no extra install steps: the store is a single
file on disk.

One `memory` tool with a command router, a configuration page, and an entry browser.
Retrieval is **hybrid**: a local lexical score plus an optional vector leg, fused by
reciprocal rank fusion (RRF). With no embedding endpoint configured it runs lexical-only
and everything keeps working.

## What it is

- **Facts live in SQLite.** Commands, parameters, paths, decisions, pitfalls, project
  history — anything you want to look up later. Recall returns whole entries, so a hit
  needs no follow-up read.
- **Bodies stay out of the prompt.** Auto-recall injects titles only (see below); entry
  bodies are read only when you call `recall` yourself.
- **Markdown is a snapshot, not the source of truth.** `command=export` writes a readable
  copy; `command=import` with `rebuild:true` restores from it. A local append-only journal
  backs a self-healing `command=recover`.
- **Zero runtime dependencies.** The store is `node:sqlite` (bundled with Node 22.5+), so
  there is nothing to install, compile, or keep running.

## Requirements

- DeepSeek Harness `>=0.3.0-rc.1`
- Node `>=22.5` (for `node:sqlite`)
- Optional: any OpenAI-compatible `/v1/embeddings` endpoint for the vector leg and for
  semantic auto-recall

## Install

Not published to npm yet — install it straight from this repository:

```bash
dsh plugin --profile web add github:russetbits/dsh-fact-memory
```

Then open the plugin page. `dbPath` defaults to `~/.dsh/fact-memory/facts.db`; set an
`embeddingUrl` only if you want the vector leg.

## Tool surface

One tool, `memory`, routed by `command`:

| command | purpose |
| --- | --- |
| `recall` | search; `query` required, plus `k`, `topic`, `tags`, `since`, `filter`, `hybrid` |
| `store` | write one self-contained fact/decision; reusing an id is an upsert; accepts `tags` and `triggers` |
| `list` | browse newest first, paged |
| `recent` | the newest N entries |
| `forget` | delete one entry by id (`hard:true` for a physical delete) |
| `duplicates` | scan existing entries for near-duplicates |
| `health` | store path, counts, snapshot state, plus auto-recall counters |
| `export` / `import` | markdown snapshot out / back in (`rebuild` wipes first) |
| `recover` | rebuild from snapshot, then replay the journal |

`recall` never half-cuts an entry: over budget it drops whole entries from the tail and
reports how many were dropped.

## Auto-recall

Once per turn the plugin searches memory with the incoming user message and, when
something is clearly relevant, appends one extra user message listing the matched
**titles** (plus id, topic and score). The agent then decides whether to call `recall`
for the full entry.

Two stages, and the split is deliberate: **candidates** come from whatever is available,
**the relevance gate never depends on an optional service.**

- **Candidates.** With `embeddingUrl` set, the vector leg supplies them (widest semantic
  reach). Without it, or if the endpoint fails, candidates come from the local lexical
  leg. Raw scores are used only to fetch candidates — never to decide.
- **Triggers beat gram matching.** An entry can carry its own trigger phrases — the words
  you would actually use to ask about it ("last time", "again", "which port"). A trigger
  appearing verbatim in the query counts as strong evidence (+3, at most two), which is
  what makes a hand-written trigger far more reliable than statistical overlap. Triggers
  shorter than two characters are ignored: a single character matches everything.
  `tags` classify (used for filtering); `triggers` recall (used for scoring) — keep them
  separate.
- **Gate: a local lexical score.** Measured across a dozen real queries, unrelated
  matches land at 0.00–0.64 while related ones land at 1.5–6.4, so the floor sits at
  `1.4`, in the gap. The score weighs title, tags and the opening of the body, plus a
  bonus for a run of four or more identical characters (a near-restatement is much
  stronger evidence than scattered bigram hits). It runs entirely in-process, which is
  why auto-recall still works with no embedding endpoint at all.
- **Why not the cosine score as the gate.** Cosine says "semantically nearby", not "about
  this turn". Measured: an unrelated request ("tidy up these changes, check the commit
  history") scored 0.786 against a note on how to present code review, while a request
  that should have matched (a black screen, no picture) scored 0.800 — the cosine cannot
  tell those two apart. The lexical score puts the same pair far below and above the
  floor, which is the whole reason it took over the gate.
- **Known limit.** A query that shares no wording with the entry ("black screen, no
  picture" versus a note titled "display anomaly: locate by bisecting") is exactly what
  the vector leg is for. Without an endpoint such matches are missed by design; the gate
  is tuned to never inject a wrong note, because a wrong note is worse than a miss.
- **Titles, not bodies.** A false positive then costs one wasted line instead of a
  request built on the wrong facts.
- **800 ms budget, then silence.** Embedding plus recall share the budget; a timeout
  returns nothing and the turn proceeds as if auto-recall were off.
- **Once per turn, skipped below 4 characters.** Short messages ("continue", "ok") have no
  retrieval value and match noise reliably.
- **1200-byte injection cap**, dropped whole line by line.

The recall itself runs in `agent/pre-step`, and the result is rendered by a
`systemPrompt.context` provider registered once at load time. The split is forced by
ordering: `assemble()` runs **before** `pre-step`, so a provider that searched on its own
would see the previous turn's messages. Instead the provider only reads the snapshot that
`pre-step` just filled. The payoff is placement: the titles land inside the runtime-context
section (order 60) instead of appending an extra user message to the conversation.

Because every skip is silent by design, `command=health` returns an `autoRecall` block
with counters (`calls`, `injected`, and one counter per skip reason) plus `lastError` and
`lastMs`. `calls: 0` is the one state that means the listener never ran — a wiring
problem, not a quiet turn.

## Configuration

All fields are volatile — editing them on the plugin page takes effect on the next call.

| field | default | meaning |
| --- | --- | --- |
| `dbPath` | `~/.dsh/fact-memory/facts.db` | SQLite store file |
| `namespace` | `dsh-memory` | store identity used for content-hash ids; change it only to get a fresh id space |
| `timeoutMs` | `5000` | embedding request timeout (local reads are unaffected) |
| `maxOutputChars` | `8000` | tool output budget |
| `memoryRoot` | (empty) | markdown snapshot directory for `export`/`import` |
| `embeddingUrl` | (empty) | OpenAI-compatible `/v1/embeddings`; empty = lexical only |
| `embeddingModel` | `qwen3-emb-4b` | embedding model name |
| `embeddingApiKeyRef` | (empty) | credential reference **name**, never a plaintext key |
| `embeddingTimeoutMs` | `60000` | embedding request timeout |
| `autoRecall` | `true` | per-turn automatic search; works without `embeddingUrl` |
| `autoRecallK` | `3` | max titles injected (1–10) |
| `autoRecallMinLiteral` | `1.40` | lexical relevance floor below which nothing is injected |
| `autoRecallTimeoutMs` | `800` | total auto-recall budget; timeout means silent skip |
| `autoRecallMaxBytes` | `1200` | cap on the injected text (UTF-8 bytes) |

`embeddingApiKeyRef` holds a credential reference **name**, never the key itself. The name
is resolved through `@deepseek-ai/dsh-credentials`, which reads the DSH credential store
first and falls back to a launch environment variable of the same name — so either add
`MEM_API_KEY` to the credential store, or export it before starting DSH. The value itself
never appears in configuration, logs, or tool output. With no usable key the `recall` tool
degrades to lexical and says why in the result; auto-recall stays off.

## How storage works

One table, one file. Vectors are stored as `BLOB` next to the text, so a vector row costs
nothing at rest and no index needs rebuilding. The whole store is read into memory per
call and scored there — at personal-memory scale (330 entries: ~5 ms to load, ~1 ms to
scan every vector; 3,000 entries: ~8 ms) this stays well inside the auto-recall budget,
and it removes an entire class of failure that a separate search service brings with it.

Filtering is a plain object (`topic`, `tags`, `since`, or any metadata field), not a query
DSL. Storing again with the same id is an upsert, which is how updates work. Writes are
serialized by a per-process promise-chain lock, and SQLite's WAL mode keeps a crash from
leaving a torn file.

## Design boundaries

- Single-entry body length is capped at write time rather than truncated later: an
  oversized body is refused with a hint to split the entry.
- The write path refuses text that looks like a plaintext credential. Store *where to find
  it* (a file path, a credential name), never the value.
- `recover` is deliberately not wrapped in one outer lock; each internal step takes its
  own, which avoids the non-reentrant lock deadlocking on itself.

## License

MIT
