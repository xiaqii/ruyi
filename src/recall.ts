import { hostname as osHostname } from "node:os";
import { loadConfig } from "./config.ts";
import {
	ftsSearchScored,
	getByIds,
	getDb,
	getInjectedItems,
	getOrCreateTopic,
	getProfile,
	getRecentQueries,
	getReplies,
	getTopicSummary,
	setReplyGist,
	listProfiles,
	logInjections,
	logRecall,
	logReply,
	scopeFilter,
	setTopicSummary,
	turnsSinceSummary,
	type FtsHit,
	type ProfileRow,
	type RecallScope,
} from "./db.ts";
import { complete, completeJson } from "./llm.ts";
import { loadPrompt } from "./prompts.ts";
import type { MemoryRow } from "./types.ts";

export type RecallMode = "fast" | "deep" | "excavate";

export interface InjectPayload {
	constitution: { id: number; summary: string; content: string }[];
	/** @deprecated always empty — static index removed; kept for old-client compat. */
	index: never[];
	profileDirectory: { id: number; title: string; maturity: string; parent_id: number | null; gist?: string }[];
}

/** Static layer: manually pinned "constitution" + profile directory (the category
 *  index agents browse on demand). Pure SQL, zero tokens. Deliberately minimal —
 *  everything topic-relevant arrives via per-turn semantic recall instead. */
export function getInject(owner: string, cwd: string | null, scope: RecallScope): InjectPayload {
	const config = loadConfig();
	const db = getDb(config.dbPath);
	const sf = scopeFilter(scope, cwd);

	// Constitution = manually pinned entries ONLY. The old auto-graduation rule
	// (preference evidence>=5 + confidence>=0.8) let domain-specific content ride
	// every conversation's system prompt — violating the zero-injection principle.
	const pinned = db
		.prepare(
			`SELECT id, summary, content FROM memories m
			 WHERE status = 'active' AND owner = ? ${sf.where} AND pinned = 1
			 ORDER BY confidence DESC, evidence DESC LIMIT ?`,
		)
		.all(owner, ...sf.params, config.inject.constitutionMax) as unknown as {
		id: number;
		summary: string;
		content: string;
	}[];

	return {
		constitution: pinned,
		// index removed from the static layer; kept as an empty array so older
		// clients (which read inject.index.length) degrade gracefully.
		index: [] as never[],
		profileDirectory: listProfiles(db, owner).map((p) => ({
			id: p.id,
			title: p.title,
			maturity: p.maturity,
			parent_id: p.parent_id ?? null,
			// Domain index chapters carry their orientation line into the menu —
			// the agent reads the index page before choosing a subchapter.
			...(!p.parent_id && p.content && p.content.length <= 200 ? { gist: p.content } : {}),
		})),
	};
}

export type ActivationMode = "lookup" | "discussion" | "execution";

export interface RecallResult {
	memories: MemoryRow[];
	profiles: ProfileRow[];
	/** Why historical memories were allowed to affect this turn. */
	activation?: ActivationMode;
	/** Items suppressed because this conversation already received them (auto-inject only). */
	deduped?: number;
	/** Server-side topic/reply numbering of this turn (auto-inject only). */
	topicId?: number;
	replyId?: number;
}

// ---------------------------------------------------------------------------
// T1: free candidate retrieval + fusion scoring (no LLM)
// ---------------------------------------------------------------------------

function fallbackActivation(query: string): ActivationMode {
	const tail = query.trim().slice(-1000);
	if (/帮我|请.*(?:改|做|写|查)|修改|实现|修复|排查|开发|搭建|部署|测试|重构|继续(?:做|改|修)|\b(?:fix|build|implement|debug|refactor|deploy|test)\b/i.test(tail)) return "execution";
	if (/[?？]|是什么|哪个|哪里|谁(?:的)?|多少|是否|是不是|有没有|^\s*(?:what|where|which|who|when|how much)\b/i.test(tail)) return "lookup";
	return "discussion";
}

function normalizeActivation(value: unknown, query: string): ActivationMode {
	return value === "lookup" || value === "discussion" || value === "execution" ? value : fallbackActivation(query);
}

/**
 * Relevance is not permission to influence behavior. Facts can accumulate when
 * they answer different parts of a question; prescriptive memories cannot.
 * The selector proposes, this deterministic boundary disposes.
 */
export function constrainActivation(
	pool: MemoryRow[],
	ids: number[],
	profileIds: number[],
	mode: ActivationMode,
	limit: number,
	profileMax: number,
): { ids: number[]; profileIds: number[] } {
	const byId = new Map(pool.map((m) => [m.id, m]));
	const out: number[] = [];
	let prescriptive = 0;
	const prescriptiveCap = mode === "execution" ? 3 : 2;
	for (const id of ids) {
		const m = byId.get(id);
		if (!m) continue;
		const declarative = m.kind === "fact" || m.kind === "knowledge" || m.kind === "skill_index";
		const prescriptiveKind = !declarative; // includes unknown legacy kinds: fail closed to authority
		if (mode === "discussion" && !(m.kind === "fact" || m.kind === "knowledge" || m.kind === "preference")) continue;
		if (prescriptiveKind) {
			if (prescriptive >= prescriptiveCap) continue;
			prescriptive++;
		}
		out.push(id);
		if (out.length >= limit) break;
	}
	// Portraits are reference background on how this person thinks — allowed in
	// every mode, up to profileMax (caller enforces a total size budget).
	return { ids: out, profileIds: profileIds.slice(0, profileMax) };
}

/** Char-bigram Jaccard similarity on normalized summary text. */
function bigrams(s: string): Set<string> {
	const clean = s.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, "");
	const out = new Set<string>();
	for (let i = 0; i < clean.length - 1; i++) out.add(clean.slice(i, i + 2));
	return out;
}

export function isNearVariant(summary: string, injectedSummaries: string[], threshold = 0.62): boolean {
	// Overlap coefficient (|A∩B| / min(|A|,|B|)): catches a short restatement of
	// a long injected point. Threshold 0.62 is deliberately high so adjacent
	// but DISTINCT rules sharing vocabulary are never suppressed by code
	// (topic-level variants are rejected by the selector via ALREADY INJECTED).
	const a = bigrams(summary);
	if (a.size < 4) return false;
	for (const s of injectedSummaries) {
		const b = bigrams(s);
		if (b.size < 4) continue;
		let inter = 0;
		for (const g of a) if (b.has(g)) inter++;
		if (inter / Math.min(a.size, b.size) >= threshold) return true;
	}
	return false;
}

/** Select whole portrait chapters within a character budget (~4000 tokens).
 *  Never truncates content; drops directory-stub roots that carry only abstract text. */
export function fitProfilesWithinBudget<T extends { id: number; content: string; abstract: string; parent_id: number | null }>(
	ids: number[],
	byId: Map<number, T>,
	budgetChars = 6500,
): number[] {
	const out: number[] = [];
	let used = 0;
	// Never inject a domain's overview root together with its own detail child —
	// that is near-duplicate content. Prefer the concrete child card.
	const chosenChildrenParents = new Set<number>();
	for (const id of ids) {
		const p = byId.get(id);
		if (p?.parent_id) chosenChildrenParents.add(p.parent_id);
	}
	for (const id of ids) {
		const p = byId.get(id);
		if (!p) continue;
		if (!p.parent_id && chosenChildrenParents.has(p.id)) continue;
		if (!p.parent_id && p.content.trim().length < 200) continue;
		const len = p.content.length;
		if (used > 0 && used + len > budgetChars) continue;
		out.push(id);
		used += len;
	}
	return out;
}

const PERSONAL_KINDS = new Set(["preference", "fact", "knowledge"]);

function scopeOk(m: MemoryRow, scope: RecallScope, cwd: string | null): boolean {
	if (scope === "all" || !cwd) return true;
	if (m.visibility === "personal") return true;
	if (m.visibility === "project") return m.cwd === cwd;
	if (scope === "cwd") return m.cwd === cwd || m.cwd === null;
	return m.cwd === cwd || m.cwd === null || PERSONAL_KINDS.has(m.kind);
}

interface CandidatePool {
	rows: MemoryRow[];
	scores: Map<number, number>;
	/** How many rows came from real FTS hits (vs LIKE fallback / recency channel). */
	ftsHitCount: number;
}

/**
 * Full-store retrieval: trigram FTS (BM25) ∪ recent ∪ pinned, fused with
 * recency / evidence / pinned boosts. Cost is proportional to matches, not
 * store size — every active memory is reachable, no recency/evidence gate.
 */
function gatherCandidates(
	db: ReturnType<typeof getDb>,
	query: string,
	owner: string,
	scope: RecallScope,
	cwd: string | null,
	opts: { excavate?: boolean; extraQuery?: string; domains?: string[]; timeFrom?: string } = {},
): CandidatePool {
	const statuses = opts.excavate ? ["active", "absorbed", "superseded", "archived"] : ["active"];
	const hits = new Map<number, FtsHit>();
	for (const h of ftsSearchScored(db, query, 60, owner, statuses)) hits.set(h.row.id, h);
	if (opts.extraQuery) {
		for (const h of ftsSearchScored(db, opts.extraQuery, 60, owner, statuses)) {
			if (!hits.has(h.row.id)) hits.set(h.row.id, h);
		}
	}

	const rows = new Map<number, MemoryRow>();
	for (const h of hits.values()) rows.set(h.row.id, h.row);

	const statusIn = statuses.map(() => "?").join(",");
	// Recency channel: "working-memory warmth" even when no keyword overlaps.
	const recent = db
		.prepare(
			`SELECT * FROM memories WHERE status IN (${statusIn}) AND owner = ? ORDER BY last_seen_at DESC LIMIT 20`,
		)
		.all(...statuses, owner) as unknown as MemoryRow[];
	for (const m of recent) if (!rows.has(m.id)) rows.set(m.id, m);
	// Pinned channel: constitution members are always candidates.
	const pinned = db
		.prepare(`SELECT * FROM memories WHERE status IN (${statusIn}) AND owner = ? AND pinned = 1`)
		.all(...statuses, owner) as unknown as MemoryRow[];
	for (const m of pinned) if (!rows.has(m.id)) rows.set(m.id, m);
	// Domain channel (T2-driven): same-domain memories when query understanding fired.
	if (opts.domains && opts.domains.length > 0) {
		const domIn = opts.domains.map(() => "?").join(",");
		const sameDomain = db
			.prepare(
				`SELECT * FROM memories WHERE status IN (${statusIn}) AND owner = ? AND domain IN (${domIn})
				 ORDER BY evidence DESC, last_seen_at DESC LIMIT 30`,
			)
			.all(...statuses, owner, ...opts.domains) as unknown as MemoryRow[];
		for (const m of sameDomain) if (!rows.has(m.id)) rows.set(m.id, m);
	}

	// Fusion scoring: relevance dominates; time is a weak boost + tiebreaker, never a gate.
	const nowMs = Date.now();
	const scores = new Map<number, number>();
	let ftsHitCount = 0;
	const out: MemoryRow[] = [];
	for (const m of rows.values()) {
		if (!scopeOk(m, scope, cwd)) continue;
		if (opts.timeFrom && m.last_seen_at < opts.timeFrom) continue;
		const hit = hits.get(m.id);
		const base = hit ? hit.hitScore : 0.2;
		if (hit && hit.hitScore >= 1) ftsHitCount++;
		const ageDays = Math.max(0, (nowMs - new Date(m.last_seen_at).getTime()) / 86_400_000);
		const recencyBoost = 0.3 * Math.pow(0.5, ageDays / 30); // half-life 30d
		const evidenceBoost = 0.1 * Math.log1p(m.evidence);
		const pinnedBoost = m.pinned ? 0.5 : 0;
		scores.set(m.id, base * (1 + recencyBoost + evidenceBoost + pinnedBoost));
		out.push(m);
	}
	out.sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0));
	return { rows: out, scores, ftsHitCount };
}

/**
 * LLM-driven candidate pool (deep mode): the domain channel opened by query
 * understanding ∪ recent ∪ pinned. NO string retrieval in the normal path —
 * keyword matching cannot tell a subject from an example (a turn that uses
 * "显卡" as an analogy is not about GPUs), and its worst failure (a good
 * memory never entering the pool) is fatal. Every candidate here was invited
 * by meaning; the reranker makes the final call.
 */
/**
 * Candidate pool for the deep path: ALL active memories the scope allows,
 * ordered (evidence, recency, pinned) only so the cap keeps the best.
 * v1.4: no domain gating — the selector reads the whole store's positioning
 * lines, so a mis-filed memory can no longer be shut out of the pool.
 */
function gatherChannels(
	db: ReturnType<typeof getDb>,
	owner: string,
	scope: RecallScope,
	cwd: string | null,
	includeInternal = false,
): CandidatePool {
	const rows = db
		.prepare(`SELECT * FROM memories WHERE status = 'active' AND owner = ?`)
		.all(owner) as unknown as MemoryRow[];
	const out: MemoryRow[] = [];
	for (const m of rows) {
		// ruyi 自身架构/注入参数史只在明确讨论 ruyi 时出场，日常编程不抢位。
		if (!includeInternal && m.domain === "ruyi-internal") continue;
		if (!scopeOk(m, scope, cwd)) continue;
		out.push(m);
	}
	// Stable id order: last_seen_at changes on every injection, which would reshuffle
	// the listing and defeat the provider's prefix cache. Stability wins (bench-verified).
	out.sort((a, b) => a.id - b.id);
	return { rows: out, scores: new Map(), ftsHitCount: 0 };
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Topic context: rolling summary + the user's turns of this topic, so a bare follow-up query
// ("which parts can't be eaten?") is read against the topic, not in a vacuum.
// ---------------------------------------------------------------------------

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

const CONTEXT_BUDGET = 32_000;

/**
 * Layered topic context (long → mid → short term), assembled within 32K chars:
 *  1. topic summary (long-term: what this conversation is about)
 *  2. last 3 user turns verbatim, ≤4K each (short-term: the exact live wording)
 *  3. per-turn gists, newest first, until the budget runs out (mid-term)
 * A reply without a gist yet (or whose gist failed) contributes its raw user
 * text, clipped. Everything here is a regenerable view over replies — the raw
 * turns are the permanent record.
 */
export function assembleTopicContext(db: ReturnType<typeof getDb>, topicId: number, summary: string): string {
	const replies = getReplies(db, topicId);
	if (!summary && replies.length === 0) return "";
	const parts: string[] = [];
	let used = 0;
	const push = (s: string): boolean => {
		if (used + s.length > CONTEXT_BUDGET) return false;
		parts.push(s);
		used += s.length;
		return true;
	};
	if (summary) push(`话题概要：${summary}`);
	const verbatim = replies.slice(-3);
	const verbatimIds = new Set(verbatim.map((r) => r.reply_id));
	push(
		`最近用户轮原文：\n${verbatim.map((r) => `${r.reply_id}. ${clip(r.query.replace(/\s+/g, " "), 4000)}`).join("\n")}`,
	);
	const gistLines: string[] = [];
	for (const r of [...replies].reverse()) {
		if (verbatimIds.has(r.reply_id)) continue;
		const line = `${r.reply_id}. ${r.gist || `用户：${clip(r.query.replace(/\s+/g, " "), 300)}`}`;
		if (used + line.length + 20 > CONTEXT_BUDGET) break;
		gistLines.push(line);
		used += line.length;
	}
	if (gistLines.length > 0) push(`逐轮纪要（新→旧）：\n${gistLines.join("\n")}`);
	return parts.join("\n");
}

/** The current query anchored against the assembled topic context. */
function withTopicContext(query: string, context: string): string {
	if (!context) return query;
	return `${query}\n\n【本话题上下文】\n${context}`;
}

/**
 * Generate (or regenerate) the 1-2 sentence gist of one Q+A reply pair.
 * Daytime: recall tier (flash) — fast and off the critical path. Nightly
 * regeneration uses step "gist-regen" (dream tier → k3-class thinking) to
 * rewrite drifted gists from the raw turns (gist = regenerable view, never a chain).
 */
export async function generateReplyGist(
	db: ReturnType<typeof getDb>,
	topicId: number,
	replyId: number,
	opts: { dream?: boolean } = {},
): Promise<boolean> {
	const row = db
		.prepare(`SELECT query, answer FROM replies WHERE topic_id = ? AND reply_id = ?`)
		.get(topicId, replyId) as { query: string; answer: string } | undefined;
	if (!row || !row.answer) return false;
	const summary = getTopicSummary(db, topicId);
	const recent = getReplies(db, topicId)
		.filter((r) => r.reply_id < replyId && r.gist)
		.slice(-3)
		.map((r) => `${r.reply_id}. ${r.gist}`);
	const ref = [summary && `话题概要：${summary}`, recent.length > 0 && `最近纪要：\n${recent.join("\n")}`].filter(Boolean).join("\n");
	const result = await complete({
		system: loadPrompt("reply-gist"),
		user: `${ref ? `REFERENCE（仅供还原指代，不可取事实）：\n${ref}\n\n` : ""}USER（原文）：\n${clip(row.query, 8000)}\n\nASSISTANT（原文）：\n${clip(row.answer, 8000)}`,
		step: opts.dream ? "gist-regen" : "reply-gist",
		maxTokens: 200,
		json: false, // prose output — forced JSON makes flash wrap it in envelopes
	});
	const gist = result.text.trim();
	if (!gist) return false;
	// Grounding guard (learned from a live failure: flash once answered
	// "[2025.10]" for a degenerate fragment): the gist must share at least one
	// real token with the raw source — verbatim-grounding, enforced in code.
	const source = `${row.query}\n${row.answer}`;
	const tokens = gist.match(/[\u4e00-\u9fff]{2,}|[A-Za-z0-9]{4,}/g) ?? [];
	if (tokens.length === 0 || !tokens.some((t) => source.includes(t))) return false;
	setReplyGist(db, topicId, replyId, gist);
	return true;
}

/**
 * Nightly gist regeneration (dream tier, k3-class thinking): rewrite the gists
 * of recently-active topics from their raw turns. Daytime gists (flash) are
 * views over the raw record — regeneration is the drift-repair loop.
 */
export async function regenRecentGists(
	db: ReturnType<typeof getDb>,
	opts: { days?: number; max?: number } = {},
): Promise<number> {
	const days = opts.days ?? 7;
	const max = opts.max ?? 150;
	const rows = db
		.prepare(
			`SELECT r.topic_id, r.reply_id FROM replies r JOIN topics t ON t.topic_id = r.topic_id
			 WHERE r.answer != '' AND t.last_seen_at > datetime('now', ?)
			 ORDER BY r.topic_id DESC, r.reply_id ASC LIMIT ?`,
		)
		.all(`-${days} days`, max) as unknown as { topic_id: number; reply_id: number }[];
	let n = 0;
	for (const r of rows) {
		try {
			if (await generateReplyGist(db, r.topic_id, r.reply_id, { dream: true })) n++;
		} catch {
			// Keep the old gist; tomorrow is another run.
		}
	}
	return n;
}

/**
 * Fallback gist refresh for turns where rerank didn't run (short-circuit / fast mode).
 * Incremental by construction: only the turns since the last refresh are sent, and
 * trivial chatter (< 15 chars of new content) skips the LLM entirely.
 */
async function refreshSummaryFallback(
	db: ReturnType<typeof getDb>,
	topicId: number,
	replyId: number,
): Promise<void> {
	try {
		const stale = turnsSinceSummary(db, topicId);
		if (stale < 8) return;
		const turns = getRecentQueries(db, topicId, Math.min(stale, 12));
		if (turns.join("").replace(/\s+/g, "").length < 15) return; // 打字太少，不提取
		const old = getTopicSummary(db, topicId);
		const turnBlock = turns.map((q, i) => `${i + 1}. ${clip(q.replace(/\s+/g, " "), 200)}`).join("\n");
		const result = await complete({
			system: loadPrompt("topic-summary"),
			user: `OLD SUMMARY:\n${old || "(empty)"}\n\nNEW TURNS since last refresh:\n${turnBlock}`,
			step: "topic-summary",
			maxTokens: 200,
		});
		const summary = result.text.trim();
		if (summary) setTopicSummary(db, topicId, summary, replyId);
	} catch {
		// Summary is a best-effort boost; never let it break recall.
	}
}

// ---------------------------------------------------------------------------
// The one-call selector (v1.4, user-ruled design): the ENTIRE active store —
// every memory's positioning line, every profile chapter's directory line —
// goes to the selector (recall tier, thinking off) together with the topic
// context. It points at the ids whose content would change the answer.
// Empty selection = this turn needs no memory (generic knowledge).
// understand+rerank merged into this single call: the store at human scale
// (hundreds of items) fits in one listing, and a mis-filed domain can no
// longer shut a memory out — the worst failure of the gated design.
// ---------------------------------------------------------------------------
async function pick(
	db: ReturnType<typeof getDb>,
	query: string,
	pool: MemoryRow[],
	limit: number,
	owner: string,
	alreadyBlock?: string,
	profileMax = 3,
	step = "rerank",
): Promise<{ ids: number[]; profileIds: number[]; gist: string | null; activation: ActivationMode }> {
	if (pool.length === 0) return { ids: [], profileIds: [], gist: null, activation: fallbackActivation(query) };
	// One short positioning line per memory: the display handle when one
	// exists, otherwise the clipped summary. Keywords are deliberately NOT
	// shown — they feed the FTS bypass, and appending them doubled the listing
	// (~50K chars) without improving selection in the A/B. Semantic matching is
	// the model's job; literal matching is the index's job.
	const handle = (m: MemoryRow): string => m.mini.trim() || clip(m.summary.replace(/\s+/g, " "), 48);
	const listing = pool
		.map((m) => `[id ${m.id}] (${m.kind}) ${handle(m)}`)
		.join("\n");
	const profiles = listProfiles(db, owner);
	const profileById = new Map(profiles.map((p) => [p.id, p]));
	const profileLine = (p: ProfileRow) => {
		const parent = p.parent_id ? profileById.get(p.parent_id) : undefined;
		const label = parent ? `${parent.title} / ${p.title}` : p.title;
		const abs = p.abstract || clip(p.content.replace(/\s+/g, " "), 60);
		return `[id ${p.id}] ${label} — ${abs}`;
	};
	const profileBlock = profiles.length > 0 ? `\n\nPORTRAIT CHAPTERS:\n${profiles.map(profileLine).join("\n")}` : "";
	const already = alreadyBlock ? `\n\nALREADY INJECTED:\n${alreadyBlock}` : "";
	const picked = await completeJson<{ ids?: number[]; profile_ids?: number[]; topic_gist?: string | null; activation?: string }>({
		system: loadPrompt("pick"),
		// Static listing first, per-turn variables (query, already-injected) last:
		// the provider's prefix cache then hits on the 13K-token listing every turn.
		user: `MEMORIES:\n${listing}${profileBlock}\n\nCONTEXT:\n${query}${already}\n\nPick at most ${limit} memory ids and up to ${profileMax} profile ids.`,
		step,
	});
	const valid = new Set(pool.map((m) => m.id));
	const validProfiles = new Set(profiles.map((p) => p.id));
	// The model may return ids as strings ("18") — coerce before matching.
	const coerce = (arr: unknown): number[] =>
		(Array.isArray(arr) ? arr : []).map((x) => Number(x)).filter((n) => Number.isInteger(n));
	const activation = normalizeActivation(picked.activation, query);
	const constrained = constrainActivation(
		pool,
		coerce(picked.ids).filter((id) => valid.has(id)),
		coerce(picked.profile_ids).filter((id) => validProfiles.has(id)),
		activation,
		limit,
		profileMax,
	);
	return {
		...constrained,
		gist: typeof picked.topic_gist === "string" ? picked.topic_gist : null,
		activation,
	};
}

// ---------------------------------------------------------------------------
// Agent-initiated probe: one probe-tier selector call over the whole-store
// listing, returns one-line POINTERS only — no content, no injection, no
// ledger. Designed to be called liberally: cheap, and the agent filters the
// hints itself, so over-hinting is harmless while a missed hit is the real loss.
// ---------------------------------------------------------------------------
type ProbeResult = { hints: Array<{ id: number; kind: string; line: string }>; profiles: Array<{ id: number; title: string }>; activation?: ActivationMode };

function probeResult(
	db: ReturnType<typeof getDb>,
	pool: MemoryRow[],
	picked: { ids: number[]; profileIds: number[] },
	activation?: ActivationMode,
): ProbeResult {
	const byId = new Map(pool.map((m) => [m.id, m]));
	const hints = picked.ids
		.map((id) => byId.get(id))
		.filter((m): m is MemoryRow => !!m)
		.map((m) => ({ id: m.id, kind: m.kind, line: clip(m.summary, 100) }));
	const profiles = picked.profileIds
		.map((id) => getProfile(db, id))
		.filter((p): p is NonNullable<typeof p> => !!p)
		.map((p) => ({ id: p.id, title: p.title }));
	return { hints, profiles, ...(activation ? { activation } : {}) };
}

/** Flat whole-store selector, kept as the fallback and the A/B baseline.
 *  IMPORTANT: no 400-id head cut — that silently hid the newest memories once
 *  the store grew past the cap (stable id order made it systematically the new
 *  ones, not random ones). */
export async function probeFlat(
	question: string,
	owner: string,
	cwd: string | null = null,
	scope?: RecallScope,
): Promise<ProbeResult> {
	const startedAt = Date.now();
	const config = loadConfig();
	const db = getDb(config.dbPath);
	const pool = gatherChannels(db, owner, scope ?? config.recall.defaultScope, cwd).rows;
	if (pool.length === 0) return { hints: [], profiles: [] };
	const picked = await pick(db, question, pool, 8, owner, undefined, 5, "probe-pick");
	const result = probeResult(db, pool, picked, picked.activation);
	logRecall(db, { owner, query: question, mode: "probe", hits: result.hints.length, latencyMs: Date.now() - startedAt, detail: { pool: pool.length, strategy: "flat", activation: picked.activation } });
	return result;
}

/**
 * Three-step associative retrieval, modeled after how a person searches memory:
 * a thin self-index ("what do I roughly know") routes to a root shelf, the
 * root's chapter titles pick the specialist chapters worth opening, and only
 * those chapters' memory pointers are compared.
 *
 * The hierarchy is NAVIGATION, NEVER A GATE: direct FTS hits and every
 * not-yet-woven memory join the final step even when routing missed their
 * shelf. A wrong route therefore costs tokens, not recall.
 *
 * L0 root cards → L1 chapter titles → L2 chapter memory pointers → (caller
 * fetches full content via recall-by-ids). Three cheap LLM calls at most.
 */
export async function probeHierarchical(
	question: string,
	owner: string,
	cwd: string | null = null,
	scope?: RecallScope,
	opts?: { alreadyText?: string; hostname?: string; memoryCap?: number; profileCap?: number },
): Promise<ProbeResult> {
	const startedAt = Date.now();
	const config = loadConfig();
	const db = getDb(config.dbPath);
	const effectiveScope = scope ?? config.recall.defaultScope;
	const wantsInternal = /\bruyi\b|如忆/i.test(question);
	const allProfiles = listProfiles(db, owner).filter((p) => p.status === "active" && (wantsInternal || !(p.theme ?? "").startsWith("internal/")));
	const byProfile = new Map(allProfiles.map((p) => [p.id, p]));
	const roots = allProfiles.filter((p) => !p.parent_id);
	if (roots.length === 0) return probeFlat(question, owner, cwd, effectiveScope);

	const pool = gatherChannels(db, owner, effectiveScope, cwd, wantsInternal).rows;
	const memoryCap = opts?.memoryCap ?? 6;
	const profileCap = opts?.profileCap ?? 3;

	// L0: the total portrait is just the root cards — thin but complete.
	const rootListing = roots
		.map((p) => `[id ${p.id}] ${p.title} — ${p.abstract || clip(p.content.replace(/\s+/g, " "), 80)}`)
		.join("\n");
	const route = await completeJson<{ relevant?: unknown; root_ids?: unknown; search_terms?: unknown; activation?: string }>({
		system: loadPrompt("probe-root"),
		user: `SELF INDEX (root portraits):\n${rootListing}\n\nQUESTION:\n${question}\n\nDecide relevance first. If relevant, pick exactly one root id; a second only when the question genuinely spans two shelves.`,
		step: "probe-pick",
	});
	const activation = normalizeActivation(route.activation, question);
	const rootIds = (Array.isArray(route.root_ids) ? route.root_ids : [])
		.map(Number)
		.filter((id) => roots.some((p) => p.id === id))
		.slice(0, 2);
	// Relevance gate: a turn that would read the same for a stranger needs no
	// memory at all. One short call (~1K tokens) instead of a whole-store pass.
	if (route.relevant === false || (rootIds.length === 0 && route.relevant !== true)) {
		const result: ProbeResult = { hints: [], profiles: [], activation };
		logRecall(db, { owner, query: question, mode: "probe", hits: 0, latencyMs: Date.now() - startedAt, detail: { strategy: "hierarchical3", gate: "not-relevant", rootIds: [], activation } });
		return result;
	}
	if (rootIds.length === 0) {
		// Relevant but unroutable: fall through to the whole-store selector so a
		// routing miss never hides a memory.
		const flat = await probeFlat(question, owner, cwd, effectiveScope);
		logRecall(db, { owner, query: question, mode: "probe", hits: flat.hints.length, latencyMs: Date.now() - startedAt, detail: { strategy: "flat-after-gate", activation } });
		return { ...flat, activation };
	}

	// Selected roots + all their descendants form the specialist shelves.
	const shelfProfiles = new Map<number, ProfileRow>();
	const addTree = (id: number) => {
		if (shelfProfiles.has(id)) return;
		const p = byProfile.get(id);
		if (!p) return;
		shelfProfiles.set(id, p);
		for (const child of allProfiles.filter((x) => x.parent_id === id)) addTree(child.id);
	};
	for (const id of rootIds) addTree(id);

	const poolById = new Map(pool.map((m) => [m.id, m]));
	const candidateMemories = new Map<number, MemoryRow>();
	for (const p of shelfProfiles.values()) {
		let ids: number[] = [];
		try { ids = JSON.parse(p.memory_ids || "[]") as number[]; } catch { /* tolerate a bad old card */ }
		for (const id of ids) {
			const m = poolById.get(id);
			if (m) candidateMemories.set(id, m);
		}
	}

	// Direct-association bypass: model-suggested search terms → FTS/LIKE over
	// the ENTIRE store, then scope-filtered. This catches mis-filed memories.
	const terms = (Array.isArray(route.search_terms) ? route.search_terms : [])
		.filter((x): x is string => typeof x === "string")
		.map((x) => x.trim())
		.filter(Boolean)
		.slice(0, 6);
	for (const hit of ftsSearchScored(db, [...terms, question].join(" "), 30, owner)) {
		const m = poolById.get(hit.row.id);
		if (m) candidateMemories.set(m.id, m);
	}

	// Recency/unwoven bypass: memories not yet referenced by any active profile
	// are all visible. Nightly weaving must never be a prerequisite for being
	// findable.
	const woven = new Set<number>();
	for (const p of allProfiles) {
		try { for (const id of JSON.parse(p.memory_ids || "[]") as number[]) woven.add(id); } catch { /* ignore */ }
	}
	for (const m of pool) if (!woven.has(m.id)) candidateMemories.set(m.id, m);

	const candidates = [...candidateMemories.values()].sort((a, b) => a.id - b.id);
	const shelfList = [...shelfProfiles.values()];
	// If routing found nothing, direct/unwoven candidates still get a fair
	// judgement; an empty candidate set is the only legitimate early exit.
	if (candidates.length === 0 && shelfList.length === 0) {
		logRecall(db, { owner, query: question, mode: "probe", hits: 0, latencyMs: Date.now() - startedAt, detail: { strategy: "hierarchical3", rootIds, candidates: 0, activation } });
		return { hints: [], profiles: [], activation };
	}

	const memoryListing = candidates.map((m) => {
		// Evidence for compare-and-choose, not an opaque salience number. The
		// selector can now prefer a fresh user correction over an old inference.
		const meta = [
			m.origin === "user_stated" ? "USER-STATED" : "inferred",
			`evidence×${m.evidence}`,
			`confidence ${m.confidence.toFixed(2)}`,
			`updated ${m.updated_at.slice(0, 10)}`,
		].join(", ");
		const freshExplicit = m.origin === "user_stated" && Date.now() - new Date(m.updated_at).getTime() < 3 * 86_400_000;
		const excerpt = freshExplicit ? `\n  evidence: ${clip(m.content.replace(/\s+/g, " "), 160)}` : "";
		return `[id ${m.id}] (${m.kind}; ${meta}) ${clip(m.summary, 90)}${excerpt}`;
	}).join("\n");
	const profileListing = shelfList
		.map((p) => {
			const parent = p.parent_id ? byProfile.get(p.parent_id) : undefined;
			return `[id ${p.id}] ${parent ? `${parent.title} / ` : ""}${p.title} — ${p.abstract || clip(p.content.replace(/\s+/g, " "), 80)}`;
		})
		.join("\n");
	// Environment block lets the selector reject machine-specific facts that
	// belong to ANOTHER machine/server than the one the user is on right now.
	const envBlock = `ENVIRONMENT OF THIS CONVERSATION (facts about hardware/software/paths/IPs/topology must belong to THIS machine or project):\ncwd: ${cwd ?? "(not given)"}\nhost: ${opts?.hostname ?? osHostname()}`;
	const alreadyBlock = opts?.alreadyText
		? `\n\nALREADY INJECTED IN THIS CONVERSATION (never pick these, and never pick a reworded variant of the same point):\n${opts.alreadyText}`
		: "";
	const leaf = await completeJson<{ ids?: unknown; profile_ids?: unknown }>({
		system: loadPrompt("probe-leaf"),
		user: `SPECIALIST PORTRAITS:\n${profileListing || "(none)"}\n\nMEMORY POINTERS (including direct-search and unwoven bypass candidates):\n${memoryListing || "(none)"}\n\nACTIVATION MODE:\n${activation}\n\n${envBlock}\n\nQUESTION:\n${question}\n${alreadyBlock}\n\nPick up to ${memoryCap} memory ids and up to ${profileCap} profile ids (prefer the 1-2 most on-point portrait cards; give the specific machine ledger card when asked about a machine).`,
		step: "probe-pick",
	});
	const coerce = (arr: unknown) => (Array.isArray(arr) ? arr : []).map(Number).filter(Number.isInteger);
	const chosen = [...new Set(coerce(leaf.ids).filter((id) => candidateMemories.has(id)))];
	// Stable partition: when the selector kept a fresh explicit correction, do
	// not bury it below older background merely because of model output order.
	const isFreshExplicit = (id: number) => {
		const m = candidateMemories.get(id);
		return !!m && m.origin === "user_stated" && Date.now() - new Date(m.updated_at).getTime() < 3 * 86_400_000;
	};
	const ids = [...chosen.filter(isFreshExplicit), ...chosen.filter((id) => !isFreshExplicit(id))];
	const profileIds = [...new Set(coerce(leaf.profile_ids).filter((id) => shelfProfiles.has(id)))];
	// Budgeted portrait selection (whole chapters, no mid-text truncation).
	const budgetedProfiles = fitProfilesWithinBudget(profileIds, byProfile, 6500);
	const activated = constrainActivation(candidates, ids, budgetedProfiles, activation, memoryCap, profileCap);
	const result = probeResult(db, candidates, activated, activation);
	logRecall(db, {
		owner, query: question, mode: "probe", hits: result.hints.length, latencyMs: Date.now() - startedAt,
		detail: { strategy: "hierarchical3", rootIds, chapters: shelfList.map((p) => p.id), candidates: candidates.length, unwoven: pool.filter((m) => !woven.has(m.id)).length, activation },
	});
	return result;
}

/**
 * One-call semantic scan: the whole-store handle listing through the cheap
 * probe model. It is what "frequent probing" should cost — one short call,
 * no routing — while still understanding that "我开的什么车" is about the
 * 风云X3L entry. Returns pointers only.
 */
export async function probeScan(
	question: string,
	owner: string,
	cwd: string | null = null,
	scope?: RecallScope,
): Promise<ProbeResult> {
	const startedAt = Date.now();
	const config = loadConfig();
	const db = getDb(config.dbPath);
	const pool = gatherChannels(db, owner, scope ?? config.recall.defaultScope, cwd).rows;
	if (pool.length === 0) return { hints: [], profiles: [] };
	const picked = await pick(db, question, pool, 5, owner, undefined, 0, "probe-pick");
	const result = probeResult(db, pool, { ids: picked.ids, profileIds: [] }, picked.activation);
	logRecall(db, { owner, query: question, mode: "probe", hits: result.hints.length, latencyMs: Date.now() - startedAt, detail: { strategy: "scan", pool: pool.length, activation: picked.activation } });
	return result;
}

export function probeQuick(
	question: string,
	owner: string,
	cwd: string | null = null,
	scope?: RecallScope,
	limit = 5,
): ProbeResult {
	const startedAt = Date.now();
	const config = loadConfig();
	const db = getDb(config.dbPath);
	const effectiveScope = scope ?? config.recall.defaultScope;
	const pool = gatherCandidates(db, question, owner, effectiveScope, cwd);
	// Only real matches are pointers: the recency/pinned channels alone would
	// make every probe look like a hit.
	const hits = pool.rows
		.filter((m) => (pool.scores.get(m.id) ?? 0) >= 0.5)
		.map((m) => ({ id: m.id, kind: m.kind, line: clip(m.summary, 100) }))
		.slice(0, limit);
	logRecall(db, { owner, query: question, mode: "probe", hits: hits.length, latencyMs: Date.now() - startedAt, detail: { strategy: "quick", pool: pool.rows.length, activation: fallbackActivation(question) } });
	return { hints: hits, profiles: [], activation: fallbackActivation(question) };
}

export async function probe(
	question: string,
	owner: string,
	cwd: string | null = null,
	scope?: RecallScope,
	tier: "quick" | "scan" | "semantic" = "semantic",
): Promise<ProbeResult> {
	if (tier === "quick") return probeQuick(question, owner, cwd, scope);
	if (tier === "scan") {
		try {
			return await probeScan(question, owner, cwd, scope);
		} catch {
			return probeQuick(question, owner, cwd, scope); // zero-LLM floor: never fail a scan
		}
	}
	const config = loadConfig();
	if (config.recall.probeStrategy === "flat") return probeFlat(question, owner, cwd, scope);
	try {
		return await probeHierarchical(question, owner, cwd, scope);
	} catch {
		// A routing failure must never make memory unavailable: degrade to the
		// flat selector (which itself has the usual FTS degradation paths).
		return probeFlat(question, owner, cwd, scope);
	}
}

/**
 * Cheap pre-check for automatic injection: would this turn read the same for a
 * stranger? Only the root portrait index (a dozen lines) is shown. True means
 * "no memory needed" — the expected outcome for most turns.
 */
export async function turnIsIrrelevant(db: ReturnType<typeof getDb>, query: string, owner: string): Promise<boolean> {
	const roots = listProfiles(db, owner).filter((p) => p.status === "active" && !p.parent_id);
	if (roots.length === 0) return false;
	const listing = roots
		.map((p) => `[id ${p.id}] ${p.title} — ${p.abstract || clip(p.content.replace(/\s+/g, " "), 80)}`)
		.join("\n");
	const route = await completeJson<{ relevant?: unknown; root_ids?: unknown }>({
		system: loadPrompt("probe-root"),
		user: `SELF INDEX (root portraits):\n${listing}\n\nTURN:\n${clip(query, 6000)}\n\nDecide relevance first. If relevant, pick exactly one root id.`,
		step: "probe-pick",
		maxTokens: 300,
	});
	if (route.relevant === false) return true;
	const ids = (Array.isArray(route.root_ids) ? route.root_ids : []).map(Number).filter((id) => roots.some((p) => p.id === id));
	return ids.length === 0 && route.relevant !== true;
}

// ---------------------------------------------------------------------------
// Public entry: fast / deep / excavate
// ---------------------------------------------------------------------------

export async function recall(
	query: string,
	k: number | undefined,
	owner: string,
	cwd: string | null = null,
	scope?: RecallScope,
	mode: RecallMode = "deep",
	opts?: { conversation?: string; auto?: boolean; ids?: number[]; profileIds?: number[]; hostname?: string },
): Promise<RecallResult> {
	const startedAt = Date.now();
	const config = loadConfig();
	const db = getDb(config.dbPath);
	const limit = Math.min(k ?? config.inject.recallK, 20);
	const effectiveScope = scope ?? config.recall.defaultScope;

	// Auto-injection dedup: a conversation never receives the same item twice.
	// The ledger also lets us skip the LLM entirely when nothing new could surface.
	const ledger = opts?.auto && opts.conversation ? getInjectedItems(db, opts.conversation) : null;
	const turn = ledger && opts?.conversation ? getOrCreateTopic(db, opts.conversation, query) : null;
	const topicSummary = turn ? getTopicSummary(db, turn.topicId) : "";
	const contextQuery = turn ? withTopicContext(query, assembleTopicContext(db, turn.topicId, topicSummary)) : query;
	const logNew = (memories: MemoryRow[], profiles: ProfileRow[]) => {
		if (!ledger || !opts?.conversation || !turn) return;
		const items = [...memories.map((m) => `m:${m.id}`), ...profiles.map((p) => `p:${p.id}`)];
		logInjections(db, opts.conversation, items);
		logReply(db, turn.topicId, turn.replyId, query, items);
		void refreshSummaryFallback(db, turn.topicId, turn.replyId);
	};

	// L2 evidence fetch after probe: ids came from the pointer layer, so this is
	// pure SQL — never pay for a second whole-store semantic selection.
	if (opts?.ids !== undefined || opts?.profileIds !== undefined) {
		const ids = [...new Set((opts.ids ?? []).filter(Number.isInteger))].slice(0, limit);
		const profileIds = [...new Set((opts.profileIds ?? []).filter(Number.isInteger))].slice(0, 5);
		const memories = getByIds(db, ids).filter((m) => m.owner === owner && (mode === "excavate" || m.status === "active"));
		const profiles = profileIds
			.map((id) => getProfile(db, id))
			.filter((p): p is ProfileRow => !!p && p.owner === owner && (mode === "excavate" || p.status === "active"));
		logNew(memories, profiles);
		logRecall(db, { owner, query, mode, hits: memories.length, latencyMs: Date.now() - startedAt, detail: { byIds: true, memories: memories.length, profiles: profiles.length } });
		return { memories, profiles, deduped: 0, topicId: turn?.topicId, replyId: turn?.replyId };
	}

	// fast / excavate: T1 only, zero tokens.
	if (mode !== "deep") {
		let pool = gatherCandidates(db, query, owner, effectiveScope, cwd, { excavate: mode === "excavate" });
		let suppressed = 0;
		if (ledger) {
			const before = pool.rows.length;
			pool = { ...pool, rows: pool.rows.filter((m) => !ledger.has(`m:${m.id}`)) };
			suppressed = before - pool.rows.length;
		}
		const memories = pool.rows.slice(0, limit);
		logRecall(db, {
			owner,
			query,
			mode,
			hits: memories.length,
			latencyMs: Date.now() - startedAt,
			detail: { candidates: pool.rows.length, ftsHits: pool.ftsHitCount, deduped: suppressed },
		});
		logNew(memories, []);
		return { memories, profiles: [], deduped: suppressed, topicId: turn?.topicId, replyId: turn?.replyId };
	}

	// deep: ONE selector call sees the entire active store (positioning lines +
	// portrait directory) with the topic context, and points at what would
	// change the answer. No domain gate, no second stage — at human store scale
	// (hundreds of items) the whole listing fits, so the worst failure of the
	// gated design (a good memory never entering the pool) is structurally
	// gone. FTS survives only in mode=fast/excavate and as degraded fallback.
	let pool = gatherChannels(db, owner, effectiveScope, cwd, /\bruyi\b|如忆/i.test(contextQuery));

	// Dedup pre-filter + LLM short-circuit: if every candidate was already
	// injected into this conversation, the LLM could only pick repeats —
	// skip the call entirely (zero tokens, zero noise).
	let suppressed = 0;
	if (ledger) {
		const before = pool.rows.length;
		pool = { ...pool, rows: pool.rows.filter((m) => !ledger.has(`m:${m.id}`)) };
		suppressed = before - pool.rows.length;
		if (before > 0 && pool.rows.length === 0) {
			logRecall(db, {
				owner,
				query,
				mode: "deep",
				hits: 0,
				latencyMs: Date.now() - startedAt,
				detail: { shortCircuit: "ledger", deduped: suppressed },
			});
			if (turn) {
				logReply(db, turn.topicId, turn.replyId, query, []);
				void refreshSummaryFallback(db, turn.topicId, turn.replyId);
			}
			return { memories: [], profiles: [], deduped: suppressed, topicId: turn?.topicId, replyId: turn?.replyId };
		}
	}

	// Automatic injection rides the same hierarchical path as an agent probe:
	// relevance gate (root index, ~1K tokens) → ONE shelf's pointers (~5–15K).
	// The whole-store pass below is only the fallback when routing cannot place
	// a relevant turn. Paying for the gate and then for the whole store anyway
	// was the worst of both (74K tokens observed on one turn).
	let hier: { ids: number[]; profileIds: number[]; activation: ActivationMode } | null = null;
	let activation: ActivationMode = fallbackActivation(contextQuery);
	try {
		// Give the router/selector the ledger of what this conversation ALREADY has:
		// without it the leaf selector keeps picking reworded variants of injected points.
		let alreadyText: string | undefined;
		if (ledger && ledger.size > 0) {
			const lines: string[] = [];
			const mIds = [...ledger].filter((x) => x.startsWith("m:")).map((x) => Number(x.slice(2))).slice(0, 60);
			for (const m of getByIds(db, mIds)) lines.push(`[memory #${m.id}] ${m.summary}`);
			for (const k of [...ledger].filter((x) => x.startsWith("p:")).slice(0, 20)) {
				const p = getProfile(db, Number(k.slice(2)));
				if (p) lines.push(`[portrait #${p.id}] ${p.title} — ${p.abstract}`);
			}
			if (lines.length) alreadyText = lines.join("\n");
		}
		const h = await probeHierarchical(contextQuery, owner, cwd, effectiveScope, {
			alreadyText,
			hostname: opts?.hostname,
			memoryCap: opts?.auto ? 4 : 6,
			profileCap: opts?.auto ? 2 : 3,
		});
		activation = h.activation ?? activation;
		hier = { ids: h.hints.map((x) => x.id).filter((id) => pool.rows.some((m) => m.id === id) && !ledger?.has(`m:${id}`)), profileIds: h.profiles.map((p) => p.id).filter((id) => !ledger?.has(`p:${id}`)), activation };
		if (hier.ids.length === 0 && hier.profileIds.length === 0) {
			// Gate said "not relevant" (or the shelf held nothing new for this
			// conversation): nothing to inject, nothing more to pay for.
			if (turn) {
				logReply(db, turn.topicId, turn.replyId, query, []);
				void refreshSummaryFallback(db, turn.topicId, turn.replyId);
			}
			logRecall(db, { owner, query, mode: "deep", hits: 0, latencyMs: Date.now() - startedAt, detail: { gate: "not-relevant", deduped: suppressed, activation } });
			return { memories: [], profiles: [], deduped: suppressed, topicId: turn?.topicId, replyId: turn?.replyId, activation };
		}
	} catch (err) {
		// Routing/gate outage must never make memory unavailable: whole-store selection.
		console.error(`[ruyi] hierarchical inject failed, falling back to whole-store: ${err instanceof Error ? err.message : err}`);
	}

	// No id-head cap: stable id order otherwise systematically hides the NEWEST
	// memories once the store outgrows the cap. The cheap normal path is now
	// probe → recall-by-ids; a full deep selection must at least be complete.
	const candidates = pool.rows;

	// Give the ranker visibility into what this conversation already has, so it
	// rejects candidates that merely restate injected facts (returns empty).
	let alreadyBlock: string | undefined;
	if (ledger && ledger.size > 0) {
		const memIds = [...ledger].filter((i) => i.startsWith("m:")).map((i) => Number(i.slice(2)));
		const lines = getByIds(db, memIds).map((m) => `[id ${m.id}] ${m.summary}`);
		for (const i of ledger) {
			if (!i.startsWith("p:")) continue;
			const p = getProfile(db, Number(i.slice(2)));
			if (p) lines.push(`[profile ${p.id}] ${p.title}`);
		}
		if (lines.length > 0) alreadyBlock = lines.join("\n");
	}

	const profileMax = config.inject.profileMax ?? 3;
	let ids: number[];
	let profileIds: number[];
	let gist: string | null = null;
	let degraded = false;
	if (hier) {
		({ ids, profileIds } = hier);
	} else try {
		({ ids, profileIds, gist, activation } = await pick(db, contextQuery, candidates, limit, owner, alreadyBlock, profileMax, opts?.auto ? "rerank" : "probe-pick"));
	} catch (err) {
		// A selector outage must not inject arbitrary id-head entries. Degrade to
		// actual keyword hits only, still bounded by the same activation policy.
		degraded = true;
		console.error(`[ruyi] pick failed, degraded to FTS: ${err instanceof Error ? err.message : err}`);
		const valid = new Set(candidates.map((m) => m.id));
		const ftsIds = ftsSearchScored(db, contextQuery, 30, owner).map((h) => h.row.id).filter((id) => valid.has(id));
		({ ids } = constrainActivation(candidates, ftsIds, [], activation, limit, 0));
		profileIds = [];
		gist = null;
	}
	// Piggybacked gist: the selector call already holds the topic context, so a
	// fresh summary costs ~80 output tokens and zero extra calls.
	if (turn && gist?.trim()) setTopicSummary(db, turn.topicId, gist.trim(), turn.replyId);

	let finalMemories = getByIds(db, ids.slice(0, limit)).filter((m) => m.owner === owner);
	// Code-level backstop against "similar, reworded repeats" from earlier turns
	// in this conversation (ledger entries already deduped by id upstream).
	let variantSuppressed = 0;
	if (ledger && ledger.size > 0 && finalMemories.length > 0) {
		const injIds = [...ledger].filter((x) => x.startsWith("m:")).map((x) => Number(x.slice(2))).slice(0, 120);
		const injSummaries = getByIds(db, injIds).map((m) => m.summary);
		const kept: MemoryRow[] = [];
		for (const m of finalMemories) {
			if (isNearVariant(m.summary, injSummaries)) variantSuppressed++;
			else kept.push(m);
		}
		finalMemories = kept;
		suppressed += variantSuppressed;
	}
	const result = {
		memories: finalMemories,
		profiles: profileIds
			.map((id) => getProfile(db, id))
			.filter((p): p is ProfileRow => !!p && p.owner === owner)
			.slice(0, profileMax),
	};

	const freshProfiles = ledger ? result.profiles.filter((p) => !ledger.has(`p:${p.id}`)) : result.profiles;
	suppressed += result.profiles.length - freshProfiles.length;
	logNew(result.memories, freshProfiles);
	const final: RecallResult = { memories: result.memories, profiles: freshProfiles, deduped: suppressed, topicId: turn?.topicId, replyId: turn?.replyId, activation };
	logRecall(db, {
		owner,
		query,
		mode: "deep",
		hits: result.memories.length,
		latencyMs: Date.now() - startedAt,
		detail: {
			candidates: candidates.length,
			ftsHits: pool.ftsHitCount,
			selector: true,
			activation,
			profiles: freshProfiles.length,
			deduped: suppressed,
			...(degraded ? { degraded: true } : {}),
		},
	});
	return final;
}
