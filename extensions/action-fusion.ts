/**
 * action-fusion — fuse `edit`/`write` with an optional follow-up `then_run` validation command,
 * routed through all local bash guards (`bash-duration`, `local-parallelism-guard`, `grep-r-guard`,
 * `output-spill`).
 *
 * Across 30 days of local Pi sessions, 57.0% of clean edit/write turns (1,501/mo) were immediately
 * followed by a lone `bash` turn (~373M input tokens/mo). Unlike NVlabs/SoL-Pi's `action-fusion`,
 * which calls raw `createBashToolDefinition` and bypasses safety guards, this extension runs:
 *   1. Per-canonical-path sequential queue + post-mutation SHA-256 unchanged check
 *   2. `bash-duration` unit-bearing timeout & 2-minute foreground cap (`foregroundTimeout`)
 *   3. `local-parallelism-guard` pre-check (`runGuard`) — blocks wide parallel runs
 *   4. `output-spill` (>16 KB) on `then_run` output (`spillTextIfLarge`)
 *   5. `grep-r-guard` advisory warnings (`detectShellAntipatterns`)
 *
 * Disable with `PI_ACTION_FUSION=off`.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createWriteToolDefinition,
	defineTool,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface SiblingGuards {
	foregroundTimeout: (duration: string | undefined) => number;
	runGuard: (command: string, cwd: string) => Promise<string | undefined>;
	detectShellAntipatterns: (command: string) => Array<{ kind: string; verb: string; seconds?: number }>;
	warningMessage: (match: { kind: string; verb: string; seconds?: number }) => string;
	resolveThresholdBytes: () => number | undefined;
	spillTextIfLarge: (
		text: string,
		toolCallId: string | undefined,
		options?: { thresholdBytes?: number; spillDir?: string },
	) => { summary: string; spillPath: string; totalBytes: number } | undefined;
}

let cachedGuardsPromise: Promise<SiblingGuards> | undefined;

function loadSiblingGuards(): Promise<SiblingGuards> {
	if (!cachedGuardsPromise) {
		cachedGuardsPromise = (async () => {
			// Resolve beside the real source file so Pi's external-symlink loader always finds siblings.
			const selfReal = realpathSync(fileURLToPath(import.meta.url));
			const realDir = path.dirname(selfReal);
			const [bashDur, parGuard, grepGuard, spillMod] = await Promise.all([
				import(pathToFileURL(path.join(realDir, "bash-duration.ts")).href),
				import(pathToFileURL(path.join(realDir, "local-parallelism-guard.ts")).href),
				import(pathToFileURL(path.join(realDir, "grep-r-guard.ts")).href),
				import(pathToFileURL(path.join(realDir, "output-spill.ts")).href),
			]);
			return {
				foregroundTimeout: bashDur.foregroundTimeout,
				runGuard: parGuard.runGuard,
				detectShellAntipatterns: grepGuard.detectShellAntipatterns,
				warningMessage: grepGuard.warningMessage,
				resolveThresholdBytes: spillMod.resolveThresholdBytes,
				spillTextIfLarge: spillMod.spillTextIfLarge,
			};
		})();
	}
	return cachedGuardsPromise;
}

const DURATION_PATTERN = "^[0-9]+(?:\\.[0-9]+)?(?:ms|s|m|h)$";

const thenRunSchema = Type.Optional(
	Type.Object(
		{
			command: Type.String({
				description: "Validation shell command to run immediately after the edit/write succeeds",
			}),
			timeout: Type.Optional(
				Type.String({
					pattern: DURATION_PATTERN,
					description: 'Unit-bearing foreground timeout such as "30s" or "2m" (max 2m; defaults to 2m)',
				}),
			),
		},
		{
			description:
				"Optional follow-up shell command (e.g. test/typecheck) executed immediately if the file mutation succeeds. " +
				"Subject to the same 2m foreground cap, parallelism guard, and output spilling as bash.",
		},
	),
);

const editWithThenRunSchema = Type.Object({
	path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
	edits: Type.Array(
		Type.Object({
			oldText: Type.String({ description: "Exact text to find and replace" }),
			newText: Type.String({ description: "Replacement text" }),
		}),
		{ description: "List of exact replacements to apply" },
	),
	then_run: thenRunSchema,
});

const writeWithThenRunSchema = Type.Object({
	path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
	content: Type.String({ description: "Content to write to the file" }),
	then_run: thenRunSchema,
});

export interface ThenRunSpec {
	command: string;
	timeout?: string;
}

export interface ActionFusionDeps {
	runParallelGuard?: (command: string, cwd: string) => Promise<string | undefined>;
	runBash?: (
		toolCallId: string,
		command: string,
		timeoutSeconds: number,
		cwd: string,
		signal: AbortSignal | undefined,
		ctx: unknown,
	) => Promise<{ text: string; isError: boolean }>;
	spillThresholdBytes?: () => number | undefined;
	spillDir?: string;
}

const fileQueues = new Map<string, Promise<unknown>>();

export async function withFileQueue<T>(canonicalPath: string, fn: () => Promise<T>): Promise<T> {
	const prev = fileQueues.get(canonicalPath) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const next = prev.catch(() => {}).then(() => gate);
	fileQueues.set(canonicalPath, next);
	await prev.catch(() => {});
	try {
		return await fn();
	} finally {
		release();
		if (fileQueues.get(canonicalPath) === next) {
			fileQueues.delete(canonicalPath);
		}
	}
}

async function resolveCanonicalPath(targetPath: string, cwd: string): Promise<string> {
	const abs = path.isAbsolute(targetPath) ? path.normalize(targetPath) : path.resolve(cwd, targetPath);
	try {
		return await realpath(abs);
	} catch {
		return abs;
	}
}

async function sha256File(filePath: string): Promise<string | undefined> {
	try {
		const data = await readFile(filePath);
		return createHash("sha256").update(data).digest("hex");
	} catch {
		return undefined;
	}
}

function isActionFusionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const v = (env.PI_ACTION_FUSION ?? "").trim().toLowerCase();
	return !(v === "off" || v === "0" || v === "false");
}

function extractText(content: Array<{ type: string; text?: string }>): string {
	return content
		.filter((b) => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text as string)
		.join("\n");
}

async function defaultRunBash(
	toolCallId: string,
	command: string,
	timeoutSeconds: number,
	cwd: string,
	signal: AbortSignal | undefined,
	ctx: unknown,
): Promise<{ text: string; isError: boolean }> {
	const bashTool = createBashToolDefinition(cwd);
	try {
		const res = await bashTool.execute(
			`${toolCallId}:then_run`,
			{ command, timeout: timeoutSeconds },
			signal,
			undefined,
			ctx as Parameters<typeof bashTool.execute>[4],
		);
		return { text: extractText(res.content), isError: false };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { text: message, isError: true };
	}
}

export async function executeGuardedThenRun(
	thenRun: ThenRunSpec,
	options: {
		toolCallId: string;
		cwd: string;
		targetPath: string;
		expectedHash: string | undefined;
		signal: AbortSignal | undefined;
		ctx: unknown;
		deps?: ActionFusionDeps;
	},
): Promise<{ status: "succeeded" | "failed" | "blocked" | "skipped"; text: string }> {
	const command = typeof thenRun.command === "string" ? thenRun.command.trim() : "";
	if (!command) {
		return { status: "skipped", text: "[then_run:skipped] empty command" };
	}

	// Verify target file was not externally modified between mutation and validation command.
	if (options.expectedHash !== undefined) {
		const currentHash = await sha256File(options.targetPath);
		if (currentHash !== options.expectedHash) {
			return {
				status: "skipped",
				text: "[then_run:skipped] target file changed on disk before command started; re-read before validating.",
			};
		}
	}

	const guards = await loadSiblingGuards();

	// 1. Enforce bash-duration unit-bearing timeout & 2m foreground cap.
	let timeoutSeconds: number;
	try {
		timeoutSeconds = guards.foregroundTimeout(thenRun.timeout);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { status: "blocked", text: `[then_run:blocked] ${msg}` };
	}

	// 2. Enforce local-parallelism-guard before spawning any shell command.
	const parallelGuard = options.deps?.runParallelGuard ?? guards.runGuard;
	let blockedReason: string | undefined;
	try {
		blockedReason = await parallelGuard(command, options.cwd);
	} catch {
		blockedReason = undefined;
	}
	if (blockedReason) {
		return {
			status: "blocked",
			text: `[then_run:blocked] ${blockedReason}`,
		};
	}

	// 3. Run bash command.
	const runBash = options.deps?.runBash ?? defaultRunBash;
	const res = await runBash(options.toolCallId, command, timeoutSeconds, options.cwd, options.signal, options.ctx);

	// 4. Spill >16 KB output via output-spill.
	let outputText = res.text;
	const threshold = options.deps?.spillThresholdBytes
		? options.deps.spillThresholdBytes()
		: guards.resolveThresholdBytes();
	if (threshold !== undefined && outputText.length > 0) {
		const spilled = guards.spillTextIfLarge(outputText, `${options.toolCallId}-then-run`, {
			thresholdBytes: threshold,
			spillDir: options.deps?.spillDir,
		});
		if (spilled) {
			outputText = spilled.summary;
		}
	}

	// 5. Append grep-r-guard advisory warnings if applicable.
	const antipatterns = guards.detectShellAntipatterns(command);
	const warnings = antipatterns.length > 0 ? `\n${antipatterns.map(guards.warningMessage).join("\n")}` : "";

	const status = res.isError ? "failed" : "succeeded";
	const header = `[then_run:${status}] $ ${command}`;
	const body = outputText ? `${header}\n${outputText}${warnings}` : `${header}${warnings}`;
	return { status, text: body };
}

export function registerActionFusion(pi: ExtensionAPI, deps?: ActionFusionDeps) {
	const baseEdit = createEditToolDefinition(process.cwd());
	const baseWrite = createWriteToolDefinition(process.cwd());

	const editTool = defineTool({
		name: "edit",
		label: "edit",
		description:
			`${baseEdit.description} Optionally pass \`then_run\` to run a follow-up validation command ` +
			`(e.g. test/typecheck) in the same turn once the edit succeeds.`,
		promptSnippet: baseEdit.promptSnippet,
		promptGuidelines: [
			...(baseEdit.promptGuidelines ?? []),
			"When an edit will be immediately followed by a single validation command (test, typecheck, lint), pass `then_run: { command, timeout? }` to fuse them into one turn.",
		],
		parameters: editWithThenRunSchema,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const cwd = ctx.cwd || process.cwd();
			const canonical = await resolveCanonicalPath(params.path, cwd);
			return withFileQueue(canonical, async () => {
				const impl = createEditToolDefinition(cwd);
				const editResult = await impl.execute(
					toolCallId,
					{ path: params.path, edits: params.edits },
					signal,
					onUpdate,
					ctx,
				);
				if (!params.then_run || !isActionFusionEnabled()) return editResult;
				const postPath = await resolveCanonicalPath(params.path, cwd);
				const expectedHash = await sha256File(postPath);
				const thenRes = await executeGuardedThenRun(params.then_run, {
					toolCallId,
					cwd,
					targetPath: postPath,
					expectedHash,
					signal,
					ctx,
					deps,
				});
				return {
					...editResult,
					content: [...editResult.content, { type: "text" as const, text: thenRes.text }],
				};
			});
		},
	});

	const writeTool = defineTool({
		name: "write",
		label: "write",
		description:
			`${baseWrite.description} Optionally pass \`then_run\` to run a follow-up validation command ` +
			`in the same turn once the write succeeds.`,
		promptSnippet: baseWrite.promptSnippet,
		promptGuidelines: [
			...(baseWrite.promptGuidelines ?? []),
			"When a write will be immediately followed by a single validation command, pass `then_run: { command, timeout? }` to fuse them into one turn.",
		],
		parameters: writeWithThenRunSchema,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const cwd = ctx.cwd || process.cwd();
			const canonical = await resolveCanonicalPath(params.path, cwd);
			return withFileQueue(canonical, async () => {
				const impl = createWriteToolDefinition(cwd);
				const writeResult = await impl.execute(
					toolCallId,
					{ path: params.path, content: params.content },
					signal,
					onUpdate,
					ctx,
				);
				if (!params.then_run || !isActionFusionEnabled()) return writeResult;
				const postPath = await resolveCanonicalPath(params.path, cwd);
				const expectedHash = await sha256File(postPath);
				const thenRes = await executeGuardedThenRun(params.then_run, {
					toolCallId,
					cwd,
					targetPath: postPath,
					expectedHash,
					signal,
					ctx,
					deps,
				});
				return {
					...writeResult,
					content: [...writeResult.content, { type: "text" as const, text: thenRes.text }],
				};
			});
		},
	});

	pi.registerTool(editTool);
	pi.registerTool(writeTool);
}

export default function actionFusion(pi: ExtensionAPI) {
	registerActionFusion(pi);
}
