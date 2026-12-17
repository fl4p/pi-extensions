/**
 * compaction-economics — prompt-cache rewrite-debt gate for proactive threshold compaction.
 *
 * Zero schema/prompt overhead: registers no tools and adds no system-prompt tokens.
 * Borrows the cache rewrite-debt breakeven model from NVlabs/SoL-Pi (`economics.ts`)
 * without `update_plan` or `agent_settled` abort/resume choreography, so it never
 * collides with `auto-continue.ts` or `bash-background.ts`.
 *
 * On `session_before_compact`:
 *   - NEVER cancels `manual` (/compact) or `overflow` (or `willRetry: true`) compactions.
 *   - NEVER cancels when `contextTokens >= contextWindow - hardReserveTokens` (window protection).
 *   - NEVER cancels on missing/unevaluable usage, model, or pricing metadata (fails open).
 *   - On proactive `threshold` compactions while comfortable headroom remains, computes
 *     prompt-cache rewrite debt (`postCompactionTokens * max(0, cacheWriteReadRatio - 1)`)
 *     and breakeven requests (`newDebtTokens / savingTokens`, plus carried debt, subsequent
 *     margin, and post-compaction cooldown). Cancels (`{ cancel: true }`) only when rewriting
 *     the cached prefix would cost more than it can repay over the expected horizon.
 *
 * Configure with `PI_COMPACTION_ECONOMICS=off` to disable, or tune with:
 *   - `PI_COMPACTION_HARD_RESERVE_TOKENS` (default: 16384)
 *   - `PI_COMPACTION_HORIZON_REQUESTS`    (default: 12)
 *   - `PI_COMPACTION_CACHE_RATIO`         (optional positive override; default: derived from model.cost)
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const DEFAULT_MEMO_TOKENS = 1_000;
const ESTIMATED_IMAGE_TOKENS = 1_200; // matches Pi's 4800 chars / 4 heuristic
const MAX_INCREMENT_SAMPLES = 20;

export interface CompactionEconomicsConfig {
	/** Hard headroom floor below contextWindow where compaction is NEVER cancelled. */
	readonly hardReserveTokens: number;
	/** Default expected remaining provider requests in the current task. */
	readonly defaultHorizonRequests: number;
	/** Multiplier applied to expected remaining requests for the first compaction. */
	readonly firstCompactionRequestScale: number;
	/** Extra safety margin required on breakevenRequests for subsequent compactions. */
	readonly subsequentCompactionMargin: number;
	/** Minimum provider requests since the last compaction before economics may allow another. */
	readonly minimumRequestsSinceCompaction: number;
	/** Estimated size of the replacement compaction summary memo in tokens. */
	readonly memoTokens: number;
}

export const DEFAULT_COMPACTION_ECONOMICS: CompactionEconomicsConfig = Object.freeze({
	hardReserveTokens: 16_384,
	defaultHorizonRequests: 12,
	firstCompactionRequestScale: 2,
	subsequentCompactionMargin: 1.5,
	minimumRequestsSinceCompaction: 2,
	memoTokens: DEFAULT_MEMO_TOKENS,
});

export type CompactionEconomicsReason =
	| "non_threshold_reason"
	| "window_protection"
	| "unevaluable_input"
	| "cache_ratio_unavailable"
	| "economic"
	| "non_positive_saving"
	| "deferred_economic"
	| "deferred_subsequent_margin"
	| "deferred_carried_debt"
	| "deferred_post_compaction_cooldown";

export interface ModelCostRatesLike {
	readonly input: number;
	readonly output?: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

export interface ModelCostTierLike extends ModelCostRatesLike {
	readonly inputTokensAbove: number;
}

export interface ModelCostLike extends ModelCostRatesLike {
	readonly tiers?: readonly ModelCostTierLike[];
}

export interface ModelLike {
	readonly id?: string;
	readonly provider?: string;
	readonly contextWindow?: number;
	readonly cost?: ModelCostLike;
}

export interface CompactionEconomicsInput {
	readonly writeTokens: number;
	readonly archiveTokens: number;
	readonly memoTokens?: number;
	readonly contextTokens: number;
	readonly contextWindowTokens: number | null;
	readonly expectedRemainingRequests: number | null;
	readonly averageContextTokenIncrement?: number | null;
	readonly priorCompactionCount: number;
	/** Provider requests since the last compaction; null when never compacted. */
	readonly requestsSinceLastCompaction: number | null;
	readonly carriedDebtTokens: number;
	readonly cacheDebtRepaymentTokens: number;
	/** Cache write-to-read cost ratio for the post-compaction pricing tier. */
	readonly cacheWriteReadRatio: number | null;
	/**
	 * Ratio of pre-compaction cacheRead rate to post-compaction cacheRead rate.
	 * Defaults to 1 when omitted (same tier / non-tiered model).
	 */
	readonly preToPostCacheReadRatio?: number | null;
	readonly economics?: CompactionEconomicsConfig;
}

export interface CompactionEconomicsDecision {
	readonly allow: boolean;
	readonly reason: CompactionEconomicsReason;
	readonly writeTokens: number;
	readonly archiveTokens: number;
	readonly memoTokens: number;
	readonly savingTokens: number;
	/** Per-request read saving in post-compaction cache-read-equivalent tokens. */
	readonly effectiveSavingTokens: number;
	readonly postCompactionTokens: number;
	readonly contextTokens: number;
	readonly contextWindowTokens: number | null;
	readonly windowProtection: boolean;
	readonly cacheWriteReadRatio: number | null;
	readonly preToPostCacheReadRatio: number | null;
	readonly incrementalCacheCostRatio: number | null;
	readonly newDebtTokens: number;
	readonly breakevenRequests: number | null;
	readonly combinedBreakevenRequests: number | null;
	readonly windowRequestUpperBound: number | null;
	readonly expectedRemainingRequests: number | null;
	readonly effectiveHorizonRequests: number | null;
	readonly priorCompactionCount: number;
	readonly requestsSinceLastCompaction: number | null;
	readonly carriedDebtTokens: number;
	readonly cacheDebtRepaymentTokens: number;
}

export interface CompactionEconomicsOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly economics?: Partial<CompactionEconomicsConfig>;
	/** Optional callback for observing decisions in tests or telemetry. */
	readonly onDecision?: (decision: CompactionEconomicsDecision) => void;
}

function isFiniteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isFinitePositive(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function isCompactionEconomicsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const flag = (env.PI_COMPACTION_ECONOMICS ?? "").trim().toLowerCase();
	return flag !== "off" && flag !== "0" && flag !== "false";
}

export function resolveEconomicsConfig(
	env: NodeJS.ProcessEnv = process.env,
	overrides?: Partial<CompactionEconomicsConfig>,
): CompactionEconomicsConfig {
	let hardReserveTokens = overrides?.hardReserveTokens ?? DEFAULT_COMPACTION_ECONOMICS.hardReserveTokens;
	const rawReserve = env.PI_COMPACTION_HARD_RESERVE_TOKENS;
	if (overrides?.hardReserveTokens === undefined && rawReserve !== undefined && rawReserve.trim() !== "") {
		const parsed = Number(rawReserve);
		if (Number.isFinite(parsed) && parsed >= 1_024) {
			hardReserveTokens = Math.floor(parsed);
		}
	}

	let defaultHorizonRequests = overrides?.defaultHorizonRequests ?? DEFAULT_COMPACTION_ECONOMICS.defaultHorizonRequests;
	const rawHorizon = env.PI_COMPACTION_HORIZON_REQUESTS;
	if (overrides?.defaultHorizonRequests === undefined && rawHorizon !== undefined && rawHorizon.trim() !== "") {
		const parsed = Number(rawHorizon);
		if (Number.isFinite(parsed) && parsed >= 1) {
			defaultHorizonRequests = Math.floor(parsed);
		}
	}

	return {
		hardReserveTokens,
		defaultHorizonRequests,
		firstCompactionRequestScale:
			overrides?.firstCompactionRequestScale ?? DEFAULT_COMPACTION_ECONOMICS.firstCompactionRequestScale,
		subsequentCompactionMargin:
			overrides?.subsequentCompactionMargin ?? DEFAULT_COMPACTION_ECONOMICS.subsequentCompactionMargin,
		minimumRequestsSinceCompaction:
			overrides?.minimumRequestsSinceCompaction ?? DEFAULT_COMPACTION_ECONOMICS.minimumRequestsSinceCompaction,
		memoTokens: overrides?.memoTokens ?? DEFAULT_COMPACTION_ECONOMICS.memoTokens,
	};
}

export interface TieredCacheEconomicsPricing {
	/** Post-compaction cache write-to-read ratio (used for rewrite debt). */
	readonly cacheWriteReadRatio: number | null;
	/** Ratio of pre-compaction cacheRead rate to post-compaction cacheRead rate (1 when same tier). */
	readonly preToPostCacheReadRatio: number | null;
}

function resolveModelCostRates(
	model: ModelLike | undefined,
	contextTokens?: number,
): ModelCostRatesLike | null {
	const cost = model?.cost;
	if (!cost || typeof cost !== "object") return null;

	let active: ModelCostRatesLike = cost;
	if (Array.isArray(cost.tiers) && isFiniteNonNegative(contextTokens)) {
		let matchedThreshold = -1;
		for (const tier of cost.tiers) {
			if (
				tier &&
				typeof tier === "object" &&
				isFiniteNonNegative(tier.inputTokensAbove) &&
				contextTokens > tier.inputTokensAbove &&
				tier.inputTokensAbove > matchedThreshold
			) {
				matchedThreshold = tier.inputTokensAbove;
				active = tier;
			}
		}
	}

	if (
		!isFiniteNonNegative(active.input) ||
		!isFiniteNonNegative(active.cacheRead) ||
		!isFiniteNonNegative(active.cacheWrite)
	) {
		return null;
	}

	return active;
}

/**
 * Derive the prompt-cache rewrite-to-read cost ratio from a Pi model's pricing table.
 *
 * - Anthropic (`cacheWrite: 12.5, cacheRead: 1`) -> 12.5
 * - OpenAI (`input: 5, cacheWrite: 0, cacheRead: 0.5`) -> 10 (cache miss billed at input)
 * - Fireworks / DeepSeek (`input: 0.3, cacheWrite: 0, cacheRead: 0.006`) -> 50
 * - Local zero-cost / no-cache models (`cacheRead: 0`) -> 1 (zero rewrite penalty)
 * - Missing or malformed pricing -> null (unevaluable; caller fails open)
 */
export function resolveCacheWriteReadRatio(
	model: ModelLike | undefined,
	contextTokens?: number,
	env: NodeJS.ProcessEnv = process.env,
): number | null {
	const rawOverride = env.PI_COMPACTION_CACHE_RATIO;
	if (rawOverride !== undefined && rawOverride.trim() !== "") {
		const parsed = Number(rawOverride);
		if (isFinitePositive(parsed)) return parsed;
	}

	const active = resolveModelCostRates(model, contextTokens);
	if (!active) return null;

	// No cache discount (either zero-cost local model or a paid provider without prompt caching):
	// rewriting the prefix costs no more than reading it.
	if (active.cacheRead === 0) {
		return 1;
	}

	const effectiveWrite = active.cacheWrite > 0 ? active.cacheWrite : active.input;
	if (effectiveWrite <= 0) {
		// Positive cacheRead with zero write/input price is malformed pricing metadata.
		return null;
	}

	return effectiveWrite / active.cacheRead;
}

/**
 * Resolve pre-compaction and post-compaction pricing tiers separately so crossing
 * a tier boundary (e.g. 250k -> 100k) prices the post-compaction rewrite at the
 * post-compaction tier and captures the per-request cacheRead rate drop.
 */
export function resolveTieredCachePricing(
	model: ModelLike | undefined,
	preContextTokens: number,
	postContextTokens: number,
	env: NodeJS.ProcessEnv = process.env,
): TieredCacheEconomicsPricing {
	const rawOverride = env.PI_COMPACTION_CACHE_RATIO;
	if (rawOverride !== undefined && rawOverride.trim() !== "") {
		const parsed = Number(rawOverride);
		if (isFinitePositive(parsed)) {
			return { cacheWriteReadRatio: parsed, preToPostCacheReadRatio: 1 };
		}
	}

	const preRates = resolveModelCostRates(model, preContextTokens);
	const postRates = resolveModelCostRates(model, postContextTokens);
	if (!preRates || !postRates) {
		return { cacheWriteReadRatio: null, preToPostCacheReadRatio: null };
	}

	if (postRates.cacheRead === 0) {
		if (preRates.cacheRead === 0) {
			return { cacheWriteReadRatio: 1, preToPostCacheReadRatio: 1 };
		}
		const effectivePostWrite = postRates.cacheWrite > 0 ? postRates.cacheWrite : postRates.input;
		return {
			cacheWriteReadRatio: effectivePostWrite > 0 ? 1 + effectivePostWrite / preRates.cacheRead : 1,
			preToPostCacheReadRatio: 1,
		};
	}

	const effectivePostWrite = postRates.cacheWrite > 0 ? postRates.cacheWrite : postRates.input;
	if (effectivePostWrite <= 0) {
		return { cacheWriteReadRatio: null, preToPostCacheReadRatio: null };
	}

	return {
		cacheWriteReadRatio: effectivePostWrite / postRates.cacheRead,
		preToPostCacheReadRatio: preRates.cacheRead / postRates.cacheRead,
	};
}

/**
 * Conservative chars/4 token estimator matching Pi's built-in `estimateTokens`
 * without importing runtime code from `@earendil-works/pi-coding-agent`.
 */
export function estimateMessageTokens(message: unknown): number {
	if (!message || typeof message !== "object") return 0;
	const msg = message as Record<string, unknown>;
	let chars = 0;
	let extraTokens = 0;

	if (msg.role === "bashExecution") {
		// Matches Pi's estimateTokens: `!!` output is excluded from LLM context.
		if (msg.excludeFromContext) return 0;
		if (typeof msg.command === "string") chars += msg.command.length;
		if (typeof msg.output === "string") chars += msg.output.length;
		return Math.ceil(chars / 4);
	}

	const content = msg.content;
	if (typeof content === "string") {
		chars += content.length;
	} else if (Array.isArray(content)) {
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const b = block as Record<string, unknown>;
			if (b.type === "text" && typeof b.text === "string") {
				chars += b.text.length;
			} else if (b.type === "thinking" && typeof b.thinking === "string") {
				chars += b.thinking.length;
			} else if (b.type === "toolCall") {
				if (typeof b.name === "string") chars += b.name.length;
				if (b.arguments !== undefined) {
					try {
						chars += JSON.stringify(b.arguments).length;
					} catch {
						// ignore unserializable arguments
					}
				}
			} else if (b.type === "image") {
				extraTokens += ESTIMATED_IMAGE_TOKENS;
			}
		}
	}

	if (typeof msg.summary === "string") {
		chars += msg.summary.length;
	}

	return Math.ceil(chars / 4) + extraTokens;
}

export function estimateMessagesTokens(messages: readonly unknown[]): number {
	let total = 0;
	for (const msg of messages) {
		total += estimateMessageTokens(msg);
	}
	return total;
}

/**
 * Pure prompt-cache rewrite-debt economics evaluator.
 *
 * Returns `allow: true` when compaction should proceed, or `allow: false` when
 * a proactive threshold compaction should be deferred because cache-rewrite debt
 * outweighs expected savings over the remaining request horizon.
 */
export function evaluateCompactionEconomics(input: CompactionEconomicsInput): CompactionEconomicsDecision {
	const economics = input.economics ?? DEFAULT_COMPACTION_ECONOMICS;
	const memoTokens = input.memoTokens ?? economics.memoTokens;

	const baseFields = {
		writeTokens: input.writeTokens,
		archiveTokens: input.archiveTokens,
		memoTokens,
		contextTokens: input.contextTokens,
		contextWindowTokens: input.contextWindowTokens,
		priorCompactionCount: input.priorCompactionCount,
		requestsSinceLastCompaction: input.requestsSinceLastCompaction,
		carriedDebtTokens: input.carriedDebtTokens,
		cacheDebtRepaymentTokens: input.cacheDebtRepaymentTokens,
	};

	// Unevaluable numeric inputs always fail open (allow compaction).
	if (
		!isFiniteNonNegative(input.writeTokens) ||
		!isFiniteNonNegative(input.archiveTokens) ||
		!isFiniteNonNegative(memoTokens) ||
		!isFiniteNonNegative(input.contextTokens) ||
		!isFinitePositive(input.contextWindowTokens) ||
		!isFiniteNonNegative(input.priorCompactionCount) ||
		!isFiniteNonNegative(input.carriedDebtTokens) ||
		!isFiniteNonNegative(input.cacheDebtRepaymentTokens)
	) {
		return {
			...baseFields,
			allow: true,
			reason: "unevaluable_input",
			savingTokens: 0,
			effectiveSavingTokens: 0,
			postCompactionTokens: 0,
			windowProtection: false,
			cacheWriteReadRatio: input.cacheWriteReadRatio,
			preToPostCacheReadRatio: input.preToPostCacheReadRatio ?? 1,
			incrementalCacheCostRatio: null,
			newDebtTokens: 0,
			breakevenRequests: null,
			combinedBreakevenRequests: null,
			windowRequestUpperBound: null,
			expectedRemainingRequests: input.expectedRemainingRequests,
			effectiveHorizonRequests: null,
		};
	}

	const savingTokens = input.archiveTokens - memoTokens;
	const postCompactionTokens = Math.max(0, input.writeTokens - Math.max(0, savingTokens));
	const remainingHeadroom = input.contextWindowTokens - input.contextTokens;

	const avgInc = input.averageContextTokenIncrement ?? null;
	const effectiveAvgInc = avgInc !== null && isFinitePositive(avgInc) ? avgInc : null;
	const windowRequestUpperBound =
		effectiveAvgInc !== null ? Math.max(0, Math.floor(remainingHeadroom / effectiveAvgInc)) : null;

	// Window protection triggers whenever we are within the hard reserve OR the remaining
	// headroom cannot fit the next request's expected growth plus the hard reserve (which
	// also covers windowRequestUpperBound === 0, where 0 more requests fit in the window).
	const windowProtection =
		remainingHeadroom <= economics.hardReserveTokens ||
		(effectiveAvgInc !== null && remainingHeadroom <= effectiveAvgInc + economics.hardReserveTokens);

	const preToPostCacheReadRatio =
		input.preToPostCacheReadRatio === undefined || input.preToPostCacheReadRatio === null
			? 1
			: isFiniteNonNegative(input.preToPostCacheReadRatio)
				? input.preToPostCacheReadRatio
				: null;

	const effectiveSavingTokens =
		preToPostCacheReadRatio === null || preToPostCacheReadRatio === 1
			? savingTokens
			: input.writeTokens * preToPostCacheReadRatio - postCompactionTokens;

	const incrementalCacheCostRatio =
		input.cacheWriteReadRatio !== null && isFinitePositive(input.cacheWriteReadRatio)
			? Math.max(0, input.cacheWriteReadRatio - 1)
			: null;
	const newDebtTokens =
		incrementalCacheCostRatio === null ? 0 : postCompactionTokens * incrementalCacheCostRatio;
	const breakevenRequests =
		effectiveSavingTokens > 0 && incrementalCacheCostRatio !== null ? newDebtTokens / effectiveSavingTokens : null;
	const combinedRepaymentTokens = input.cacheDebtRepaymentTokens + effectiveSavingTokens;
	const combinedBreakevenRequests =
		effectiveSavingTokens > 0 && incrementalCacheCostRatio !== null && combinedRepaymentTokens > 0
			? (input.carriedDebtTokens + newDebtTokens) / combinedRepaymentTokens
			: null;

	const rawHorizon =
		input.expectedRemainingRequests !== null && isFiniteNonNegative(input.expectedRemainingRequests)
			? input.expectedRemainingRequests
			: null;
	const expectedRemainingRequests =
		rawHorizon === null
			? null
			: windowRequestUpperBound === null
				? rawHorizon
				: Math.min(rawHorizon, windowRequestUpperBound);

	const firstCompaction = input.priorCompactionCount === 0;
	const effectiveHorizonRequests =
		expectedRemainingRequests === null
			? null
			: firstCompaction
				? Math.min(
						expectedRemainingRequests * economics.firstCompactionRequestScale,
						windowRequestUpperBound ?? Number.POSITIVE_INFINITY,
					)
				: expectedRemainingRequests;

	const makeDecision = (allow: boolean, reason: CompactionEconomicsReason): CompactionEconomicsDecision => ({
		...baseFields,
		allow,
		reason,
		savingTokens,
		effectiveSavingTokens,
		postCompactionTokens,
		windowProtection,
		cacheWriteReadRatio: input.cacheWriteReadRatio,
		preToPostCacheReadRatio,
		incrementalCacheCostRatio,
		newDebtTokens,
		breakevenRequests,
		combinedBreakevenRequests,
		windowRequestUpperBound,
		expectedRemainingRequests,
		effectiveHorizonRequests,
	});

	// Window protection is absolute: near the hard context ceiling or when 0 more requests
	// fit in the remaining window, NEVER cancel compaction.
	if (windowProtection) {
		return makeDecision(true, "window_protection");
	}

	// Missing/unevaluable cache pricing or horizon fails open so we never block blindly.
	if (incrementalCacheCostRatio === null || preToPostCacheReadRatio === null) {
		return makeDecision(true, "cache_ratio_unavailable");
	}
	if (expectedRemainingRequests === null || effectiveHorizonRequests === null) {
		return makeDecision(true, "unevaluable_input");
	}

	// If compaction would not actually save read cost while we still have headroom, defer.
	if (effectiveSavingTokens <= 0) {
		return makeDecision(false, "non_positive_saving");
	}

	const cooldownActive =
		input.requestsSinceLastCompaction !== null &&
		isFiniteNonNegative(input.requestsSinceLastCompaction) &&
		input.requestsSinceLastCompaction < economics.minimumRequestsSinceCompaction;

	const baseEconomic =
		expectedRemainingRequests > 0 && breakevenRequests !== null && breakevenRequests <= expectedRemainingRequests;
	const firstEconomic =
		firstCompaction &&
		effectiveHorizonRequests > 0 &&
		breakevenRequests !== null &&
		breakevenRequests <= effectiveHorizonRequests;
	const subsequentMarginOpen =
		!firstCompaction &&
		breakevenRequests !== null &&
		breakevenRequests * economics.subsequentCompactionMargin <= expectedRemainingRequests;
	const carriedDebtGateOpen =
		!firstCompaction &&
		combinedBreakevenRequests !== null &&
		combinedBreakevenRequests <= expectedRemainingRequests;

	const economic = firstCompaction ? firstEconomic : baseEconomic && subsequentMarginOpen && carriedDebtGateOpen;

	if (economic && !cooldownActive) {
		return makeDecision(true, "economic");
	}
	if (economic && cooldownActive) {
		return makeDecision(false, "deferred_post_compaction_cooldown");
	}
	if (!firstCompaction && baseEconomic && !subsequentMarginOpen) {
		return makeDecision(false, "deferred_subsequent_margin");
	}
	if (!firstCompaction && baseEconomic && !carriedDebtGateOpen) {
		return makeDecision(false, "deferred_carried_debt");
	}
	return makeDecision(false, "deferred_economic");
}

function extractContextTokensFromUsage(usage: unknown): number | null {
	if (!usage || typeof usage !== "object") return null;
	const u = usage as Record<string, unknown>;
	const hasComponentFields =
		typeof u.input === "number" ||
		typeof u.output === "number" ||
		typeof u.cacheRead === "number" ||
		typeof u.cacheWrite === "number";
	const input = isFiniteNonNegative(u.input) ? u.input : 0;
	const output = isFiniteNonNegative(u.output) ? u.output : 0;
	const cacheRead = isFiniteNonNegative(u.cacheRead) ? u.cacheRead : 0;
	const cacheWrite = isFiniteNonNegative(u.cacheWrite) ? u.cacheWrite : 0;
	const componentSum = input + output + cacheRead + cacheWrite;
	if (hasComponentFields) {
		if (componentSum <= 0) return null;
		return isFinitePositive(u.totalTokens) ? u.totalTokens : componentSum;
	}
	return isFinitePositive(u.totalTokens) ? u.totalTokens : null;
}

function seedStateFromBranch(ctx: ExtensionContext): {
	priorCompactionCount: number;
	requestsSinceLastCompaction: number | null;
} {
	let entries: unknown[];
	try {
		entries = ctx.sessionManager.getBranch();
	} catch {
		return { priorCompactionCount: 0, requestsSinceLastCompaction: null };
	}

	let priorCompactionCount = 0;
	let requestsSinceLastCompaction: number | null = null;

	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as { type?: string; message?: { role?: string; usage?: unknown } };
		if (e.type === "compaction") {
			priorCompactionCount += 1;
			requestsSinceLastCompaction = 0;
		} else if (
			e.type === "message" &&
			e.message?.role === "assistant" &&
			requestsSinceLastCompaction !== null &&
			extractContextTokensFromUsage(e.message.usage) !== null
		) {
			requestsSinceLastCompaction += 1;
		}
	}

	return { priorCompactionCount, requestsSinceLastCompaction };
}

export default function compactionEconomics(pi: ExtensionAPI, options?: CompactionEconomicsOptions) {
	const env = options?.env ?? process.env;
	if (!isCompactionEconomicsEnabled(env)) {
		return;
	}

	const economics = resolveEconomicsConfig(env, options?.economics);

	let priorCompactionCount = 0;
	let requestsSinceLastCompaction: number | null = null;
	let carriedDebtTokens = 0;
	let cacheDebtRepaymentTokens = 0;
	let pendingDebt: { newDebtTokens: number; savingTokens: number } | null = null;
	let lastObservedContextTokens: number | null = null;
	const positiveIncrements: number[] = [];

	function resetState(ctx?: ExtensionContext) {
		const seeded = ctx ? seedStateFromBranch(ctx) : { priorCompactionCount: 0, requestsSinceLastCompaction: null };
		priorCompactionCount = seeded.priorCompactionCount;
		requestsSinceLastCompaction = seeded.requestsSinceLastCompaction;
		carriedDebtTokens = 0;
		cacheDebtRepaymentTokens = 0;
		pendingDebt = null;
		lastObservedContextTokens = null;
		positiveIncrements.length = 0;
	}

	function averageIncrement(): number | null {
		if (positiveIncrements.length === 0) return null;
		let sum = 0;
		for (const inc of positiveIncrements) sum += inc;
		return sum / positiveIncrements.length;
	}

	pi.on("session_start", (_event, ctx) => {
		resetState(ctx);
	});

	pi.on("session_shutdown", () => {
		resetState();
	});

	pi.on("turn_end", (event) => {
		const msg = (event as { message?: { role?: string; usage?: unknown; stopReason?: unknown } }).message;
		if (!msg || msg.role !== "assistant") return;

		// Only credit debt repayment and cooldown when the turn had actual billed usage
		// (positive token usage, never zero-usage error/aborted turns).
		const tokens = extractContextTokensFromUsage(msg.usage);
		if (tokens === null) return;

		if (requestsSinceLastCompaction !== null) {
			requestsSinceLastCompaction += 1;
		}
		if (carriedDebtTokens > 0 && cacheDebtRepaymentTokens > 0) {
			carriedDebtTokens = Math.max(0, carriedDebtTokens - cacheDebtRepaymentTokens);
		}

		if (lastObservedContextTokens !== null && tokens > lastObservedContextTokens) {
			positiveIncrements.push(tokens - lastObservedContextTokens);
			if (positiveIncrements.length > MAX_INCREMENT_SAMPLES) {
				positiveIncrements.shift();
			}
		}
		lastObservedContextTokens = tokens;
	});

	pi.on("session_compact", () => {
		priorCompactionCount += 1;
		requestsSinceLastCompaction = 0;
		if (pendingDebt !== null) {
			carriedDebtTokens += pendingDebt.newDebtTokens;
			cacheDebtRepaymentTokens += Math.max(0, pendingDebt.savingTokens);
			pendingDebt = null;
		}
		lastObservedContextTokens = null;
	});

	pi.on("session_compact_failed", () => {
		pendingDebt = null;
	});

	pi.on("session_before_compact", (event, ctx) => {
		// Fail open on any unexpected exception so compaction is never stranded.
		try {
			// NEVER cancel manual (/compact), overflow recovery, retry compactions, or unknown reasons.
			if (event.reason !== "threshold" || event.willRetry === true) {
				pendingDebt = null;
				return undefined;
			}

			const prep = event.preparation;
			if (
				!prep ||
				typeof prep !== "object" ||
				!isFiniteNonNegative(prep.tokensBefore) ||
				!Array.isArray(prep.messagesToSummarize) ||
				!Array.isArray(prep.turnPrefixMessages)
			) {
				pendingDebt = null;
				return undefined;
			}

			const model = ctx.model as ModelLike | undefined;
			const contextWindowTokens = isFinitePositive(model?.contextWindow) ? model.contextWindow : null;

			const rawArchiveTokens =
				estimateMessagesTokens(prep.messagesToSummarize) + estimateMessagesTokens(prep.turnPrefixMessages);
			const archiveTokens = Math.min(prep.tokensBefore, rawArchiveTokens);
			const estimatedPostCompactionTokens = Math.max(
				0,
				prep.tokensBefore - Math.max(0, archiveTokens - economics.memoTokens),
			);
			const { cacheWriteReadRatio, preToPostCacheReadRatio } = resolveTieredCachePricing(
				model,
				prep.tokensBefore,
				estimatedPostCompactionTokens,
				env,
			);

			const decision = evaluateCompactionEconomics({
				writeTokens: prep.tokensBefore,
				archiveTokens,
				memoTokens: economics.memoTokens,
				contextTokens: prep.tokensBefore,
				contextWindowTokens,
				expectedRemainingRequests: economics.defaultHorizonRequests,
				averageContextTokenIncrement: averageIncrement(),
				priorCompactionCount,
				requestsSinceLastCompaction,
				carriedDebtTokens,
				cacheDebtRepaymentTokens,
				cacheWriteReadRatio,
				preToPostCacheReadRatio,
				economics,
			});

			options?.onDecision?.(decision);

			if (!decision.allow) {
				pendingDebt = null;
				return { cancel: true };
			}

			pendingDebt = {
				newDebtTokens: decision.newDebtTokens,
				savingTokens: Math.max(0, decision.effectiveSavingTokens),
			};
			return undefined;
		} catch {
			pendingDebt = null;
			return undefined;
		}
	});
}
