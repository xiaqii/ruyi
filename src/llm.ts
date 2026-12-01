import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, STATE_ROOT } from "./config.ts";
import { getDb, logTokens } from "./db.ts";
import type { LlmTierConfig } from "./types.ts";

export interface LlmResult {
	text: string;
	inputTokens: number;
	outputTokens: number;
}

export interface CompleteOptions {
	system: string;
	user: string;
	step: string;
	runId?: string;
	sessionFile?: string;
	maxTokens?: number;
	timeoutMs?: number;
	/** openai protocol: send response_format json_object (default true). Pass
	 *  false for plain-text tasks — forced JSON makes some models wrap prose in
	 *  tool-call-shaped envelopes. */
	json?: boolean;
	/** Sampling temperature. Default: 0.2 for recall-tier steps (selection must
	 *  be near-deterministic — at default sampling the same query can flip
	 *  between hit and empty), provider default for the dream tier. */
	temperature?: number;
}

/** Extract the first JSON value (object or array) from LLM output, tolerating code fences and prose. */
export function extractJson<T>(text: string): T {
	const cleaned = text.replace(/```(?:json)?/gi, "");
	const start = cleaned.search(/[[{]/);
	if (start === -1) throw new Error(`no JSON found in LLM output: ${cleaned.slice(0, 200)}`);
	const open = cleaned[start]!;
	const close = open === "{" ? "}" : "]";
	// Find matching bracket respecting strings.
	let depth = 0;
	let inString = false;
	let escape = false;
	for (let i = start; i < cleaned.length; i++) {
		const ch = cleaned[i]!;
		if (escape) {
			escape = false;
			continue;
		}
		if (ch === "\\" && inString) {
			escape = true;
			continue;
		}
		if (ch === '"') inString = !inString;
		if (inString) continue;
		if (ch === open) depth++;
		if (ch === close) {
			depth--;
			if (depth === 0) return JSON.parse(cleaned.slice(start, i + 1)) as T;
		}
	}
	throw new Error(`unbalanced JSON in LLM output: ${cleaned.slice(0, 200)}`);
}

/**
 * complete() + extractJson(), with one self-correction retry. LLMs occasionally
 * continue the transcript instead of answering; a nudge reliably fixes it.
 */
export async function completeJson<T>(opts: CompleteOptions): Promise<T> {
	const first = await complete(opts);
	try {
		return extractJson<T>(first.text);
	} catch {
		const retry = await complete({
			...opts,
			user:
				opts.user +
				"\n\nREMINDER: Your previous reply was not valid JSON. Respond with ONLY the JSON object/array described above. No transcript continuation, no prose, no code fences.",
		});
		return extractJson<T>(retry.text);
	}
}

function appendUsageLog(entry: Record<string, unknown>): void {
	try {
		const logsDir = resolve(STATE_ROOT, "logs");
		mkdirSync(logsDir, { recursive: true });
		const day = new Date().toISOString().slice(0, 10);
		appendFileSync(resolve(logsDir, `usage-${day}.jsonl`), JSON.stringify(entry) + "\n");
	} catch {
		// Logging must never break a run.
	}
}

/** Steps served by the (cheap, fast, thinking-off) "recall" tier; everything else is "dream". */
export const RECALL_STEPS = new Set(["pick", "rerank", "topic-summary", "reply-gist", "inbox-filter", "triage"]);
// Probe tier (steps.probe): agent-initiated probe / deep-recall selection. Recall matters
// more than precision here — the output is one-line hints the agent filters itself, so an
// over-eager strong-but-cheap model (e.g. qwen3.8-max thinking-off) beats a timid one.
export const PROBE_STEPS = new Set(["probe-pick"]);
// Whole-store rewrite steps (profile synthesis, reorganize, audits): very long
// outputs over the entire store. They keep the strong "strong" tier even when
// the extraction chain runs on a cheaper dream model — a mid-tier model is a
// credible distiller (A/B 2026-11-24) but has not been validated for 13K-token
// portrait rewrites.
export const STRONG_STEPS = new Set(["synthesize-cluster", "reorganize", "audit-triage", "audit-rewrite", "store-card"]);
const strongStep = (step: string): boolean => STRONG_STEPS.has(step) || step.startsWith("synthesize-theme:");

interface ResolvedLlm {
	protocol: "anthropic" | "openai";
	baseUrl: string;
	apiKey: string;
	/** Ordered fallback pool (first = primary); apiKey is apiKeys[0]. */
	apiKeys: string[];
	model: string;
	maxTokens: number;
	requestTimeoutMs: number;
	thinking: "off" | "default" | number;
	/** OpenAI-style reasoning effort; only sent while thinking runs. */
	reasoningEffort?: "low" | "medium" | "high";
	stream?: boolean;
	temperature?: number;
}

/** Merge base llm config with the per-tier override for this step. */
export function resolveLlm(step: string): ResolvedLlm {
	const config = loadConfig();
	const base = config.llm;
	const tier = RECALL_STEPS.has(step) ? "recall" : PROBE_STEPS.has(step) ? "probe" : strongStep(step) ? "strong" : "dream";
	// "strong" falls back to the base llm config, then to dream — so a config
	// without an explicit strong tier behaves exactly as before.
	const override: LlmTierConfig | undefined =
		base.steps?.[tier] ?? (tier === "strong" ? undefined : tier === "probe" ? base.steps?.recall : undefined);
	const keys = (override?.apiKeys ?? base.apiKeys ?? [override?.apiKey ?? base.apiKey]).filter((k) => !!k);
	if (keys.length === 0) keys.push(base.apiKey);
	return {
		protocol: override?.protocol ?? base.protocol ?? "anthropic",
		baseUrl: (override?.baseUrl ?? base.baseUrl).replace(/\/+$/, ""),
		apiKey: keys[0] ?? base.apiKey,
		apiKeys: keys,
		model: override?.model ?? base.model,
		stream: override?.stream ?? base.stream,
		temperature: override?.temperature ?? base.temperature,
		maxTokens: override?.maxTokens ?? base.maxTokens,
		requestTimeoutMs: override?.requestTimeoutMs ?? base.requestTimeoutMs,
		// Selection work (recall tier) never needs a thinking model — default it
		// off even without a tier override (A/B-verified: no quality loss on
		// understand/rerank/topic-summary). Providers that reject the parameter
		// trigger the 400 downgrade path. Dream tier keeps the base setting:
		// thinking is where distillation quality comes from.
		thinking: override?.thinking ?? (tier === "recall" ? "off" : (base.thinking ?? "default")),
		reasoningEffort: override?.reasoningEffort ?? base.reasoningEffort,
	};
}

interface Attempt {
	body: Record<string, unknown>;
	fixes: string[];
}

/** Build provider request body; `fixes` records downgrades already applied (for 400-driven retry). */
export function buildBody(llm: ResolvedLlm, opts: CompleteOptions, fixes: Set<string>): Record<string, unknown> {
	const maxTok = opts.maxTokens ?? llm.maxTokens;
	if (llm.protocol === "openai") {
		const body: Record<string, unknown> = {
			model: llm.model,
			messages: [
				{ role: "system", content: opts.system },
				{ role: "user", content: opts.user },
			],
		};
		if (fixes.has("max_completion_tokens")) body.max_completion_tokens = maxTok;
		else body.max_tokens = maxTok;
		if (!fixes.has("response_format") && opts.json !== false) body.response_format = { type: "json_object" };
		// Recall tier defaults to near-deterministic sampling: selection is a
		// judgement that should not flip between identical calls.
		const temp = opts.temperature ?? llm.temperature ?? (PROBE_STEPS.has(opts.step) ? 0 : RECALL_STEPS.has(opts.step) ? 0.2 : undefined);
		if (!fixes.has("temperature") && temp !== undefined) body.temperature = temp;
		// Thinking-off is provider-specific. DashScope/qwen uses
		// enable_thinking:false; Kimi's coding endpoint accepts that parameter but
		// silently IGNORES it (verified: reasoning_tokens still returned). Its real
		// switch is the Anthropic-shaped thinking object even on /v1/chat/completions;
		// with thinking disabled it also requires temperature=0.6 (tier config).
		// Zhipu's coding endpoint (open.bigmodel.cn) behaves the same way (measured
		// 2026-11-30: thinking object works, 2.9s vs a 41s reasoning loop).
		if (llm.thinking === "off" && !fixes.has("thinking")) {
			if (llm.baseUrl.includes("api.kimi.com/coding") || llm.baseUrl.includes("open.bigmodel.cn")) body.thinking = { type: "disabled" };
			else body.enable_thinking = false;
		} else if (!fixes.has("thinking") && typeof llm.thinking === "number") {
			body.thinking = { type: "enabled", budget_tokens: llm.thinking };
		}
		// Reasoning effort only matters while thinking runs; providers that reject
		// the parameter take the usual 400 downgrade path.
		if (llm.thinking !== "off" && llm.reasoningEffort && !fixes.has("reasoning_effort")) body.reasoning_effort = llm.reasoningEffort;
		// SSE streaming keeps long calls alive on gateways that silently drop
		// long-running non-streaming requests (token-plan: >~2min = fetch failed).
		if (llm.stream) {
			body.stream = true;
			body.stream_options = { include_usage: true };
		}
		return body;
	}
	// anthropic protocol
	const body: Record<string, unknown> = {
		model: llm.model,
		max_tokens: maxTok,
		system: opts.system,
		messages: [{ role: "user", content: opts.user }],
	};
	if (!fixes.has("thinking")) {
		if (llm.thinking === "off") body.thinking = { type: "disabled" };
		else if (typeof llm.thinking === "number") body.thinking = { type: "enabled", budget_tokens: llm.thinking };
		// Reasoning effort is only meaningful while thinking runs; providers that
		// reject the parameter go through the usual 400 downgrade path.
		if (llm.thinking !== "off" && llm.reasoningEffort) body.reasoning_effort = llm.reasoningEffort;
	}
	const temp = opts.temperature ?? llm.temperature ?? (PROBE_STEPS.has(opts.step) ? 0 : RECALL_STEPS.has(opts.step) ? 0.2 : undefined);
	if (!fixes.has("temperature") && temp !== undefined) body.temperature = temp;
	return body;
}

function endpointOf(llm: ResolvedLlm, key: string): { url: string; headers: Record<string, string> } {
	if (llm.protocol === "openai") {
		const base = /\/v\d+$/.test(llm.baseUrl) ? llm.baseUrl : `${llm.baseUrl}/v1`;
		return {
			url: `${base}/chat/completions`,
			headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
		};
	}
	return {
		url: `${llm.baseUrl}/v1/messages`,
		headers: {
			"content-type": "application/json",
			"x-api-key": key,
			"anthropic-version": "2023-06-01",
		},
	};
}

/** Consume an OpenAI-style SSE stream into the same shape parseResponse expects.
 *  Accumulates delta.content (reasoning deltas ignored); usage comes from the final
 *  chunk (stream_options.include_usage). */
async function consumeStream(res: Response): Promise<Record<string, unknown>> {
	let text = "";
	let usage: Record<string, unknown> = {};
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buf += dec.decode(value, { stream: true });
		const lines = buf.split("\n");
		buf = lines.pop() ?? "";
		for (const ln of lines) {
			if (!ln.startsWith("data:") || ln.includes("[DONE]")) continue;
			try {
				const j = JSON.parse(ln.slice(5)) as Record<string, unknown>;
				const delta = ((j.choices as Record<string, unknown>[]) ?? [])[0]?.delta as Record<string, unknown> | undefined;
				if (typeof delta?.content === "string") text += delta.content;
				if (j.usage) usage = j.usage as Record<string, unknown>;
			} catch {
				// partial chunk — ignore
			}
		}
	}
	return { choices: [{ message: { content: text } }], usage };
}

function parseResponse(
	llm: ResolvedLlm,
	data: Record<string, unknown>,
): { text: string; inputTokens: number; outputTokens: number; cachedTokens: number } {
	if (llm.protocol === "openai") {
		const choices = (data.choices ?? []) as { message?: { content?: string } }[];
		const usage = (data.usage ?? {}) as {
			prompt_tokens?: number;
			completion_tokens?: number;
			prompt_tokens_details?: { cached_tokens?: number };
		};
		// OpenAI-style accounting: prompt_tokens is the TOTAL input (cache-served
		// included). Split it so cached input can be priced at its lower rate.
		const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;
		return {
			text: choices[0]?.message?.content ?? "",
			inputTokens: Math.max(0, (usage.prompt_tokens ?? 0) - cachedTokens),
			outputTokens: usage.completion_tokens ?? 0,
			cachedTokens,
		};
	}
	const content = (data.content ?? []) as { type: string; text?: string }[];
	const usage = (data.usage ?? {}) as {
		input_tokens?: number;
		output_tokens?: number;
		cache_creation_input_tokens?: number;
		cache_read_input_tokens?: number;
	};
	// Anthropic-compatible endpoints may report cached prefixes separately
	// (Kimi: input_tokens=0 + cache_read_input_tokens=N on cache hits).
	// Cache-write tokens are fresh input (billed at a premium) — count as input.
	const cachedTokens = usage.cache_read_input_tokens ?? 0;
	const inputTokens = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
	return {
		text: content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n"),
		inputTokens,
		outputTokens: usage.output_tokens ?? 0,
		cachedTokens,
	};
}

/** Pick a downgrade fix from a 400 error body; returns null when nothing applicable. */
function pickFix(errorBody: string, fixes: Set<string>): string | null {
	const rules: [RegExp, string][] = [
		[/max_tokens|max completion/i, "max_completion_tokens"],
		[/response_format|json_object/i, "response_format"],
		[/thinking/i, "thinking"],
	];
	for (const [re, fix] of rules) {
		if (re.test(errorBody) && !fixes.has(fix)) return fix;
	}
	return null;
}

/**
 * One LLM call (Anthropic- or OpenAI-compatible) with token accounting and
 * best-effort downgrade: unknown parameters (thinking, response_format,
 * max_tokens vs max_completion_tokens) are retried without on HTTP 400.
 * Throws on unrecoverable errors.
 */
export async function complete(opts: CompleteOptions): Promise<LlmResult> {
	const config = loadConfig();
	const llm = resolveLlm(opts.step);
	const startedAt = Date.now();
	const fixes = new Set<string>();

	let lastError = "";
	keyLoop: for (let k = 0; k < llm.apiKeys.length; k++) {
		const { url, headers } = endpointOf(llm, llm.apiKeys[k] ?? llm.apiKey);
		for (let attempt = 0; attempt < 3; attempt++) {
			const body = buildBody(llm, opts, fixes);
			const res = await fetch(url, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(opts.timeoutMs ?? llm.requestTimeoutMs),
			});

			if (!res.ok) {
				const text = await res.text().catch(() => "");
				lastError = `HTTP ${res.status} ${text.slice(0, 300)}`;
				// Auth/quota rejection: fall through to the next key in the pool.
				// Note: some Anthropic-style endpoints report a drained subscription as
				// HTTP 400 ("credit balance too low" / quota wording) rather than 429 —
				// match the body too or a burnt key would hard-fail the whole run.
				const quotaWords = /credit|balance|quota|insufficient|额度|余额|套餐/i.test(text);
				if ((res.status === 401 || res.status === 403 || res.status === 429 || res.status === 402 || (res.status === 400 && quotaWords)) && k + 1 < llm.apiKeys.length) {
					console.error(`[ruyi] LLM key #${k + 1} rejected (HTTP ${res.status}${quotaWords && res.status === 400 ? ", quota wording in body" : ""}), falling back to key #${k + 2}`);
					continue keyLoop;
				}
				if (res.status === 400) {
					const fix = pickFix(text, fixes);
					if (fix) {
						fixes.add(fix);
						continue;
					}
				}
				throw new Error(`LLM request failed: ${lastError}`);
			}

		const data = llm.stream && llm.protocol === "openai" ? await consumeStream(res) : ((await res.json()) as Record<string, unknown>);
		const { text, inputTokens, outputTokens, cachedTokens } = parseResponse(llm, data);
		const latencyMs = Date.now() - startedAt;

		const at = new Date().toISOString();
		try {
			logTokens(getDb(config.dbPath), {
				runId: opts.runId,
				step: opts.step,
				sessionFile: opts.sessionFile,
				model: llm.model,
				input: inputTokens,
				output: outputTokens,
				cached: cachedTokens,
				latencyMs,
			});
		} catch {
			// Token logging must never break a run.
		}
		appendUsageLog({
			at,
			run_id: opts.runId,
			step: opts.step,
			session_file: opts.sessionFile,
			protocol: llm.protocol,
			model: llm.model,
			input_tokens: inputTokens,
			output_tokens: outputTokens,
			cached_tokens: cachedTokens,
			latency_ms: latencyMs,
			downgrades: fixes.size > 0 ? [...fixes] : undefined,
		});

			return { text, inputTokens, outputTokens };
		}
	}
	throw new Error(`LLM request failed after downgrades: ${lastError}`);
}
