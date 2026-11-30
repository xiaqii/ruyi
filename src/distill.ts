import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, rmSync, statSync, writeSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadConfig, STATE_ROOT } from "./config.ts";
import { inboxKeptDir } from "./inbox.ts";
import {
	activeCandidates,
	archiveMemory,
	canSupersede,
	getDb,
	getDistillState,
	getMemory,
	getSlotDemands,
	insertMemory,
	logMemoryAction,
	refineMemory,
	setMemoryVisibility,
	setContextNote,
	reinforceMemory,
	setDistillState,
	supersedeMemory,
	upsertSessionRegistry,
} from "./db.ts";
import { extractSessionUid } from "./sync.ts";
import { readFileSync, readdirSync } from "node:fs";
import { completeJson } from "./llm.ts";
import { readSessionDelta, readSessionCwd } from "./preprocess.ts";
import { loadPrompt } from "./prompts.ts";
import { runDecay } from "./decay.ts";
import { syncedSessionDirs } from "./sync.ts";
import { runReorganize, storeOwners } from "./reorganize.ts";
import type { Candidate, DreamReport, MemoryRow, MergeAction } from "./types.ts";

const LOCK_STALE_MS = 2 * 3600_000;

/**
 * Pre-dream snapshot: VACUUM INTO a single portable file under data/backups/
 * (data/ is git-ignored — snapshots contain the whole memory store and must
 * never be committable; a repo-local backups/ once leaked to GitHub.)
 * The SQLite file is the whole store — copy it anywhere and it just works —
 * but a careless moment should never cost a month of distillation.
 */
export function backupDb(dbPath: string, keep: number): string | null {
	if (!keep) return null;
	try {
		const dir = resolve(STATE_ROOT, "data", "backups");
		mkdirSync(dir, { recursive: true });
		const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
		const target = resolve(dir, `ruyi-${stamp}.db`);
		const src = getDb(dbPath);
		src.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
		const files = readdirSync(dir).filter((f) => f.endsWith(".db")).sort();
		for (const f of files.slice(0, Math.max(0, files.length - keep))) rmSync(resolve(dir, f));
		return target;
	} catch {
		return null; // backup must never block the dream
	}
}

function acquireLock(): () => void {
	const lockPath = resolve(STATE_ROOT, "data", "dream.lock");
	if (existsSync(lockPath)) {
		const age = Date.now() - statSync(lockPath).mtimeMs;
		// A lock is only real while its holder is alive. A systemd restart sends
		// SIGTERM (no finally block runs) and leaves the file behind; waiting out
		// the 2h staleness timer then silently skipped the whole night.
		const holder = readFileSync(lockPath, "utf8").trim();
		if (/^\d+$/.test(holder)) {
			// PID lock: live only while that process exists.
			let alive = false;
			try { process.kill(Number(holder), 0); alive = true; } catch { alive = false; }
			if (alive && Number(holder) !== process.pid) throw new Error(`another dream run is in progress (pid ${holder})`);
		} else if (age < LOCK_STALE_MS) {
			// Legacy empty lock from before PIDs were recorded: only staleness can tell.
			throw new Error("another dream run is in progress");
		}
		rmSync(lockPath);
	}
	const fd = openSync(lockPath, "wx");
	writeSync(fd, String(process.pid));
	closeSync(fd);
	return () => {
		try {
			rmSync(lockPath);
		} catch {
			// already gone
		}
	};
}

async function* sessionFiles(dirs: { agent: string; dir: string; owner: string }[]): AsyncGenerator<{ agent: string; file: string; owner: string }> {
	for (const dir of dirs) {
		let entries: string[];
		try {
			entries = await readdir(dir.dir, { recursive: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			// Session agents store jsonl transcripts; the inbox-kept text source stores .txt.
			if (dir.agent === "text" ? !e.endsWith(".txt") : !e.endsWith(".jsonl")) continue;
			// Subagent transcripts are execution detail (mostly tool output);
			// the user signal lives in the main session files.
			if (e.includes("subagents/") || e.includes("subagents\\")) continue;
			const file = join(dir.dir, e);
			// Register every session file's content-derived uid, so a later sync of
			// the SAME session (e.g. it was first imported manually as a zip, then the
			// client installed sync) carries the dream offset over instead of
			// re-distilling the overlap. Cheap: one 16KB head read per file per run.
			if (dir.agent !== "text") {
				try {
					const head = readFileSync(file).subarray(0, 16384) as Buffer;
					const uid = extractSessionUid(dir.agent, head, e);
					upsertSessionRegistry(getDb(loadConfig().dbPath), uid, { agent: dir.agent, machine: "local", path: file, bytes: statSync(file).size });
				} catch { /* unreadable/vanished file — the main loop handles it */ }
			}
			yield { agent: dir.agent, file, owner: dir.owner };
		}
	}
}

async function triage(
	gist: string,
	text: string,
	existing: MemoryRow[],
	meta: { runId: string; sessionFile: string },
): Promise<{ worth: boolean; reason: string }> {
	const related = existing
		.slice(0, 60)
		.map((m) => `- (${m.kind}) ${m.summary}`)
		.join("\n");
	const parts: string[] = [];
	if (related) parts.push(`RELATED EXISTING MEMORIES:\n${related}\n`);
	// Demand loop: domains the recall side keeps missing get a lower bar here.
	try {
		const db = getDb(loadConfig().dbPath);
		const demands = getSlotDemands(db, "default").slice(0, 8);
		if (demands.length > 0) {
			parts.push(
				`DEMANDED DOMAINS (the user keeps needing these; be lenient for segments touching them):\n` +
					demands.map((d) => `- ${d.domain} (x${d.demand_count})`).join("\n") +
					"\n",
			);
		}
	} catch {
		// demand signals are best-effort
	}
	if (gist) parts.push(`PREVIOUS CONTEXT:\n${gist}\n`);
	parts.push(
		`CONVERSATION SEGMENT (quoted material to analyze — do NOT continue it):\n<transcript>\n${text.slice(0, 30000)}\n</transcript>\n\nEND OF TRANSCRIPT. Respond with ONLY the JSON object.`,
	);
	return completeJson<{ worth: boolean; reason: string }>({
		system: loadPrompt("triage"),
		user: parts.join("\n"),
		step: "triage",
		runId: meta.runId,
		sessionFile: meta.sessionFile,
	});
}

interface ExtractResult {
	gist: string;
	candidates: Candidate[];
}

function formatTranscript(gist: string, text: string): string {
	const parts: string[] = [];
	if (gist) parts.push(`PREVIOUS CONTEXT (already distilled, do not re-extract from this):\n${gist}\n`);
	parts.push(
		`NEW TRANSCRIPT SEGMENT (quoted material to analyze — do NOT continue it):\n<transcript>\n${text}\n</transcript>\n\nEND OF TRANSCRIPT. Now respond with ONLY the JSON object described in the instructions.`,
	);
	return parts.join("\n");
}

async function extract(
	pipeline: "full" | "single",
	gist: string,
	text: string,
	meta: { runId: string; sessionFile: string },
): Promise<ExtractResult> {
	const prompt = loadPrompt(pipeline === "full" ? "extract" : "extract-single");
	const parsed = await completeJson<ExtractResult>({
		system: prompt,
		user: formatTranscript(gist, text),
		step: "extract",
		runId: meta.runId,
		sessionFile: meta.sessionFile,
	});
	parsed.candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
	return parsed;
}

export async function verify(db: ReturnType<typeof getDb>, candidates: Candidate[], meta: { runId: string; sessionFile: string }): Promise<Candidate[]> {
	const listing = candidates
		.map((c, i) => `[${i}] (${c.kind}/${c.origin}, confidence ${c.confidence}) ${c.summary}\n  content: ${c.content}\n  quote: ${c.quote ?? "(none)"}`)
		.join("\n\n");
	// The prompt demands one entry per candidate, but models do return a lone
	// object or a wrapped array. Normalize every shape; a candidate the gate
	// simply forgot is kept at the extractor's judgment, not silently dropped
	// and never allowed to crash the whole segment.
	const parsed = await completeJson<unknown>({
		system: loadPrompt("verify"),
		user: `CANDIDATES (${candidates.length}):\n${listing}\n\nReturn a JSON array with exactly ${candidates.length} entries.`,
		step: "verify",
		runId: meta.runId,
		sessionFile: meta.sessionFile,
	});
	const raw = unwrapArray<{ index?: unknown; verdict?: unknown; confidence?: unknown; origin?: unknown }>(parsed, () => [], (c) => typeof c.index === "number" ? [c as never] : []);
	const byIndex = new Map<number, { verdict: string; confidence?: number; origin?: Candidate["origin"] }>();
	for (const v of raw) {
		if (!v || typeof v !== "object") continue;
		const idx = Number(v.index);
		if (!Number.isInteger(idx)) continue;
		byIndex.set(idx, { verdict: String(v.verdict ?? ""), ...(typeof v.confidence === "number" ? { confidence: v.confidence } : {}), ...(v.origin ? { origin: v.origin as Candidate["origin"] } : {}) });
	}
	const kept: Candidate[] = [];
	candidates.forEach((c, i) => {
		const v = byIndex.get(i);
		if (v && v.verdict && v.verdict !== "keep") return; // explicit drop
		if (v?.confidence !== undefined) c.confidence = v.confidence;
		if (v?.origin) c.origin = v.origin;
		kept.push(c);
	});
	if (byIndex.size < candidates.length) logMemoryAction(db, meta.runId, "VERIFY_INCOMPLETE", { sessionFile: meta.sessionFile, candidates: candidates.length, answered: byIndex.size });
	return kept;
}

interface RawMergeAction {
	index: number;
	action: "NEW" | "REINFORCE" | "REFINE" | "SUPERSEDE";
	id?: number;
	summary?: string;
	content?: string;
	keywords?: string[];
	kind?: Candidate["kind"];
	domain?: string;
}

/**
 * Models asked for a JSON array sometimes return it wrapped in an invented
 * key, or as a lone element. Normalize: bare array → as is; object with an
 * array-valued member (known keys first, then any) → that member; otherwise
 * `lone` may promote a single element; finally `onMiss` decides (throw or []).
 */
export function unwrapArray<T>(parsed: unknown, onMiss: () => T[], lone?: (c: Record<string, unknown>) => T[]): T[] {
	if (Array.isArray(parsed)) return parsed as T[];
	const c = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
	if (!c) return onMiss();
	for (const k of ["actions", "verdicts", "candidates", "results", "judgements", "entries", "items"]) {
		if (Array.isArray(c[k])) return c[k] as T[];
	}
	const any = Object.values(c).find((v) => Array.isArray(v));
	if (any) return any as T[];
	return lone ? lone(c) : onMiss();
}

export async function merge(
	candidates: Candidate[],
	existing: MemoryRow[],
	meta: { runId: string; sessionFile: string },
): Promise<MergeAction[]> {
	if (candidates.length === 0) return [];
	const newList = candidates
		.map((c, i) => `[${i}] (${c.kind}) ${c.summary}\n  ${c.content}`)
		.join("\n\n");
	const existingList =
		existing.length > 0
			? existing.map((m) => `[id ${m.id}] (${m.kind}, updated ${m.updated_at.slice(0, 10)}, ${m.origin}, evidence×${m.evidence}) ${m.summary}\n  existing content: ${m.content.replace(/\s+/g, " ").slice(0, 180)}`).join("\n")
			: "(store is empty)";
	const parsed = await completeJson<unknown>({
		system: loadPrompt("merge"),
		user: `NEW CANDIDATES:\n${newList}\n\nEXISTING MEMORIES:\n${existingList}`,
		step: "merge",
		runId: meta.runId,
		sessionFile: meta.sessionFile,
	});
	// Models occasionally unwrap a one-candidate array or wrap it in an actions
	// key. That is valid JSON but not yet a merge list; normalize explicitly
	// instead of crashing the whole explicit write with "raw is not iterable".
	// The thinking-on mid-tier model wraps its array in an unpredictable key
	// ("candidates", "actions", "results", …) — the same bleed-over seen in
	// verify. Accept any array-valued member; a wrapper we have not seen must
	// not turn a third of explicit writes into 500s.
	const raw: RawMergeAction[] = unwrapArray<RawMergeAction>(parsed, () => {
		throw new Error(`merge response is not an action array: ${JSON.stringify(parsed)?.slice(0, 500)}`);
	});
	const actions: MergeAction[] = [];
	for (const a of raw) {
		if (!a || typeof a !== "object") continue;
		const candidate = candidates[a.index];
		if (!candidate) continue;
		if (Array.isArray(a.keywords) && a.keywords.length > 0 && (!candidate.keywords || candidate.keywords.length === 0)) {
			candidate.keywords = a.keywords.map((k) => String(k)).slice(0, 8);
		}
		switch (a.action) {
			case "NEW":
				actions.push({ action: "NEW", candidate });
				break;
			case "REINFORCE":
				if (a.id != null) actions.push({ action: "REINFORCE", id: a.id, candidate });
				break;
			case "REFINE":
				if (a.id != null && a.content)
					actions.push({ action: "REFINE", id: a.id, summary: a.summary, content: a.content, keywords: a.keywords, candidate });
				break;
			case "SUPERSEDE":
				if (a.id != null && a.content && a.summary)
					actions.push({ action: "SUPERSEDE", id: a.id, summary: a.summary, content: a.content, keywords: a.keywords, kind: a.kind, domain: a.domain, candidate });
				break;
		}
	}
	return actions;
}

/**
 * Explicit write path (ruyi_remember / POST /memories): run one candidate
 * through the same LLM merge adjudication as dream distillations — duplicates
 * become reinforcement, not new entries. Shared by the HTTP API and the MCP
 * server so both surfaces behave identically.
 */
export async function explicitRemember(
	candidate: Candidate,
	scope: { owner: string; cwd: string | null },
): Promise<{ id: number; action: "new" | "reinforced" | "refined" | "superseded" | "blocked" }> {
	const config = loadConfig();
	const db = getDb(config.dbPath);
	const existing = activeCandidates(db, 3650, scope.owner).slice(0, config.dream.mergeSummaryLimit);
	const actions = await merge([candidate], existing, { runId: "manual", sessionFile: "(explicit write)" });
	const action = actions[0] ?? { action: "NEW" as const, candidate };
	if ((action.action === "REINFORCE" || action.action === "REFINE") && candidate.visibility) {
		setMemoryVisibility(db, action.id, candidate.visibility);
	}

	switch (action.action) {
		case "REINFORCE":
			reinforceMemory(db, action.id);
			logMemoryAction(db, null, "MANUAL_REINFORCE", { id: action.id, summary: candidate.summary });
			return { id: action.id, action: "reinforced" };
		case "REFINE":
			refineMemory(db, action.id, action.summary, action.content, action.keywords);
			logMemoryAction(db, null, "MANUAL_REFINE", { id: action.id, summary: action.summary ?? candidate.summary });
			return { id: action.id, action: "refined" };
		case "SUPERSEDE": {
			const old = getMemory(db, action.id);
			if (old && !canSupersede(old, candidate)) {
				// Gate refused: an inference cannot retire the user's own words.
				// Reinforce instead — the old entry stands, and the log explains why.
				reinforceMemory(db, action.id);
				logMemoryAction(db, null, "BLOCKED_SUPERSEDE", {
					id: action.id,
					old: { origin: old.origin, confidence: old.confidence },
					candidate: { origin: candidate.origin, confidence: candidate.confidence, summary: candidate.summary },
				});
				return { id: action.id, action: "reinforced" };
			}
			const newId = supersedeMemory(
				db,
				action.id,
				{ ...candidate, summary: action.summary, content: action.content, keywords: action.keywords ?? candidate.keywords },
				scope,
			);
			if (newId === -1) {
				logMemoryAction(db, null, "BLOCKED_TOMBSTONE", { summary: candidate.summary, via: "explicit-supersede" });
				return { id: -1, action: "blocked" };
			}
			logMemoryAction(db, null, "MANUAL_SUPERSEDE", { oldId: action.id, newId, summary: action.summary });
			return { id: newId, action: "superseded" };
		}
		default: {
			const id = insertMemory(db, candidate, scope);
			if (id === -1) return { id: -1, action: "blocked" };
			logMemoryAction(db, null, "MANUAL_ADD", { id, summary: candidate.summary });
			return { id, action: "new" };
		}
	}
}

/** Cold-generate the 情境附言 for a preference/lesson memory (its narrative
 *  form). Runs on the dream tier; GLM-5.3 needs thinking disabled for this
 *  short-JSON task or its reasoning burns the whole output budget (measured).
 *  Never breaks the pipeline: failures leave context_note empty and the
 *  memory falls back to summary+content injection. */
export async function generateContextNote(db: ReturnType<typeof getDb>, id: number, kind: string, summary: string, content: string, runId: string): Promise<void> {
	try {
		const { completeJson } = await import("./llm.ts");
		const { loadPrompt } = await import("./prompts.ts");
		const r = await completeJson<{ note?: string }>({
			system: loadPrompt("context-note"),
			user: `#${id} [${kind}] ${summary}\n${content}`,
			step: "context-note",
			runId,
		});
		const note = String(r?.note ?? "").trim();
		if (note.length >= 30) setContextNote(db, id, note);
	} catch {
		// note generation is optional; a failed call just leaves the raw form in place
	}
}

/** Queue of preference/lesson memories written this run, awaiting their note. */
export type NoteQueueItem = { id: number; kind: string; summary: string; content: string };

function applyActions(
	db: ReturnType<typeof getDb>,
	actions: MergeAction[],
	noteQueue: NoteQueueItem[],
	source: string,
	runId: string,
	report: DreamReport,
	scope: { owner: string; cwd: string | null },
): void {
	for (const a of actions) {
		switch (a.action) {
			case "NEW": {
				const id = insertMemory(db, { ...a.candidate, source }, scope);
				if (id === -1) {
					report.blocked++;
					break; // BLOCKED_TOMBSTONE already logged by insertMemory
				}
				report.new++;
				logMemoryAction(db, runId, "NEW", { id, summary: a.candidate.summary });
				const ck = a.candidate.kind;
				if (ck === "preference" || ck === "lesson")
					noteQueue.push({ id, kind: ck, summary: a.candidate.summary, content: a.candidate.content });
				break;
			}
			case "REINFORCE":
				if (a.candidate.visibility) setMemoryVisibility(db, a.id, a.candidate.visibility);
				reinforceMemory(db, a.id);
				report.reinforced++;
				logMemoryAction(db, runId, "REINFORCE", { id: a.id, summary: a.candidate.summary });
				break;
			case "REFINE":
				if (a.candidate.visibility) setMemoryVisibility(db, a.id, a.candidate.visibility);
				refineMemory(db, a.id, a.summary, a.content, a.keywords);
				report.refined++;
				logMemoryAction(db, runId, "REFINE", { id: a.id, summary: a.summary ?? a.candidate.summary });
				{
					const row = getMemory(db, a.id);
					if (row && (row.kind === "preference" || row.kind === "lesson"))
						noteQueue.push({ id: a.id, kind: row.kind, summary: row.summary, content: row.content });
				}
				break;
			case "SUPERSEDE": {
				const old = getMemory(db, a.id);
				if (old && !canSupersede(old, a.candidate)) {
					reinforceMemory(db, a.id);
					report.blocked++;
					logMemoryAction(db, runId, "BLOCKED_SUPERSEDE", {
						id: a.id,
						old: { origin: old.origin, confidence: old.confidence },
						candidate: { origin: a.candidate.origin, confidence: a.candidate.confidence, summary: a.candidate.summary },
					});
					break;
				}
				const newId = supersedeMemory(
					db,
					a.id,
					{
						kind: a.kind ?? a.candidate.kind,
						domain: a.domain ?? a.candidate.domain,
						summary: a.summary,
						content: a.content,
						keywords: a.keywords ?? a.candidate.keywords,
						origin: a.candidate.origin,
						confidence: a.candidate.confidence,
						source,
					},
					scope,
				);
				if (newId === -1) {
					report.blocked++;
					break; // tombstoned successor; old entry untouched
				}
				report.superseded++;
				logMemoryAction(db, runId, "SUPERSEDE", { oldId: a.id, newId, summary: a.summary });
				break;
			}
		}
	}
}

export interface DreamOptions {
	dryRun?: boolean;
	pipeline?: "full" | "single";
	/** Restrict to one session file (used by the A/B compare script). */
	onlySession?: string;
	/** Agent of onlySession (default "pi"). */
	onlyAgent?: string;
	/** Skip the end-of-run decay pass (batch import: run it once at the end). */
	skipDecay?: boolean;
	/** Skip the end-of-run reorganize pass (batch import: run it once at the end). */
	skipReorganize?: boolean;
	/** Ignore incremental state, distill the whole session. */
	fullReprocess?: boolean;
	/** Collect actions instead of applying them (used by the A/B compare script). */
	onActions?: (sessionFile: string, pipeline: string, actions: MergeAction[]) => void;
}

export async function runDream(opts: DreamOptions = {}): Promise<DreamReport> {
	// Raw-material inbox first: slim (deterministic) → filter (flash keep/drop).
	// Kept text lands in inbox-kept/ and flows through the normal session machinery below.
	try {
		const { runInbox } = await import("./inbox.ts");
		const ir = await runInbox();
		if (ir.scanned > 0)
			console.log(`[inbox] scanned=${ir.scanned} slimmed=${ir.slimmed} filtered=${ir.windowsFiltered} kept=${ir.windowsKept}${ir.budgetStopped ? " (daily budget reached)" : ""}${ir.errors.length ? " errors=" + ir.errors.length : ""}`);
	} catch (e) {
		console.warn(`[inbox] failed, continuing dream without it: ${String(e).slice(0, 150)}`);
	}

	const config = loadConfig();
	const db = getDb(config.dbPath);
	const backup = backupDb(config.dbPath, config.dream.keepBackups ?? 7);
	if (backup) console.log(`[ruyi] pre-dream backup: ${backup}`);
	const pipeline = opts.pipeline ?? config.dream.pipeline;
	const runId = crypto.randomUUID().slice(0, 8);
	const report: DreamReport = {
		runId,
		startedAt: new Date().toISOString(),
		finishedAt: "",
		sessionsScanned: 0,
		sessionsDistilled: 0,
		triaged: 0,
		new: 0,
		reinforced: 0,
		refined: 0,
		superseded: 0,
		archived: 0,
		blocked: 0,
		reorganize: [],
		synthesize: [],
		gistsRegened: 0,
		inputTokens: 0,
		outputTokens: 0,
		errors: [],
	};
	const noteQueue: NoteQueueItem[] = [];

	const release = opts.dryRun ? () => {} : acquireLock();
	try {
		const sources = opts.onlySession
			? [{ agent: opts.onlyAgent ?? "pi", file: opts.onlySession, owner: "default" }]
			: null;
		const stream = sources
			? (async function* () {
					for (const s of sources) yield s;
				})()
			: sessionFiles([
					...config.sessions.map((s) => ({ agent: s.agent, dir: s.dir, owner: s.owner ?? "default" })),
					...syncedSessionDirs(config), // remote machines' synced session logs
					{ agent: "text", dir: inboxKeptDir(), owner: "default" }, // inbox: filtered raw-material drops
				]);

		for await (const { agent, file, owner } of stream) {
			report.sessionsScanned++;
			let size: number;
			try {
				size = statSync(file).size;
			} catch {
				continue; // session files are volatile — pi can delete/rotate between listing and stat
			}
			const state = getDistillState(db, file);
			if (!opts.fullReprocess && state && size === state.processed_bytes) continue;
			let offset = opts.fullReprocess || !state || size < state.processed_bytes ? 0 : state.processed_bytes;
			let gist = state?.gist ?? "";
			// First-dream cost control: for never-processed files, skip deep history
			// beyond initialMaxBytes (the distant past is usually low-value episodes).
			if (!state && !opts.fullReprocess && config.dream.initialMaxBytes > 0 && size > config.dream.initialMaxBytes) {
				offset = size - config.dream.initialMaxBytes;
				gist = "";
			}

			// Process segment after segment until EOF; each iteration resumes
			// from the previous segment's line-boundary offset. A failing segment
			// (e.g. LLM timeout) is retried once, then skipped — never aborts the file.
			for (let seg = 0; seg < (config.dream.maxSegmentsPerNight ?? 350); seg++) {
				try {
					const delta = readSessionDelta(agent, file, offset, config.dream.maxSessionChars);
					if (delta.newOffset <= offset) break;
					if (delta.text.length < config.dream.minDeltaChars) {
						if (!opts.dryRun) setDistillState(db, file, delta.newOffset, gist);
						if (delta.newOffset >= size) break;
						offset = delta.newOffset;
						continue;
					}

					const meta = { runId, sessionFile: file };
					const existing = activeCandidates(db, 3650, owner).slice(0, config.dream.mergeSummaryLimit);

					// Pre-distillation triage: skip segments with nothing new & durable.
					const verdict = await triage(gist, delta.text, existing, meta);
					if (!verdict.worth) {
						report.triaged++;
						logMemoryAction(db, runId, "TRIAGE_SKIP", { file, reason: verdict.reason });
						if (!opts.dryRun) setDistillState(db, file, delta.newOffset, gist);
						offset = delta.newOffset;
						continue;
					}

					const extracted = await extract(pipeline, gist, delta.text, meta);
					if (extracted.candidates.length === 0) {
						if (!opts.dryRun) setDistillState(db, file, delta.newOffset, extracted.gist);
						gist = extracted.gist;
						offset = delta.newOffset;
						continue;
					}

					const survivors =
						pipeline === "full" && extracted.candidates.length > 0
							? await verify(db, extracted.candidates, meta)
							: extracted.candidates;

					const actions = await merge(survivors, existing, meta);

					if (opts.dryRun) {
						opts.onActions?.(file, pipeline, actions);
					} else {
						const scope = { owner, cwd: readSessionCwd(file) };
						applyActions(db, actions, noteQueue, file, runId, report, scope);
						setDistillState(db, file, delta.newOffset, extracted.gist);
					}
					gist = extracted.gist;
					offset = delta.newOffset;
					report.sessionsDistilled++;
					if (delta.newOffset >= size) break;
				} catch (err) {
					report.errors.push(`${file}@seg${seg}: ${err instanceof Error ? err.message : String(err)}`);
					// Skip ahead one segment so a persistent failure cannot loop forever.
					if (!existsSync(file)) break; // vanished mid-run — leave state as-is, next run re-stats
					const delta = readSessionDelta(agent, file, offset, config.dream.maxSessionChars);
					if (delta.newOffset <= offset) break;
					if (!opts.dryRun) setDistillState(db, file, delta.newOffset, gist);
					offset = delta.newOffset;
				}
			}
		}

		if (!opts.dryRun) {
			report.archived = opts.skipDecay ? 0 : runDecay(db, config);
			if (!opts.skipReorganize) for (const owner of storeOwners(db)) {
				try {
					const r = await runReorganize(runId, owner);
					report.reorganize.push({ owner, ...r });
				} catch (err) {
					report.errors.push(`reorganize(${owner}): ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			// Weekly profile re-synthesis (自动重炼): if the newest profile chapter is
			// older than 7 days, rebuild the tree (abstraction mandate + retirement
			// included). This is also the upgrade path: after updating ruyi, the next
			// dream run migrates old flat chapters into the two-level tree by itself.
			if (!opts.skipReorganize) for (const owner of storeOwners(db)) {
				try {
					const latest = db.prepare(`SELECT MAX(updated_at) AS m FROM profiles WHERE owner = ? AND status = 'active'`).get(owner) as { m: string | null };
					const ageMs = latest.m ? Date.now() - new Date(latest.m).getTime() : Number.POSITIVE_INFINITY;
					if (ageMs > 7 * 86_400_000) {
						const { runSynthesize } = await import("./synthesize.ts");
						const s = await runSynthesize(owner);
						report.synthesize.push({ owner, domains: s.domains, chapters: s.updated.length, retired: s.retired.length });
					}
				} catch (err) {
					report.errors.push(`synthesize(${owner}): ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			// Weekly gist regeneration rides the synthesize gate: when profiles are
			// due for a rebuild, recently-active topics get their gists rewritten by
			// the dream tier from raw turns (drift repair for daytime flash gists).
			if (!opts.skipReorganize && report.synthesize.length > 0) {
				try {
					const { regenRecentGists } = await import("./recall.ts");
					report.gistsRegened = await regenRecentGists(db);
				} catch (err) {
					report.errors.push(`gist-regen: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
		}
	} finally {
		release();
	}

	report.finishedAt = new Date().toISOString();
	const usage = db
		.prepare(`SELECT SUM(input_tokens) AS i, SUM(output_tokens) AS o FROM token_log WHERE run_id = ?`)
		.get(runId) as { i: number | null; o: number | null };
	report.inputTokens = usage.i ?? 0;
	report.outputTokens = usage.o ?? 0;
	if (!opts.dryRun) writeDreamReport(db, report);

	// Store card last: the store map reflects the post-dream state. Non-fatal —
	// a card failure must never fail the dream.
	if (!opts.dryRun) {
		try {
			const { refreshStoreCard } = await import("./storecard.ts");
			if (await refreshStoreCard("default", { verbose: true })) console.log("[dream] store card refreshed");
		} catch (err) {
			console.error(`[dream] store card refresh failed (non-fatal): ${err instanceof Error ? err.message : err}`);
		}
	}
	return report;
}

export interface IngestResult {
	triaged: boolean;
	reason?: string;
	actions: number;
	new: number;
	reinforced: number;
	refined: number;
	superseded: number;
}

/**
 * Distill one raw text segment submitted over the API (agent-agnostic ingestion).
 * Runs the full pipeline: triage -> extract -> verify -> merge -> apply.
 */
export async function distillText(
	text: string,
	scope: { owner: string; cwd: string | null },
	source: string,
): Promise<IngestResult> {
	const config = loadConfig();
	const db = getDb(config.dbPath);
	const runId = `ingest-${crypto.randomUUID().slice(0, 8)}`;
	const meta = { runId, sessionFile: source };
	const report: DreamReport = {
		runId, startedAt: new Date().toISOString(), finishedAt: "",
		sessionsScanned: 0, sessionsDistilled: 0, triaged: 0,
		new: 0, reinforced: 0, refined: 0, superseded: 0, archived: 0, blocked: 0,
		reorganize: [], synthesize: [], inputTokens: 0, outputTokens: 0, errors: [],
	};

	const existing = activeCandidates(db, 3650, scope.owner).slice(0, config.dream.mergeSummaryLimit);
	const verdict = await triage("", text, existing, meta);
	if (!verdict.worth) {
		logMemoryAction(db, runId, "TRIAGE_SKIP", { file: source, reason: verdict.reason });
		return { triaged: true, reason: verdict.reason, actions: 0, new: 0, reinforced: 0, refined: 0, superseded: 0 };
	}

	const extracted = await extract(config.dream.pipeline, "", text, meta);
	if (extracted.candidates.length === 0) {
		return { triaged: false, actions: 0, new: 0, reinforced: 0, refined: 0, superseded: 0 };
	}
	const survivors =
		config.dream.pipeline === "full" ? await verify(db, extracted.candidates, meta) : extracted.candidates;
	const actions = await merge(survivors, existing, meta);
	const noteQueue: NoteQueueItem[] = [];
	applyActions(db, actions, noteQueue, source, runId, report, scope);
	for (const nq of noteQueue) await generateContextNote(db, nq.id, nq.kind, nq.summary, nq.content, runId);
	return {
		triaged: false,
		actions: actions.length,
		new: report.new,
		reinforced: report.reinforced,
		refined: report.refined,
		superseded: report.superseded,
	};
}

/** Human-readable nightly dream report appended to logs/dream-YYYY-MM-DD.md */
function writeDreamReport(db: ReturnType<typeof getDb>, report: DreamReport): void {
	try {
		const logsDir = resolve(STATE_ROOT, "logs");
		mkdirSync(logsDir, { recursive: true });
		const day = report.startedAt.slice(0, 10);
		const actions = db
			.prepare(`SELECT at, action, detail FROM memory_log WHERE run_id = ? ORDER BY id`)
			.all(report.runId) as unknown as { at: string; action: string; detail: string }[];

		const lines: string[] = [
			`# Dream report ${report.startedAt} (run ${report.runId})`,
			"",
			`- sessions scanned: ${report.sessionsScanned}, distilled: ${report.sessionsDistilled}, triaged-out: ${report.triaged}`,
			`- new: ${report.new}, reinforced: ${report.reinforced}, refined: ${report.refined}, superseded: ${report.superseded}, decayed: ${report.archived}, blocked: ${report.blocked}`,
			`- synthesize: ${report.synthesize.map((s) => `${s.owner}: ${s.domains} domains, ${s.chapters} chapters, ${s.retired} retired`).join("; ") || "not due"}`,
			`- reorganize: ${
				report.reorganize
					.map((r) => `${r.owner}(merge ${r.merged}, conflict ${r.conflictsResolved}, archive ${r.archived}, retag ${r.retagged})`)
					.join(", ") || "none"
			}`,
			`- tokens: in ${report.inputTokens} / out ${report.outputTokens}`,
		];
		if (report.errors.length) lines.push(`- errors: ${report.errors.join("; ")}`);
		lines.push("", "## Actions", "");
		for (const a of actions) {
			const detail = a.detail.length > 400 ? a.detail.slice(0, 400) + "…" : a.detail;
			lines.push(`- \`${a.action}\` ${detail}`);
		}
		appendFileSync(resolve(logsDir, `dream-${day}.md`), lines.join("\n") + "\n\n");
	} catch {
		// Reporting must never break a run.
	}
}
