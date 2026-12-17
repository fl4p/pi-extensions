import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import compactionEconomics, {
	DEFAULT_COMPACTION_ECONOMICS,
	estimateMessageTokens,
	evaluateCompactionEconomics,
	isCompactionEconomicsEnabled,
	resolveCacheWriteReadRatio,
	resolveEconomicsConfig,
} from "../extensions/compaction-economics.ts";

function createFakePi() {
	const handlers = new Map();
	const registeredTools = [];
	const pi = {
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
			return () => {};
		},
		registerTool(tool) {
			registeredTools.push(tool);
		},
	};
	return {
		pi,
		handlers,
		registeredTools,
		emit(eventName, event, ctx = {}) {
			let result;
			for (const handler of handlers.get(eventName) ?? []) {
				result = handler(event, ctx);
			}
			return result;
		},
	};
}

function makeTextMessage(role, approxTokens) {
	return {
		role,
		content: [{ type: "text", text: "x".repeat(approxTokens * 4) }],
	};
}

const ANTHROPIC_MODEL = {
	id: "claude-fable-5",
	provider: "anthropic",
	contextWindow: 200_000,
	cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
};

const OPENAI_MODEL = {
	id: "chat-latest",
	provider: "openai",
	contextWindow: 400_000,
	cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
};

const FIREWORKS_DEEPSEEK_MODEL = {
	id: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
	provider: "fireworks",
	contextWindow: 1_048_576,
	cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
};

const LOCAL_PGX_MODEL = {
	id: "local-deepseek",
	provider: "pgx",
	contextWindow: 131_072,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

test("resolveCacheWriteReadRatio handles provider pricing, tiers, local models, and malformed inputs", () => {
	assert.equal(resolveCacheWriteReadRatio(ANTHROPIC_MODEL, 100_000, {}), 12.5);
	assert.equal(resolveCacheWriteReadRatio(OPENAI_MODEL, 100_000, {}), 10);
	assert.equal(resolveCacheWriteReadRatio(FIREWORKS_DEEPSEEK_MODEL, 550_000, {}), 50);
	assert.equal(resolveCacheWriteReadRatio(LOCAL_PGX_MODEL, 50_000, {}), 1);
	assert.equal(
		resolveCacheWriteReadRatio({ cost: { input: 5, cacheRead: 0, cacheWrite: 0 } }, 50_000, {}),
		1,
	);

	// Tiered pricing selects highest matching tier above inputTokensAbove.
	const tieredModel = {
		cost: {
			input: 2,
			cacheRead: 0.2,
			cacheWrite: 0,
			tiers: [{ inputTokensAbove: 200_000, input: 4, cacheRead: 0.5, cacheWrite: 0 }],
		},
	};
	assert.equal(resolveCacheWriteReadRatio(tieredModel, 150_000, {}), 10);
	assert.equal(resolveCacheWriteReadRatio(tieredModel, 250_000, {}), 8);

	// Env override takes precedence when valid.
	assert.equal(
		resolveCacheWriteReadRatio(LOCAL_PGX_MODEL, 50_000, { PI_COMPACTION_CACHE_RATIO: "12.5" }),
		12.5,
	);

	// Unevaluable / malformed pricing returns null.
	assert.equal(resolveCacheWriteReadRatio(undefined, 50_000, {}), null);
	assert.equal(resolveCacheWriteReadRatio({}, 50_000, {}), null);
	assert.equal(resolveCacheWriteReadRatio({ cost: { input: Number.NaN, cacheRead: 1, cacheWrite: 1 } }, 50_000, {}), null);
	assert.equal(resolveCacheWriteReadRatio({ cost: { input: -1, cacheRead: 1, cacheWrite: 0 } }, 50_000, {}), null);
	assert.equal(resolveCacheWriteReadRatio({ cost: { input: 0, cacheRead: 0.5, cacheWrite: 0 } }, 50_000, {}), null);
});

test("evaluateCompactionEconomics computes rewrite debt breakeven accurately", () => {
	// Known-bad wasteful threshold compaction: DeepSeek (50x ratio) at 550k / 1M,
	// only 100k archived -> postCompaction = 451k, newDebt = 451k * 49 = 22.099M,
	// breakeven = 223.22 requests >> 24 effective horizon.
	const wasteful = evaluateCompactionEconomics({
		writeTokens: 550_000,
		archiveTokens: 100_000,
		memoTokens: 1_000,
		contextTokens: 550_000,
		contextWindowTokens: 1_048_576,
		expectedRemainingRequests: 12,
		priorCompactionCount: 0,
		requestsSinceLastCompaction: null,
		carriedDebtTokens: 0,
		cacheDebtRepaymentTokens: 0,
		cacheWriteReadRatio: 50,
	});
	assert.equal(wasteful.allow, false);
	assert.equal(wasteful.reason, "deferred_economic");
	assert.equal(wasteful.savingTokens, 99_000);
	assert.equal(wasteful.postCompactionTokens, 451_000);
	assert.equal(wasteful.incrementalCacheCostRatio, 49);
	assert.equal(wasteful.newDebtTokens, 451_000 * 49);
	assert.ok(wasteful.breakevenRequests !== null && wasteful.breakevenRequests > 220);

	// Economic threshold compaction: DeepSeek at 550k / 1M, 530k archived ->
	// postCompaction = 21k, newDebt = 21k * 49 = 1.029M, breakeven = 1.945 <= 24.
	const worthwhile = evaluateCompactionEconomics({
		writeTokens: 550_000,
		archiveTokens: 530_000,
		memoTokens: 1_000,
		contextTokens: 550_000,
		contextWindowTokens: 1_048_576,
		expectedRemainingRequests: 12,
		priorCompactionCount: 0,
		requestsSinceLastCompaction: null,
		carriedDebtTokens: 0,
		cacheDebtRepaymentTokens: 0,
		cacheWriteReadRatio: 50,
	});
	assert.equal(worthwhile.allow, true);
	assert.equal(worthwhile.reason, "economic");
	assert.ok(worthwhile.breakevenRequests !== null && worthwhile.breakevenRequests < 2);

	// Local zero-cost model (ratio = 1) has zero rewrite debt -> always economic when saving > 0.
	const local = evaluateCompactionEconomics({
		writeTokens: 100_000,
		archiveTokens: 20_000,
		memoTokens: 1_000,
		contextTokens: 100_000,
		contextWindowTokens: 131_072,
		expectedRemainingRequests: 12,
		priorCompactionCount: 0,
		requestsSinceLastCompaction: null,
		carriedDebtTokens: 0,
		cacheDebtRepaymentTokens: 0,
		cacheWriteReadRatio: 1,
	});
	assert.equal(local.allow, true);
	assert.equal(local.reason, "economic");
	assert.equal(local.newDebtTokens, 0);
	assert.equal(local.breakevenRequests, 0);
});

test("evaluateCompactionEconomics enforces subsequent margin, carried debt, and cooldown", () => {
	// Subsequent compaction with breakeven = 9, horizon = 12:
	// baseEconomic (9 <= 12) is true, but 9 * 1.5 = 13.5 > 12 -> deferred_subsequent_margin.
	const marginBlocked = evaluateCompactionEconomics({
		writeTokens: 100_000,
		archiveTokens: 56_000, // saving = 55k, post = 45k, debt (11.5x) = 517.5k, breakeven = 9.41
		memoTokens: 1_000,
		contextTokens: 100_000,
		contextWindowTokens: 200_000,
		expectedRemainingRequests: 12,
		priorCompactionCount: 1,
		requestsSinceLastCompaction: 5,
		carriedDebtTokens: 0,
		cacheDebtRepaymentTokens: 0,
		cacheWriteReadRatio: 12.5,
	});
	assert.equal(marginBlocked.allow, false);
	assert.equal(marginBlocked.reason, "deferred_subsequent_margin");

	// Carried debt blocks subsequent compaction when combined breakeven > horizon.
	const debtBlocked = evaluateCompactionEconomics({
		writeTokens: 100_000,
		archiveTokens: 81_000, // saving = 80k, post = 20k, newDebt = 230k, breakeven = 2.875 (passes margin 4.31 <= 12)
		memoTokens: 1_000,
		contextTokens: 100_000,
		contextWindowTokens: 200_000,
		expectedRemainingRequests: 12,
		priorCompactionCount: 1,
		requestsSinceLastCompaction: 5,
		carriedDebtTokens: 2_000_000,
		cacheDebtRepaymentTokens: 20_000,
		cacheWriteReadRatio: 12.5,
	});
	assert.equal(debtBlocked.allow, false);
	assert.equal(debtBlocked.reason, "deferred_carried_debt");

	// Cooldown blocks subsequent compaction when requestsSinceLastCompaction < 2.
	const cooldownBlocked = evaluateCompactionEconomics({
		writeTokens: 100_000,
		archiveTokens: 81_000,
		memoTokens: 1_000,
		contextTokens: 100_000,
		contextWindowTokens: 200_000,
		expectedRemainingRequests: 12,
		priorCompactionCount: 1,
		requestsSinceLastCompaction: 1,
		carriedDebtTokens: 0,
		cacheDebtRepaymentTokens: 0,
		cacheWriteReadRatio: 12.5,
	});
	assert.equal(cooldownBlocked.allow, false);
	assert.equal(cooldownBlocked.reason, "deferred_post_compaction_cooldown");
});

test("window protection is absolute and monotonic into the far tail", () => {
	const windowTokens = 200_000;
	const hardReserve = DEFAULT_COMPACTION_ECONOMICS.hardReserveTokens; // 16384
	const threshold = windowTokens - hardReserve; // 183616

	// Below hard reserve with terrible economics -> deferred.
	const below = evaluateCompactionEconomics({
		writeTokens: threshold - 1,
		archiveTokens: 10_000,
		memoTokens: 1_000,
		contextTokens: threshold - 1,
		contextWindowTokens: windowTokens,
		expectedRemainingRequests: 12,
		priorCompactionCount: 2,
		requestsSinceLastCompaction: 0,
		carriedDebtTokens: 5_000_000,
		cacheDebtRepaymentTokens: 1_000,
		cacheWriteReadRatio: 50,
	});
	assert.equal(below.allow, false);

	// At and past hard reserve (including far tail > contextWindow) -> ALWAYS allow, never flips back.
	for (const ctxTokens of [threshold, threshold + 1, windowTokens, windowTokens * 2, windowTokens * 10]) {
		const decision = evaluateCompactionEconomics({
			writeTokens: ctxTokens,
			archiveTokens: 0, // even zero savings!
			memoTokens: 1_000,
			contextTokens: ctxTokens,
			contextWindowTokens: windowTokens,
			expectedRemainingRequests: 0,
			priorCompactionCount: 5,
			requestsSinceLastCompaction: 0,
			carriedDebtTokens: 99_000_000,
			cacheDebtRepaymentTokens: 0,
			cacheWriteReadRatio: 100,
		});
		assert.equal(decision.allow, true, `expected allow=true at contextTokens=${ctxTokens}`);
		assert.equal(decision.reason, "window_protection");
	}
});

test("monotonicity: higher cache ratio and lower savings never flip DEFER back to ALLOW", () => {
	let sawDeferRatio = false;
	for (const ratio of [1, 2, 5, 10, 12.5, 25, 50, 100, 1000]) {
		const d = evaluateCompactionEconomics({
			writeTokens: 150_000,
			archiveTokens: 40_000,
			memoTokens: 1_000,
			contextTokens: 150_000,
			contextWindowTokens: 200_000,
			expectedRemainingRequests: 12,
			priorCompactionCount: 0,
			requestsSinceLastCompaction: null,
			carriedDebtTokens: 0,
			cacheDebtRepaymentTokens: 0,
			cacheWriteReadRatio: ratio,
		});
		if (!d.allow) sawDeferRatio = true;
		if (sawDeferRatio) assert.equal(d.allow, false, `flipped back to allow at ratio=${ratio}`);
	}
	assert.equal(sawDeferRatio, true);

	let sawDeferSaving = false;
	for (const archive of [130_000, 100_000, 70_000, 40_000, 20_000, 5_000, 1_000, 0]) {
		const d = evaluateCompactionEconomics({
			writeTokens: 150_000,
			archiveTokens: archive,
			memoTokens: 1_000,
			contextTokens: 150_000,
			contextWindowTokens: 200_000,
			expectedRemainingRequests: 12,
			priorCompactionCount: 0,
			requestsSinceLastCompaction: null,
			carriedDebtTokens: 0,
			cacheDebtRepaymentTokens: 0,
			cacheWriteReadRatio: 12.5,
		});
		if (!d.allow) sawDeferSaving = true;
		if (sawDeferSaving) assert.equal(d.allow, false, `flipped back to allow at archive=${archive}`);
	}
	assert.equal(sawDeferSaving, true);
});

test("unevaluable inputs fail open (always allow compaction)", () => {
	const cases = [
		{ contextWindowTokens: null },
		{ contextWindowTokens: 0 },
		{ contextWindowTokens: Number.NaN },
		{ cacheWriteReadRatio: null },
		{ cacheWriteReadRatio: Number.NaN },
		{ expectedRemainingRequests: null },
		{ writeTokens: Number.NaN },
		{ contextTokens: -5 },
	];
	for (const patch of cases) {
		const d = evaluateCompactionEconomics({
			writeTokens: 100_000,
			archiveTokens: 10_000,
			memoTokens: 1_000,
			contextTokens: 100_000,
			contextWindowTokens: 200_000,
			expectedRemainingRequests: 12,
			priorCompactionCount: 0,
			requestsSinceLastCompaction: null,
			carriedDebtTokens: 0,
			cacheDebtRepaymentTokens: 0,
			cacheWriteReadRatio: 12.5,
			...patch,
		});
		assert.equal(d.allow, true, `expected fail-open for patch=${JSON.stringify(patch)}`);
	}
});

test("extension registers zero tools and never cancels manual, overflow, willRetry, or unevaluable compactions", () => {
	const { pi, registeredTools, emit } = createFakePi();
	compactionEconomics(pi, { env: {} });
	assert.equal(registeredTools.length, 0);

	const wastefulPrep = {
		firstKeptEntryId: "e2",
		messagesToSummarize: [makeTextMessage("user", 10_000)],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 550_000,
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: { enabled: true, reserveTokens: 498_576, keepRecentTokens: 20_000 },
	};
	const ctx = {
		model: FIREWORKS_DEEPSEEK_MODEL,
		sessionManager: { getBranch: () => [] },
	};

	// Manual /compact is NEVER cancelled.
	assert.equal(
		emit("session_before_compact", { type: "session_before_compact", reason: "manual", willRetry: false, preparation: wastefulPrep }, ctx),
		undefined,
	);

	// Overflow is NEVER cancelled.
	assert.equal(
		emit("session_before_compact", { type: "session_before_compact", reason: "overflow", willRetry: false, preparation: wastefulPrep }, ctx),
		undefined,
	);

	// willRetry=true is NEVER cancelled even if reason were threshold.
	assert.equal(
		emit("session_before_compact", { type: "session_before_compact", reason: "threshold", willRetry: true, preparation: wastefulPrep }, ctx),
		undefined,
	);

	// Missing model / pricing fails open.
	assert.equal(
		emit(
			"session_before_compact",
			{ type: "session_before_compact", reason: "threshold", willRetry: false, preparation: wastefulPrep },
			{ model: undefined, sessionManager: { getBranch: () => [] } },
		),
		undefined,
	);

	// Proactive threshold compaction with wasteful cache debt IS cancelled.
	assert.deepEqual(
		emit("session_before_compact", { type: "session_before_compact", reason: "threshold", willRetry: false, preparation: wastefulPrep }, ctx),
		{ cancel: true },
	);
});

test("extension tracks cooldown and carried debt across session_compact, turn_end, and session_compact_failed", () => {
	const decisions = [];
	const { pi, emit } = createFakePi();
	compactionEconomics(pi, {
		env: {},
		onDecision: (d) => decisions.push(d),
	});

	const ctx = {
		model: ANTHROPIC_MODEL,
		sessionManager: { getBranch: () => [] },
	};
	const goodPrep = {
		firstKeptEntryId: "e2",
		messagesToSummarize: [makeTextMessage("user", 140_000)],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 165_000,
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		settings: { enabled: true, reserveTokens: 32_768, keepRecentTokens: 20_000 },
	};

	// 1. First threshold compaction is economic -> allowed.
	assert.equal(
		emit("session_before_compact", { type: "session_before_compact", reason: "threshold", willRetry: false, preparation: goodPrep }, ctx),
		undefined,
	);
	assert.equal(decisions.at(-1).reason, "economic");

	// If that compaction FAILS, state must NOT increment priorCompactionCount or carried debt.
	emit("session_compact_failed", { type: "session_compact_failed", reason: "threshold", aborted: false, willRetry: false, fromExtension: false }, ctx);
	assert.equal(
		emit("session_before_compact", { type: "session_before_compact", reason: "threshold", willRetry: false, preparation: goodPrep }, ctx),
		undefined,
	);
	assert.equal(decisions.at(-1).priorCompactionCount, 0);

	// Now it SUCCEEDS.
	emit("session_compact", { type: "session_compact", reason: "threshold", willRetry: false, fromExtension: false }, ctx);

	// Immediately trying again (0 turns since compaction) hits cooldown -> cancelled.
	assert.deepEqual(
		emit("session_before_compact", { type: "session_before_compact", reason: "threshold", willRetry: false, preparation: goodPrep }, ctx),
		{ cancel: true },
	);
	assert.equal(decisions.at(-1).reason, "deferred_post_compaction_cooldown");

	// After 2 assistant turns, cooldown clears and carried debt is repaid -> allowed.
	emit("turn_end", { type: "turn_end", message: { role: "assistant", usage: { totalTokens: 40_000 } } }, ctx);
	emit("turn_end", { type: "turn_end", message: { role: "assistant", usage: { totalTokens: 42_000 } } }, ctx);
	assert.equal(
		emit("session_before_compact", { type: "session_before_compact", reason: "threshold", willRetry: false, preparation: goodPrep }, ctx),
		undefined,
	);
	assert.equal(decisions.at(-1).reason, "economic");
	assert.ok(decisions.at(-1).carriedDebtTokens < 299_000);
});

test("PI_COMPACTION_ECONOMICS=off disables the extension completely", () => {
	assert.equal(isCompactionEconomicsEnabled({ PI_COMPACTION_ECONOMICS: "off" }), false);
	assert.equal(isCompactionEconomicsEnabled({ PI_COMPACTION_ECONOMICS: "0" }), false);
	assert.equal(isCompactionEconomicsEnabled({ PI_COMPACTION_ECONOMICS: "false" }), false);
	assert.equal(isCompactionEconomicsEnabled({}), true);

	const { pi, handlers } = createFakePi();
	compactionEconomics(pi, { env: { PI_COMPACTION_ECONOMICS: "off" } });
	assert.equal(handlers.size, 0);

	const cfg = resolveEconomicsConfig({
		PI_COMPACTION_HARD_RESERVE_TOKENS: "24576",
		PI_COMPACTION_HORIZON_REQUESTS: "20",
	});
	assert.equal(cfg.hardReserveTokens, 24_576);
	assert.equal(cfg.defaultHorizonRequests, 20);
});

test("estimateMessageTokens handles text, thinking, toolCall, and image blocks", () => {
	const msg = {
		role: "assistant",
		content: [
			{ type: "text", text: "abcd" },
			{ type: "thinking", thinking: "efgh" },
			{ type: "toolCall", name: "read", arguments: { path: "a.ts" } },
			{ type: "image", data: "..." },
		],
	};
	assert.ok(estimateMessageTokens(msg) >= 1_205);
});

test("compaction-economics loads cleanly through an external symlink without repository dependencies", async () => {
	const { loadExtensions } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js");
	const directory = await mkdtemp(join(tmpdir(), "pi-compaction-economics-"));
	try {
		const installed = join(directory, "compaction-economics.ts");
		await symlink(fileURLToPath(new URL("../extensions/compaction-economics.ts", import.meta.url)), installed);
		const result = await loadExtensions([installed], directory);
		assert.deepEqual(result.errors, []);
		assert.equal(result.extensions.length, 1);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
