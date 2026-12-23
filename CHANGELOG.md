# Changelog

## [1.18.0] - 2026-12-23

- Re-weave portrait tree + tighten injection: 6 root cards (real condensed prose) + 28 focused child cards (5 machine/asset ledgers, 8 programming craft standards, 3 AI engineering incl. 1 isolated ruyi-internal card, 4 game/media, 5 TCM/health, 3 life) replacing 65 scattered chapters (old ones archived, recoverable). ruyi self-design memory isolated under domain='ruyi-internal' and theme='internal/*' — excluded from everyday retrieval unless the question mentions ruyi. Portraits: root overview never co-injected with its child; auto-injection capped at 4 memories + 2 portraits (budget 6500 chars, whole chapters). probe-leaf passes environment (cwd/hostname) and ALREADY INJECTED for variant dedup
## [1.17.4] - 2026-12-05

- opencode connect path documented: examples/opencode/opencode.jsonc now shows both variants (local stdio MCP vs remote bridge with RUYI_URL/RUYI_TOKEN env); AGENT.README opencode section spells out the timing fact agents get asked ('will my current chat be remembered?') — the bridge is query-only and never uploads the conversation, today's talk becomes memory after session sync + nightly dream; bridge header tool list corrected to the three-tool surface (verified live: tools/list + recall-by-ids)
## [1.17.3] - 2026-12-01

- Zhipu coding endpoint joins the thinking-object branch: buildBody sends thinking:{type:disabled} for open.bigmodel.cn (enable_thinking is ignored there — measured 2.9s vs 41s reasoning loop; smoke-pinned). With probe/recall slots configured thinking:off, per-turn injection drops to ~2.4s end-to-end
## [1.17.2] - 2026-11-30

- Naming: 'Active Memory for AI Agents' — lasting habits, preferences, and facts distilled nightly, injected as background for intent, never instructions (long-term memory, but living). Docs rewritten for agent-driven periodic maintenance: §5b documents backfill-notes for the narrative backlog, §5c covers the periodic repo-check flow
## [1.17.1] - 2026-11-30

- Note versioning (schema v18): context_note_version + NOTE_VERSION stamp; notes imported before versioning are grandfathered (no re-wash); memoriesNeedingNotes() = the lazy backfill set; new CLI 'ruyi backfill-notes' — regenerates only rows behind the current note version, sequential, resumable. Upgrade story for existing users: npm i -g → migration adds empty columns → injection falls back to raw form for old memories; run backfill-notes once to wash the backlog at your own pace
## [1.17.0] - 2026-11-30

- 情境附言 (context notes): 419 preference/lesson memories now carry a narrative second-person form (能所因果 four-element structure), cold-generated on glm-5.3 with thinking disabled (2.9s vs 41s — zhipu endpoint accepts thinking:{type:disabled}). Auto-injection sends the note for preference/lesson; facts/pointers keep their raw form; explicit recall-by-ids still gets full content. Schema v17 (memories.context_note); night dream generates notes for new/refined preference/lesson entries on the dream tier; pi ADVISORY reworded: background for understanding intent, never a task
## [1.16.2] - 2026-11-26

- Docs synced to the three-tool surface: AGENT.README/API.md/README/CC templates rewritten (single recall verb, no probe/list/get/ingest/wiki_ask); the CLAUDE.md memory-use rule installed by sync-sessions now teaches one recall call; README per-turn numbers updated to relevance-gate era; /activity documented; dashboard: probe column dropped, answers-reporting gets its own reply category, memory forgets count as writes
## [1.16.1] - 2026-11-26

- Retire POST /probe (pointer dance now internal to /recall); new /tokens endpoint + dashboard card: per-day × per-model token usage with input/output/cache split and live-vs-dream scene; token_log v16 adds cached_tokens (OpenAI prompt_tokens_details.cached_tokens and Anthropic cache_read_input_tokens parsed separately)
## [1.16.0] - 2026-11-26

- Three memory tools (was eight): recall absorbs probe/list/get/ingest — search returns entries directly, ids fetch directly; remember; admin. wiki_ask tool unregistered (0 calls ever; wiki stays a local-branch experiment). Over-injection stays bounded: relevance gate, activation caps, per-conversation dedup ledger, compaction reset
## [1.15.4] - 2026-11-24

- Relevance gate: auto-injection drops from ~22.8K to ~4.7K tokens per turn by deciding relevance from the root index before opening a shelf; merge/verify unwrap invented wrapper keys; release pipeline carries release commits onto public main and packs from a clean worktree
## [1.15.3] - 2026-11-24

- Relevance gate: auto-injection drops from ~22.8K to ~4.7K tokens per turn by deciding relevance from the root index before opening a shelf; merge/verify unwrap invented wrapper keys; release pipeline carries release commits onto public main and packs from a clean worktree
## [1.15.2] - 2026-11-24

- Three-tier model routing (recall/probe thinking-off, extraction on a mid-tier thinking-on model, whole-store rewrites on the strong tier); activation boundary (lookup/discussion/execution); personal/project visibility; probe to recall-by-ids zero-LLM fetch; verify and merge hardened against wrapped arrays; PID dream lock; real-time /stats dashboard
## [1.15.1] - 2026-11-24

Two defects found by the first live night on the mid-tier dream model. (1) The verify gate was effectively disabled: the thinking-on model persistently wraps its array in an unpredictable key (`candidates`, `verdicts`, `results`, …), the gate parsed none of them and logged `VERIFY_INCOMPLETE` with zero answers — every candidate passed on the extractor's judgment. The gate now unwraps any array-valued member, so an unseen key cannot disable it; a unit test pins seven shapes. (2) The dream lock survived a systemd restart: SIGTERM runs no finally, the empty lock file stayed, and the 2h staleness timer would have silently skipped the night. The lock now records its holder PID and is live only while that PID exists.
## [1.15.0] - 2026-11-24

**Strong tier; extraction moves to a mid-tier model.** `llm.steps.strong` is a new optional tier for whole-store rewrites (profile synthesis, reorganize, audits, store card). Steps route: selection → recall/probe, extraction chain (extract/verify/merge/triage) → dream, long rewrites → strong (falls back to the base config when unset, so existing installs are unchanged). Production now runs extraction on `kimi-for-coding` (thinking on, medium effort): 20x faster than `k3.1-pro` on real segments and it keeps the compliance knowledge and environment facts the stronger model's gate dropped. Nightly dream and weekly synthesis timers are re-enabled.

Verify prompt: the array contract is now explicit, and "too detailed" is named as a non-reason to drop — reusable problem-solving knowledge and environment facts are what the store is for. A tighter endorsement clause was tried and reverted after it killed the very knowledge it was meant to protect.
## [1.14.2] - 2026-11-24

**Dream-prompt A/B on a mid-tier model, and a real verify bug it exposed.** Same three real session segments, same extract/verify prompts: `kimi-for-coding` (thinking on, medium) finished each segment in 10–14s vs 84–130s for `k3.1-pro`, and kept 8 candidates vs ≤1 — including reusable compliance knowledge (WeChat deep-synthesis category evidence, Aliyun Bailian "technical supporter" filing path with filing numbers) and environment facts (ECS nginx layout, self-compiled PHP stack, fake-ip download workaround) that the strong model's gate dropped as "one-off". On a pure methodology segment the strong model was slightly better. Selection and distillation both over-think on strong models; a mid-tier model is a credible dream tier, with a slightly stricter verify for unendorsed assistant conclusions.

Fixes a defect both models hit: `verify` returned a single object instead of an array, which would crash the whole segment. The prompt now demands one entry per candidate, and the code normalizes lone/wrapped objects, keeps candidates the gate forgot at the extractor's judgment, and logs `VERIFY_INCOMPLETE`. Smoke 67, API contract 62.
## [1.14.1] - 2026-11-24

**Prompt robustness proven on a mid-tier model.** Same 21 probe questions, same prompts and hierarchy, probe tier switched to `kimi-for-coding` with thinking ON at low effort: 19/19 effective hits (two scoring-key mismatches were adjacent correct answers), matching the production thinking-off tier — including intent classification, single-root routing and fresh-correction priority. Thinking-on cost ~2x latency (5.3s vs 2.7s) and more input (8.2K vs 6.9K) for no accuracy gain, and over-thought one root routing into an empty result. The selector prompts are not dependent on a strong model.

Adds `llm.reasoningEffort` (`low|medium|high`, OpenAI-style, sent only while thinking runs) and notes the Kimi coding endpoint's rule: thinking-on requires `temperature: 1`, thinking-off requires `0.6`. Request-shaping unit tests cover both switches. Smoke 67, API contract 62.
## [1.14.0] - 2026-11-24

**Make frequent probing affordable.** Selector listings now show only each memory's short positioning handle (`mini`, avg 22 chars) — not full summaries and not FTS keyword strings, which had silently doubled the listing. Auto-injection drops from ~27.5K to ~18K input tokens and 3.5–7s to ~2s per turn with every key hit preserved. Hierarchical probe routes to a single root by default (second root only for genuinely cross-domain questions): probe input falls to ~4–15K tokens, typically ~2.5s.

New probe tiers: `semantic` (default, two-step), `scan` (whole-store single call), and `quick` (zero-LLM keyword pass, exposed only as an explicit fallback because literal matching misses paraphrased facts like "我开的车" → 风云X3L). Tool descriptions across pi/MCP/bridge now give one consistent signal: probe liberally for anything in the person's own world, do not probe to re-find what was auto-injected, fetch pointers via recall-by-ids.

Measured on 21 probe questions and 8 auto-injection scenarios; an intermediate three-step chapter routing was tried and reverted after it added a call without reducing tokens.
## [1.13.0] - 2026-11-22

**Memory activation, not just memory relevance.** The existing selector now classifies each turn as `lookup`, `discussion`, or `execution` with no extra LLM call. Deterministic policy then limits behavioral authority: lookup/discussion get no portrait bodies and at most one prescriptive memory; discussion excludes lessons/pointers and caps context at two; execution gets at most two preference/lesson entries and one portrait. Facts can still answer multiple question parts. Unknown legacy kinds fail closed into the prescriptive quota. Evidence affects findability, never authority.

Routine recall/auto-injection no longer carries STORE MAP, which otherwise bypassed the entire policy; `include_store_card=true` retains explicit diagnostic access. Selector outages degrade to actual FTS hits rather than arbitrary id-head memories. Deep selection reads full summaries instead of lossy mini cards. Pi wording now treats profiles/memories as historical references, never current instructions or permission to expand scope.

Real eight-turn A/B: average injected payload 7,694 → 1,562 characters (-80%), portrait bodies 16 → 2; all 13 original key retrieval questions still hit. Counterfactual no-memory/old/new answer runs checked behavior drift (empty outputs rejected and rerun). Deterministic suites: smoke 63, API contract 61.
## [1.12.0] - 2026-11-22

**Explicit memory visibility (schema v15).** New `visibility: personal | project` on MemoryRow/Candidate, extraction prompts, explicit remember API and every MCP/pi client. Personal memories cross directories; project memories stay in their cwd under both smart and strict-cwd scopes. Empty visibility preserves legacy kind/cwd inference, so existing stores need no bulk migration. REFINE/REINFORCE can apply a newly learned visibility. Project-without-cwd is rejected on explicit writes and falls back to legacy inference on imports instead of becoming invisible. Contract proves project isolation and personal cross-cwd recall against real HTTP + SQLite. A handful of clear ruyi-only production entries were scoped project; generic transferable lessons were left untouched.
## [1.11.1] - 2026-11-22

**P1 conflict quality, measured and bounded.** Fresh (72h) user-stated corrections carry a 160-char evidence excerpt into specialist comparison and are stably ordered before older selected background; hard caps are 5 memories + 3 profiles. Fixed merge adjudication seeing only old summaries: it now sees bounded old-content evidence, so added detail becomes REFINE instead of REINFORCE (verified on memory #2148). Normalizes single-object/`actions`-wrapped merge JSON instead of crashing explicit remembers with `raw is not iterable`. FTS now preserves real BM25 rank as a bounded score instead of flattening every hit to 1. Critical regression: current Kimi correction #2148 first, car #18, xiaohongshu #1508, generic HTTP empty.
## [1.11.0] - 2026-11-22

**P1 compare-and-fetch chain.** Specialist probe candidates now carry evidence for judgement (user-stated vs inferred, evidence count, confidence, updated date), enabling fresh explicit corrections to beat stale inferences. `/recall` accepts `ids` + `profile_ids` from `/probe`: L2 content fetch is pure SQL with zero LLM and no repeated whole-store selection (verified live: probe #18 → recall-by-ids, 0 new token_log calls). Tool schemas/descriptions updated across local MCP, remote bridge and both pi extension copies. Removed the deep-recall 400-id head cut too — deep search no longer systematically hides the newest memories. Contract test covers exact id round-trip.
## [1.10.0] - 2026-11-22

**Hierarchical probe (P1): less token, better coverage.** L0 root-portrait self-index routes to ≤2 specialist shelves; L1 compares only their chapter cards and memory summaries; the caller fetches L2 content by id (SQL). Raw sessions remain L3/excavate-only. Direct FTS hits from model-suggested terms plus EVERY unwoven memory bypass the hierarchy, so routing is navigation not a gate. Flat whole-store mode remains as fallback and `recall.probeStrategy:"flat"`. Also fixes two retrieval bugs exposed by real A/B: flat probe's stable-id 400-head cut systematically hid the newest 110 memories, and lossy `mini` lines made #1508 invisible to both selectors (its mini had dropped "小红书/prompt"). Two 12-question real benches: 7/7 key targets hit vs 6/7 flat, generic HTTP correctly empty, average input 18,563 → 6,147 tokens (-67%); two light calls add ~1s median latency. Production model slots remain kimi-for-coding thinking-off + k3.1-pro dream.
## [1.9.3] - 2026-11-21

- Kimi coding endpoint thinking-off mapping: send `thinking:{type:"disabled"}` on OpenAI chat completions (the DashScope-style `enable_thinking:false` was accepted but silently ignored — reasoning_tokens still returned). Production model slots moved to kimi-for-coding thinking-off for recall/probe and k3.1-pro thinking-on for dream; live smoke: 0.9–1.2s selection calls, 2.1s dream call, probe finds the car fact (#18) correctly.
## [1.9.2] - 2026-11-14

- dashboard attribution chain: x-ruyi-client header → User-Agent (node/curl identify themselves, like Kimi sees its callers) → source IP. mcp-remote.mjs gains weekly self-update from /clients (takes effect next MCP session); sync's weekly refresh now also updates already-installed CC injection hooks, so older installs converge onto the current versions without a reinstall
## [1.9.1] - 2026-11-14

- /stats + /activity are now public (owner decision: aggregate metadata only — counts, bytes, client names; no memory content). Dashboard drops its token prompt. The dashboard's own 30s polling is excluded from request logging so it doesn't pollute the "other" bucket.
## [1.9.0] - 2026-11-14

**Live activity dashboard at /stats.** Every HTTP request is logged (category: probe/recall/inject/remember/sync/other; client via `x-ruyi-client`; request+response bytes; latency) into a new request_log table (schema v14). /stats serves a real-time dashboard to browsers (30s auto-refresh; per-day × category matrix, per-client rollup, last-30-events live feed — "did that conversation just trigger memory?" is answered by looking); JSON stays for API clients, /activity serves the raw aggregates. Own clients now identify themselves: mcp bridge, pi extension, CC hooks, sync script (`sync:<machine>`).
## [1.8.1] - 2026-11-14

- dream triage moves from the dream tier to the recall tier (qwen3.7-flash thinking-off) — screening is screening, not extraction (#1267). Prompt-first, evidence-backed: the naive flash judge false-skipped exactly the most valuable content (user-stated UI/interaction preferences hiding in work talk — 3/3 spot-checked skips were wrong), so the prompt now carves out user voice explicitly ("preferences stated in the user's own words are always worth it") and re-balances false-worth vs false-skip. Validated on 20 real backlog segments: zero false-skips on user voice, correct skips on tool churn/bare approvals/notification-only segments
## [1.8.0] - 2026-11-14

**Session sync v2 — slim-locally, line-indexed, self-maintaining clients.**
- sync-sessions.mjs rewritten: slims logs LOCALLY (thinking/images/file-snapshots stripped, tool_use skeletonized, tool_result capped at 500 chars, >50KB fields truncated, CC top-level `toolUseResult` base64 strip — the single biggest volume source), then pushes whole lines; byte-targeted batching (4MB/request), per-line 2MB hard cap, per-chunk checkpoints
- server `/sync/session` line mode: 409 line-count realign, agent whitelist (claude-code/pi/codex), machine activity ledger; oversized bodies get a clean 413 (was an opaque 500)
- one-command client lifecycle: `--install-hook` installs SessionEnd sync + SessionStart/UserPromptSubmit injection hooks + CLAUDE.md memory-use rules; `--uninstall-hook` removes all traces; weekly self-update from the server's `/clients/<file>` endpoint (SYNC_VERSION)
- distill registers every session file's content uid, and a synced session that collides with a previous manual import inherits its dream offset (verified live: a 408MB-processed archive mapped to its slimmed copy by line index, 8/8 boundary fields matching); scripts/reslim-synced.mjs re-slims already-stored files 1:1 (production: 1.52GB → 462MB)
- dream hardening: SSE stream option per tier (gateways drop long non-streaming calls), thinking-aware budgets (reorganize 256K/8h effectively no timeout), key fallback on 402/quota-worded 400
- probe/admin tool descriptions hardened: probe as-often-as-possible-and-first, profile is inspection-only never a retrieval path

## [1.7.3] - 2026-11-09

- dream: tolerate vanishing session files (ENOENT mid-scan) and actually read inbox-kept .txt (the .jsonl filter starved the inbox→dream path); selector listing in stable id order with static-first prompt layout (prefix-cache friendly; flash +3/14 on bench); store card gains a NEW-SINCE strip for memories born after the last nightly build
## [1.7.2] - 2026-11-08

- inbox streams slimming (GB-scale archives no longer hit Node's 512MB string cap); probe survives probe-tier outages gracefully; recall/probe responses carry serverTime (surfaced only on empty probes, labeled as question time); fix extension formatRecall crash (undefined res) that broke every injection; AGENT.README §5c update guide leads with connect-vs-install
## [1.7.1] - 2026-11-08

- storecard: never write an empty assembly over a good card; maxTokens 32K for assembly (Kimi thinking shares the token budget)
## [1.7.0] - 2026-11-08

- probe tier + store card — agent-initiated probing on qwen3.8-max (thinking off), per-turn injection stays flash; store map rides every injection so agents know what the store covers
## [1.6.9] - 2026-11-07

- remote clients: mcp-remote.mjs lost its pin/unpin zombie (that tier was removed long ago; server has no such route) and learned the tombstone-blocked remember response; README install section now splits the two scenarios explicitly — first machine installs, every other machine CONNECTS to the one server over HTTPS (no local instance)
## [1.6.8] - 2026-11-07

- inbox default dir: ~/ruyi-inbox → ~/ruyi/inbox (subdirectory discipline — everything ruyi lives under the one state root: data/, wiki/, inbox/); inbox dirs gitignored since the repo often IS the state root
## [1.6.7] - 2026-11-07

- release pipeline now prunes old GitHub releases after publishing (tags kept for version archaeology; the Releases page carries only the latest package)
## [1.6.6] - 2026-11-07

- main returns to pure memory: the experimental wiki (book-library lookup) moves to a long-term local branch to prove itself; public repo stays the focused memory system
## [1.6.5] - 2026-11-06

- recall tool-call discipline: the directory line made the agent re-fetch injected memories on every follow-up (374 calls/day vs 30) — tool description now states memories are auto-injected every turn and to call only for uncovered angles; 'more can be searched via ruyi_recall' footer dropped from non-empty injections (discovery lives in the tool description)
## [1.6.4] - 2026-11-06

- wiki term-hit lane: any book with a chapter keyword appearing verbatim in the question is always a candidate (deterministic complement to card-pick, not a gate) — book-level keywords can't cover every term a book argues about, and card-pick alone rejected 牛蒡子 questions despite two chapters warning against it; book cards enriched to 400 chars + 50 keywords incl. famously-criticized items
## [1.6.3] - 2026-11-06

- wiki keyword lane (user's design, replaces my FTS entity lane): k3 now writes an 80-char mini + 1-20 verbatim keywords per chapter (drugs/formulas/diseases/persons — including terms the chapter only WARNS against); flash's chapter listing carries keywords, so a question about 牛蒡子 finds the chapter whose mini never mentions it; per-chapter ingest failures skip instead of aborting the run; wiki-reindex CLI rewrites in place, resumable
## [1.6.2] - 2026-11-06

- wiki multi-book answers: book-pick now returns up to 3 books (search-engine style — different angles all count), quick mode answers per book in parallel blocks headed by title+author, deep mode merges all books' passages into one synthesized answer; off-domain rejection intact
## [1.6.1] - 2026-11-06

- wiki robustness from live two-book testing: book-pick JSON fumbles tolerated (match by id, library string only disambiguates — models emit {"library":null,"book":2}); picked section ids validated against the shown listing (flash hallucinated ids from the OTHER book, silently reading wrong chapters); pick prompt writes reason before the decision
## [1.6.0] - 2026-11-06

- wiki: pull-based book libraries — one SQLite per domain under STATE_ROOT/wiki, 3-level flash drill-down (question-oriented book cards → chapter minis → verbatim passages), quick/deep answer modes with an iron verbatim-quote rule for doses and figures; ingest rides the strong dream tier (resumable), ruyi_wiki_ask MCP tool lazy-loaded so a broken wiki can never take memory tools down; verified on 《治病法轨》 (49 chapters, 366K chars): dose lookups quote exactly, off-domain questions rejected at the book-pick level, ~¥0.01 per query
## [1.5.5] - 2026-11-06

- inbox dialogue guard: text without speaker structure (books/notes) is skipped — ruyi distills the user, not their library; explicit .lens.md opts in and is re-checked every run (skip is not a one-way door); inbox.ts comments fully English
## [1.5.4] - 2026-11-06

- readme: npm install = curl the release tarball then install the local file — npm 12 blocks remote URL/git installs entirely (EALLOWREMOTE/EALLOWGIT defaults), local files unaffected; verified end-to-end on npm 12.1
## [1.5.3] - 2026-11-06

- npm-installable for real: bin now points at compiled dist/cli.js (node refuses type-stripping inside node_modules), prepare builds on pack; release.sh attaches a prebuilt ruyi.tgz to every GitHub release so npm i -g <tarball URL> needs zero flags on npm 12 (git installs are EALLOWGIT + scripts-blocked there)
## [1.5.2] - 2026-11-06

- npm-installable straight from GitHub (bin entry, files whitelist, repo metadata — npm i -g github:xiaqii/ruyi works, zero npmjs involvement); bare 'ruyi' now prints usage instead of starting a server; USAGE text English + current; stale serve-default comment fixed
## [1.5.1] - 2026-11-06

- two-tier model expectation now explicit: doctor WARNs on single-model setups (every turn would pay thinking-model latency/cost for selection) and on recall tier with thinking left on; AGENT.README §0 presents the cheap-selection + strong-dream split upfront incl. free-quota route; config.example _llm_notes; stale step names in doctor advisory fixed
## [1.5.0] - 2026-11-06

- raw-material inbox: drop zip/tar.gz/jsonl/txt/md into ~/ruyi-inbox, nightly dream auto slims (deterministic, zero LLM — 174MB session log to 0.9%) → filters per-window keep/drop via flash (52-judgment tested prompt, 0 flips, errs toward keep) → kept text feeds the normal k3 dream pipeline; per-file×lens char offsets resume partial work; .lens.md sidecar narrows what passes the filter; daily CNY budget cap; inbox_files table tracks every run; zip salvage reads truncated archives (missing central directory) sequentially
## [1.4.2] - 2026-11-05

- docs: full English rewrite of API.md/AGENT.README.md/design-v2/design-v3 (author credit stays Chinese), staleness sweep (selector replaces understand/rerank descriptions, test counts, examples comments); db: kind whitelist at insertMemory chokepoint (an out-of-enum kind once slipped in via LLM merge and evaded all kind-based consumers)
## [1.4.1] - 2026-11-03

- 选题稳定性：recall 层默认 temperature=0.2（选择是判断题，默认采样下同一句查询会在有/无结果间翻转——生产抓获：xiaoxiao 查询一次空两次中）；llm.ts 双协议分支支持 opts.temperature 覆盖
## [1.4.0] - 2026-11-02

- 召回架构定稿（用户设计）：一次选题调用读懂整个记忆库——understand+rerank 两层合并为单个 selector 调用（新 prompt pick.md），全量清单=每条记忆的50字定位句(mini)+全部画像章节目录行(abstract)，schema v11；领域分类从门槛退休为展示字段，'归错域就永不见天日'的失败模式结构性消失；选题哲学：画像规则是底色/单条记忆只为改变答案/个人事实被直接问到就是答案/通用知识空选择即正确/拿不准就加载；extract 同步产出 mini，存量174条 k3 回填；synthesize 产 abstract+预置人物骨架（个人基础信息/精神与思想/健康与养生/生活与消费/做事与协作方式/人际与家庭为保留名，手艺领域自由生长）+身份卡特殊形态（标签行≤30字，只收本人陈述，变了改行）；实测六题全中：菜谱/天气空选择、车型号精准点#18+基础信息页、PHP题4条教训+技术栈章、佛经题命中新建精神域。修复：selector返回字符串id被过滤器误杀（Number强转）
## [1.3.1] - 2026-10-28

- 修复压缩黑洞：pi session_compact 后清空该会话 injection_log，已注入记忆可重新注入（issue #2）

## [1.3.0] - 2026-10-28

- 旧数据标准升级通道（用户裁决落地）：新 CLI audit-lessons——主语测试审计存量 lesson，k3 分批判决 ok/重写抽象/转环境事实fact/剧集归档，重写逐条 dream 层执行（数字逐字/项目只作案发现场），dry-run 先出报告 --apply 才落笔，落笔前自动备份+原文入 memory_log 可回滚；新 prompt audit-lessons/audit-rewrite；backupDb 从 distill 导出复用。首战：36 条活跃 lesson 审出 9 条——#71/#758/#897/#1049/#1144 转 fact（用户自有系统/服务器的环境属性），#190/#1025/#1117/#1135 抽象重写，#1114 剧集内容归档（已迁 GitHub issue #2）。已知局限：apply 会重新判决而非重放 dry-run 报告（LLM 非确定），计划文件重放留待后续
## [1.2.0] - 2026-10-26

- 分层话题上下文（用户定案的 gist 架构）：replies 表加 answer(原文全量)+gist(可再生视图) 字段（schema v10）；扩展 agent_end 上报 AI 回答（fire-and-forget）→ 服务端异步 flash 产 1-2 句逐轮纪要（新 prompt reply-gist：事实只出自本轮原文/禁裸代词/数字逐字/举例非主题，参照块仅用于还原指代）；组装器重写为三层——topic_summary(长效)+最后3轮用户原文(短效,单轮≤4K)+逐轮gist由新到旧填满(中效)，总预算32K；防漂移体系：单层压缩铁律(gist只从原文生成绝不链式)、代码级 grounding 检查(gist与原文须共享实词，实证抓获flash对退化输入输出垃圾)、夜间dream层(k3-256k思考)周级从原文重写活跃话题gist修复漂移(搭synthesize周闸门，新CLI regen-gists)；llm.ts openai分支补json:false选项(强制response_format会让flash把散文包成工具调用信封——实证抓获)。历史会话回放实测(数字人12轮)：gist主体精确/数字逐字/指代还原全部正确，12轮组装仅1060字符
## [1.1.17] - 2026-10-26

- 召回输入上限 16k→100k 字符（用户裁定：flash 十万字约两分钱，省钱不是约束；上限只防整份日志 dump 的病态粘贴吃光 10s 同步预算的 prefill 延迟）
## [1.1.16] - 2026-10-26

- 召回管线重构（用户定案）：T1字符串检索退出正常路径——最坏失败（好记忆进不了候选池）是致命的，且关键词无法区分讨论主题与举例提及（用显卡举例会拉来显卡记忆）；T2 understand 改为必跑（flash 足够便宜），输入=话题摘要+该话题全部用户轮原文+本轮全文（扩展取消2000字截头——长消息真问题在尾部，改16k头尾各半采样）；候选池=域通道∪recent∪pinned（纯语义邀请制，rerank终选不变）；understand prompt 重写（召回第一道闸、域判断即池门、宁多勿漏、举例非主题、话题切换另起），keywords 字段退役；FTS 仅保留在 ruyi_recall fast/excavate 与 LLM 全挂降级兜底。实测：漂移用例通过（汽车话题后问价格→domains=[汽车]），全链路约2s
## [1.1.13] - 2026-10-26

- 安装体验：recall 层代码级默认关思考（单 LLM 用户零配置获益，供应商不认参数走 400 降级自动摘除）；doctor 新增分层建议（recall 与 dream 同模型且延迟>3s 时打印实测推荐配置片段，只建议不改配置；否决自动探测供应商模型列表：端点不通用/快慢靠猜/猜错静默劣化）；修复 config.example.json 陷阱：steps 具体配置块会经 defaults 合并变成每个用户的实际配置
## [1.1.11] - 2026-10-26

- 模型分层配置落地：dream 层（夜间提纯/merge）kimi-for-coding→k3-256k 且不再关思考（此前 base thinking=off 一直在裸奔；实测 k3-256k 默认即带 thinking 块）；recall 层（understand/rerank/topic-summary）切 qwen3.7-flash 关思考——openai 协议分支补 enable_thinking:false 映射（400 时按既有 thinking 降级规则摘除）；生产实测召回延迟 p50 4.3s→2.8s；config.example.json 补 steps.recall 分层示例
## [1.1.10] - 2026-10-25

- pi 扩展注入时序修复：同步预算 1.2s→10s（生产实测 deep 召回延迟 p50=4.3s / p90=5.7s，1.2s 预算几乎全部落到迟到的慢通道，用户看到“回答完才注入”）；等待期间状态栏分阶段提示（正在分析→检索→整理，pi-web 前端已确认处理 setStatus 事件，不支持的 UI 静默无影响）。实测依据：T1 纯 SQL 候选只覆盖 deep 管线最终选中的 23%——LLM 层（T2 查询理解/T3 语义精排）是召回质量主体，不可用裸匹配替代；understand A/B：kimi 与 qwen3.7-flash 关思考质量相当，flash 快 3 倍（0.8-1.6s vs 2.2-4.7s），recall 层换 flash 留作可选后续
## [1.1.8] - 2026-10-21

- 横评落地：extract.md 吸收 langmem 三原则（未来行动视角书写/surprising+persistent/dense>overlapping）；synthesize-theme.md 引入 genagents 洞察层（洞察挂证据编号，无证据不入章）；安全闸保持显式（实证：纯抽象 prompt 明文存 AK）
## [1.1.6] - 2026-10-20

- reorganize 覆盖断言核验：归档理由声称已被 #X 覆盖时必须逐点核对，未覆盖细节先并入 #X 否则禁止归档
## [1.1.5] - 2026-10-20

- reorganize 覆盖断言核验
## [1.1.2] - 2026-10-18

- pi 扩展显示文案中文化：注入记忆X条→加载记忆X条（含画像/去重提示），remember 工具渲染→保存记忆/已保存记忆1条（#id）/保存失败，admin forget 反馈中文。仓库副本 label 保持英文（产品策略），运行副本纯中文
## [1.1.1] - 2026-10-18

- pi 扩展注入位置修复：快路径（≤2s 命中）不再写 systemPromptOptions.sections（系统提示词位于 token 0，逐轮变化会让全对话的前缀缓存从头部整体失效），改为返回 custom 消息——pi 将其落在当前用户消息之后（纯尾部追加、本轮即可见、历史轮字节不动，前缀缓存最大化保留）。快慢两路注入位置语义统一；零静态足迹现在是完全意义上的（系统提示词永不被触碰）。另修 llm-smoke 自毒化：forget 留墓碑，固定测试内容会被后续运行的墓碑检查拒写，改为每轮唯一内容
## [1.1.0] - 2026-10-18

Hardening pass inspired by a source-level study of hippo-memory, ClawMem and
Mnemo Cortex. All four changes enforce decisions already made — no new
judgement logic, no new LLM calls.

- **Forget tombstones (schema v9).** Archiving a memory (forget / reorganize /
  decay) now leaves a content fingerprint in a `tombstones` table (hash only,
  never the forgotten text). Every write surface funnels through
  `insertMemory`, which refuses tombstoned content — a forgotten memory can no
  longer be resurrected by the nightly dream re-reading old logs. Migration
  backfills fingerprints for memories archived before v9.
- **Supersede confidence gate.** A high-confidence (≥0.8) `user_stated` entry
  can only be retired by another high-confidence user-stated candidate; an
  inference is demoted to REINFORCE and the refusal is logged
  (`BLOCKED_SUPERSEDE` / `BLOCKED_CONFLICT`). Applies to dream-time merge,
  explicit remember, and nightly reorganize conflict resolution.
- **Excavate status markers.** MCP recall labels non-active entries
  (`[已归档]` / `[已被 #N 取代]` / `[已并入 #N]`) so archaeology mode reads
  history as history, not as current truth.
- **Self-eating guard.** Session preprocessing strips ruyi's own injection
  envelopes (`**注入记忆**` / `**注入画像**` blocks and their footers) before
  the dream ever sees them — the system no longer distills its own output as
  if it were user signal.
- Dream report gains a `blocked` counter; 25 new smoke tests (59 total).
- `RUYI_STATE` now takes precedence over the repo checkout's `config.local.json`
  (explicit env override wins; fixes the self-contained contract suite on machines
  where the repo is also the live install).

## [1.0.4] - 2026-10-17

- docs: README 补 Repo map；test: api-contract 自带一次性服务实例，修复对运行环境状态的依赖（关联 issue #1）

## [1.0.3] - 2026-10-17

- docs: README 补 Repo map；test: api-contract 自带一次性服务实例，修复对运行环境状态的依赖（关联 issue #1）

## [1.0.2] - 2026-10-17

Single-commit fresh history. ruyi is a generic memory system: product code
contains no personal/private integrations (those live as machine-local scripts,
e.g. the privacy pre-commit gate). This release scrubs one such leak.

## [1.0.0] - 2026-10-17

First public release under a fresh, single-commit history.

如忆 (ruyi) — an agent-agnostic long-term memory service for AI agents:
nightly LLM distillation of session logs into a converging memory store,
a two-level abstract profile tree, server-side retrieval with per-conversation
injection dedup, bearer-token auth for cross-machine sharing, and a thin-client
integration model (register the ruyi_* tools — nothing else). Zero static
footprint: unrelated conversations get zero injected content.

See README.md for install & agent connection, AGENT.README.md for the
agent-facing contract, API.md for field-level details.
