# Ruyi — Active Memory for AI Agents

You use PI / Claude Code / OpenCode — you got a smart agent.
You use Ruyi with them — you got a Jarvis~

Not a transcript warehouse. **Active memory**: it reads your session logs overnight, dreams on them, and brings the distilled you — your lasting habits, preferences, and facts — into every new conversation as background for understanding your intent. No vector database. No embeddings. One Node process, one SQLite file.

(If you're looking for "long-term memory for agents" — this is that, but living: it selects by day and distills by night instead of just storing.)

## Install

**First machine — the one that hosts your memory.** Hand its agent one line:

> Install and connect https://github.com/xiaqii/ruyi for me, dir: ~/ruyi, token: random.

It reads [AGENT.README.md](AGENT.README.md), installs everything, generates a token, and wires itself in — the only thing you do yourself is fill your LLM key into the config file (keys never go through chat).

**Every other machine / agent — connect, do NOT install.** One ruyi server is the single home of your memory; other machines talk to it over HTTPS:

> Connect to my ruyi at https://ruyi.example.com, token: xxx. Remote HTTP API — do not install a local instance. Use examples/mcp-remote.mjs for the MCP wiring.

Prefer doing it manually?

```bash
git clone https://github.com/xiaqii/ruyi && cd ruyi && bash scripts/install.sh   # Node ≥ 23.6
# or: npm i -g https://github.com/xiaqii/ruyi/releases/latest/download/ruyi.tgz
# or: docker compose up -d --build
```

Then start a fresh chat and casually bring up an old problem from last month. The moment it picks up right where you left off — you'll get it.

**Have old conversation logs?** Drop them into `~/ruyi/inbox/` — zip, tar.gz, jsonl, txt, md, even truncated archives. Overnight they get slimmed (a 174MB log becomes ~1.5MB of human signal), filtered, and distilled.

## Model setup — this decides whether ruyi feels instant or sluggish

Ruyi runs a tiny LLM selection call on **every user message**. Two models, two jobs:

- **Selection / probe (per-turn): a fast model with thinking OFF** (e.g. Qwen flash-class, `enable_thinking=false`). With thinking left on, every turn burns seconds and money for zero quality gain — measured, not theoretical. This one choice is the difference between "invisible" and "annoying".
- **Nightly distillation & profiles: your strongest model, thinking ON.** It runs once a night; quality is everything, speed is irrelevant.

Tell your agent both keys when installing; `ruyi doctor` verifies live and warns if thinking is on for the per-turn path.

## The numbers

| | |
|---|---|
| Memory store | **Converges, never sprawls** — raw entries get absorbed into profiles (one real store: 365 → 109 entries after one synthesis round) |
| Per-turn cost | one small-model call, ~1–2s; ~5K input tokens on average after the relevance gate (unrelated turns: ~1K, empty) — fractions of a cent |
| Unrelated turns | selector returns empty = nothing injected, nothing wasted |
| Repeat injection | 0 — a per-conversation ledger guarantees each item arrives once |
| Dependencies | **0** runtime deps. `node:sqlite` + `node:http`. That's the whole stack |
| Uninstall | delete one directory — your agent keeps working, it just stops remembering |
| Observability | `/stats` live dashboard (requests by day × category × client) + `/tokens` per-day × per-model accounting, input / output / cache-served split |

## How it works (3 moving parts)

1. **Daytime — select.** A thin index of root portraits routes the question to one or two specialist shelves; a cheap thinking-off model then compares only those chapter cards and memory pointers. Direct full-text hits and not-yet-woven memories bypass the hierarchy, so a routing miss can never hide a memory. The final content fetch is SQL, not another LLM call.
2. **Night — distill.** A stronger model re-reads the day's session logs: extracts lessons, merges duplicates, archives the stale. Duplicates become reinforcement, not clutter.
3. **Weekly — write the book.** Everything worth keeping gets distilled into a compact portrait tree: ~6 domain cards and ~28 dense sub-cards covering machine ledgers (what hardware/software/projects live on each computer and server), programming craft rules, domain skills, and life. Memories are raw material; **profiles are the product** — reference background for understanding you, never rules to obey.

Reorganization keeps history: old portraits are archived (never deleted), the memory store's own self-referential design notes are isolated (`domain="ruyi-internal"`, retrieved only when you ask about ruyi itself), and root overview cards are never injected alongside their own detail cards.

### Feeding the dream from other machines (session sync)

`examples/sync-sessions.mjs` (single self-contained file) pushes any machine's agent logs into the same
ruyi. It **slims locally first** — thinking blocks, images and file snapshots stripped, tool payloads
capped, typically ~0.3% of the raw bytes — then sends only new lines, resumable at line granularity with
per-chunk checkpoints. Formats auto-detected (claude-code / pi / codex); unknown formats stop loudly with
nothing uploaded. Claude Code can self-wire a SessionEnd hook (`--install-hook`) so every finished
conversation syncs itself in seconds AND every conversation starts with memory in context
(SessionStart/UserPromptSubmit injection + CLAUDE.md usage rules); the script self-updates
weekly from your server, and `--uninstall-hook` removes all traces. Machines and their push activity are visible in the server ledger
(`GET /sync/state`).

## Uninstall

```
systemctl disable --now ruyi ruyi-dream.timer ruyi-synthesize.timer 2>/dev/null
rm -rf ~/ruyi
```

Ruyi is a sidecar, not a dependency: down or gone, your agent behaves exactly as before.

## Repo map

- `src/` — the service (Node ≥ 23.6, TypeScript, SQLite)
- `scripts/` — `install.sh` (install), `self-update.sh` (daily self-update to tagged releases, auto-rollback), `release.sh` (release pipeline)
- `test/` — `smoke.ts` (59 zero-LLM tests), `llm-smoke.ts` (LLM-path smoke), `api-contract.ts` (47 contract tests)
- `prompts/`, `docs/`, `examples/` — prompts (live-reload, edit without restart), design docs, client connectors

---

*ruyi takes its name from the Chinese 如忆 — "as remembered".*

*作者：将军 (xiaqii) · MIT*
