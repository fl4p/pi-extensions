/**
 * action-fusion — fuse `edit`/`write` with an optional follow-up `then_run` validation command.
 *
 * When running inside Pi 1.10+ (`ctx.executeTool` available), `then_run` delegates to
 * `ctx.executeTool("bash", ...)` so tool allowlists/exclusions, `kb-push`, `bash-duration`,
 * `local-parallelism-guard`, `grep-r-guard`, and `output-spill` all run through Pi's native
 * tool pipeline without duplicating guards. When `ctx.executeTool` is unavailable (unit tests
 * or older Pi), it falls back to the local sibling-guard + `createBashToolDefinition` path.
 *
 * Disable with `PI_ACTION_FUSION=off` (leaves Pi's built-in `edit`/`write` untouched).
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createWriteToolDefinition,
	defineTool,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";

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
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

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
	edits: Type.Optional(
		Type.Array(
			Type.Object({
				oldText: Type.String({ description: "Exact text to find and replace" }),
				newText: Type.String({ description: "Replacement text" }),
			}),
			{ description: "List of exact replacements to apply" },
		),
	),
	oldText: Type.Optional(Type.String({ description: "Legacy single-edit exact text to find and replace" })),
	newText: Type.Optional(Type.String({ description: "Legacy single-edit replacement text" })),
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

interface SingleEdit {
	oldText: string;
	newText: string;
}

function isSingleEditInput(value: unknown): value is SingleEdit {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const edit = value as Record<string, unknown>;
	return typeof edit.oldText === "string" && typeof edit.newText === "string";
}

export function prepareEditArguments<T>(input: T): T {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return input;
	}
	const args: Record<string, unknown> = { ...(input as Record<string, unknown>) };
	// Some models send `edits` as a JSON string or a single edit object instead of an array.
	if (typeof args.edits === "string") {
		try {
			const parsed = JSON.parse(args.edits);
			if (Array.isArray(parsed)) {
				args.edits = parsed;
			} else if (isSingleEditInput(parsed)) {
				args.edits = [parsed];
			}
		} catch {
			// Leave malformed JSON string as-is for schema validation.
		}
	} else if (isSingleEditInput(args.edits)) {
		args.edits = [args.edits];
	}
	if (typeof args.oldText !== "string" || typeof args.newText !== "string") {
		return args as T;
	}
	const edits = Array.isArray(args.edits) ? [...args.edits] : [];
	edits.push({ oldText: args.oldText, newText: args.newText });
	const { oldText: _oldText, newText: _newText, ...rest } = args;
	return { ...rest, edits } as T;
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

function normalizePathInput(input: string, stripAtPrefix: boolean): string {
	let normalized = input.replace(UNICODE_SPACES, " ");
	if (stripAtPrefix && normalized.startsWith("@")) {
		normalized = normalized.slice(1);
	}
	const home = homedir();
	if (normalized === "~") {
		return home;
	}
	if (normalized.startsWith("~/")) {
		return path.join(home, normalized.slice(2));
	}
	if (/^file:\/\//.test(normalized)) {
		return fileURLToPath(normalized);
	}
	return normalized;
}

export async function resolveCanonicalPath(targetPath: string, cwd: string): Promise<string> {
	const normalizedTarget = normalizePathInput(targetPath, true);
	const normalizedCwd = normalizePathInput(cwd, false);
	const abs = path.isAbsolute(normalizedTarget)
		? path.resolve(normalizedTarget)
		: path.resolve(normalizedCwd, normalizedTarget);
	try {
		return await realpath(abs);
	} catch {
		// Walk up ancestors so nonexistent files under symlinked dirs (e.g. /var -> /private/var)
		// resolve to the same canonical path as existing siblings.
		const tail: string[] = [];
		let current = abs;
		while (true) {
			const parent = path.dirname(current);
			if (parent === current) {
				return abs;
			}
			tail.unshift(path.basename(current));
			current = parent;
			try {
				const realParent = await realpath(current);
				return path.join(realParent, ...tail);
			} catch {
				// Keep walking up.
			}
		}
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

function extractText(content: Array<{ type: string; text?: string }> | undefined): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text as string)
		.join("\n");
}

async function verifyExpectedHash(
	targetPath: string,
	expectedHash: string | undefined,
): Promise<{ status: "skipped"; text: string } | undefined> {
	if (expectedHash === undefined) return undefined;
	const currentHash = await sha256File(targetPath);
	if (currentHash === undefined || currentHash !== expectedHash) {
		return {
			status: "skipped",
			text: "[then_run:skipped] target file changed on disk before command started; re-read before validating.",
		};
	}
	return undefined;
}

type ExecuteToolOutcome = {
	toolCall?: unknown;
	result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
	content?: Array<{ type: string; text?: string }>;
	isError?: boolean;
	durationMs?: number;
};

type ExecuteToolFn = (
	name: string,
	args: unknown,
	options?: { signal?: AbortSignal },
) => Promise<ExecuteToolOutcome>;

type ToolContextLike = {
	executeTool?: ExecuteToolFn;
	tools?: ReadonlyArray<{
		name?: string;
		parameters?: { properties?: { timeout?: { type?: string } } };
	}>;
};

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
		const isError = Boolean((res as { isError?: boolean }).isError);
		return { text: extractText(res.content), isError };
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

	const toolCtx = options.ctx as ToolContextLike | undefined;
	if (!options.deps?.runBash && typeof toolCtx?.executeTool === "function") {
		const bashDecl = Array.isArray(toolCtx.tools)
			? toolCtx.tools.find((t) => t?.name === "bash")
			: undefined;
		const bashExpectsNumericTimeout = bashDecl?.parameters?.properties?.timeout?.type === "number";
		let timeoutArg: string | number = thenRun.timeout ?? "2m";
		if (bashExpectsNumericTimeout) {
			const guards = await loadSiblingGuards();
			try {
				timeoutArg = guards.foregroundTimeout(thenRun.timeout);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return { status: "blocked", text: `[then_run:blocked] ${msg}` };
			}
		}

		// Run SHA-256 unchanged check right before executing then_run.
		const hashSkip = await verifyExpectedHash(options.targetPath, options.expectedHash);
		if (hashSkip) return hashSkip;

		let outcome: ExecuteToolOutcome;
		try {
			outcome = await toolCtx.executeTool(
				"bash",
				{ command, timeout: timeoutArg },
				options.signal ? { signal: options.signal } : undefined,
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return { status: "blocked", text: `[then_run:blocked] ${msg}` };
		}

		const content = outcome?.result?.content ?? outcome?.content;
		const outputText = extractText(content);
		const isError = Boolean(outcome?.isError || outcome?.result?.isError);
		const didNotRun = Boolean(outcome && "toolCall" in outcome && outcome.durationMs === undefined);
		const looksBlocked =
			didNotRun ||
			/^Tool bash not found\b/i.test(outputText) ||
			/^Tool execution was blocked\b/i.test(outputText);
		if (isError && looksBlocked) {
			return { status: "blocked", text: `[then_run:blocked] ${outputText || "bash tool blocked"}` };
		}
		const status = isError ? "failed" : "succeeded";
		const header = `[then_run:${status}] $ ${command}`;
		const body = outputText ? `${header}\n${outputText}` : header;
		return { status, text: body };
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

	// 3. Verify target file was not externally modified right before running bash.
	const hashSkip = await verifyExpectedHash(options.targetPath, options.expectedHash);
	if (hashSkip) return hashSkip;

	// 4. Run bash command.
	const runBash = options.deps?.runBash ?? defaultRunBash;
	let res: { text: string; isError: boolean };
	try {
		res = await runBash(options.toolCallId, command, timeoutSeconds, options.cwd, options.signal, options.ctx);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		res = { text: msg, isError: true };
	}

	// 5. Build full then_run body (including echoed command) and spill if over threshold.
	const status = res.isError ? "failed" : "succeeded";
	const header = `[then_run:${status}] $ ${command}`;
	let body = res.text ? `${header}\n${res.text}` : header;
	const threshold = options.deps?.spillThresholdBytes
		? options.deps.spillThresholdBytes()
		: guards.resolveThresholdBytes();
	if (threshold !== undefined && body.length > 0) {
		const spilled = guards.spillTextIfLarge(body, `${options.toolCallId}-then-run`, {
			thresholdBytes: threshold,
			spillDir: options.deps?.spillDir,
		});
		if (spilled) {
			body = `[then_run:${status}]\n${spilled.summary}`;
		}
	}

	// 6. Append grep-r-guard advisory warnings if applicable.
	const antipatterns = guards.detectShellAntipatterns(command);
	const warnings = antipatterns.length > 0 ? `\n${antipatterns.map(guards.warningMessage).join("\n")}` : "";

	return { status, text: `${body}${warnings}` };
}

function extractThenRunTexts(content: Array<{ type: string; text?: string }> | undefined): string[] {
	if (!Array.isArray(content)) return [];
	return content
		.filter(
			(b): b is { type: "text"; text: string } =>
				b.type === "text" && typeof b.text === "string" && b.text.startsWith("[then_run:"),
		)
		.map((b) => b.text);
}

function formatThenRunForTui(
	text: string,
	theme: { fg: (color: "error" | "warning" | "success" | "muted" | "toolOutput", s: string) => string },
	expanded: boolean,
): string {
	const lines = text.split("\n");
	const header = lines[0] ?? "";
	const rest = lines.slice(1);
	const isErrorOrBlocked = header.startsWith("[then_run:failed]") || header.startsWith("[then_run:blocked]");
	const isSkipped = header.startsWith("[then_run:skipped]");
	const headerColor = isErrorOrBlocked ? "error" : isSkipped ? "warning" : "success";
	const coloredHeader = theme.fg(headerColor, header);
	if (rest.length === 0) return coloredHeader;
	const maxLines = expanded ? rest.length : 20;
	const shown = rest.slice(0, maxLines);
	const remaining = rest.length - shown.length;
	const bodyColor = isErrorOrBlocked ? "error" : "toolOutput";
	const coloredBody = shown.map((line) => theme.fg(bodyColor, line)).join("\n");
	const suffix = remaining > 0 ? `\n${theme.fg("muted", `... (${remaining} more lines)`)}` : "";
	return `${coloredHeader}\n${coloredBody}${suffix}`;
}

export function registerActionFusion(pi: ExtensionAPI, deps?: ActionFusionDeps) {
	if (!isActionFusionEnabled()) return;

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
		renderShell: baseEdit.renderShell,
		prepareArguments: (args) => prepareEditArguments(args) as Static<typeof editWithThenRunSchema>,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const normalized = prepareEditArguments(params);
			const edits = normalized.edits;
			if (!Array.isArray(edits) || edits.length === 0) {
				throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
			}
			const cwd = ctx.cwd || process.cwd();
			const canonical = await resolveCanonicalPath(normalized.path, cwd);
			return withFileQueue(canonical, async () => {
				const impl = createEditToolDefinition(cwd);
				const editResult = await impl.execute(
					toolCallId,
					{ path: normalized.path, edits },
					signal,
					onUpdate,
					ctx,
				);
				if (!normalized.then_run || !isActionFusionEnabled()) return editResult;
				const postPath = await resolveCanonicalPath(normalized.path, cwd);
				const expectedHash = await sha256File(postPath);
				if (expectedHash === undefined) {
					return {
						...editResult,
						content: [
							...editResult.content,
							{
								type: "text" as const,
								text: "[then_run:skipped] target file could not be read after edit to verify integrity.",
							},
						],
					};
				}
				const thenRes = await executeGuardedThenRun(normalized.then_run, {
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
		renderCall(args, theme, context) {
			if (baseEdit.renderCall) {
				return baseEdit.renderCall(
					prepareEditArguments(args) as Parameters<NonNullable<typeof baseEdit.renderCall>>[0],
					theme,
					context as Parameters<NonNullable<typeof baseEdit.renderCall>>[2],
				);
			}
			const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
			text.setText(`${theme.fg("toolTitle", theme.bold("edit"))} ${args.path ?? ""}`);
			return text;
		},
		renderResult(result, options, theme, context) {
			const thenRunTexts = extractThenRunTexts(result.content);
			const baseComponent = baseEdit.renderResult?.(
				result as Parameters<NonNullable<typeof baseEdit.renderResult>>[0],
				options,
				theme,
				{ ...context, lastComponent: undefined } as Parameters<NonNullable<typeof baseEdit.renderResult>>[3],
			);
			if (thenRunTexts.length === 0 && baseComponent) {
				return baseComponent;
			}
			const container = context.lastComponent instanceof Container ? context.lastComponent : new Container();
			container.clear();
			if (baseComponent) {
				container.addChild(baseComponent);
			}
			const padX = (context as { outputPad?: number }).outputPad ?? 0;
			for (const thenText of thenRunTexts) {
				container.addChild(new Spacer(1));
				container.addChild(new Text(formatThenRunForTui(thenText, theme, Boolean(options.expanded)), padX, 0));
			}
			return container;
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
				if (expectedHash === undefined) {
					return {
						...writeResult,
						content: [
							...writeResult.content,
							{
								type: "text" as const,
								text: "[then_run:skipped] target file could not be read after write to verify integrity.",
							},
						],
					};
				}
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
		renderCall(args, theme, context) {
			if (baseWrite.renderCall) {
				return baseWrite.renderCall(
					args as Parameters<NonNullable<typeof baseWrite.renderCall>>[0],
					theme,
					context as Parameters<NonNullable<typeof baseWrite.renderCall>>[2],
				);
			}
			const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
			text.setText(`${theme.fg("toolTitle", theme.bold("write"))} ${args.path ?? ""}`);
			return text;
		},
		renderResult(result, options, theme, context) {
			const thenRunTexts = extractThenRunTexts(result.content);
			const baseComponent = baseWrite.renderResult?.(
				result as Parameters<NonNullable<typeof baseWrite.renderResult>>[0],
				options,
				theme,
				{ ...context, lastComponent: undefined } as Parameters<NonNullable<typeof baseWrite.renderResult>>[3],
			);
			if (thenRunTexts.length === 0 && baseComponent) {
				return baseComponent;
			}
			const container = context.lastComponent instanceof Container ? context.lastComponent : new Container();
			container.clear();
			if (baseComponent) {
				container.addChild(baseComponent);
			}
			const padX = (context as { outputPad?: number }).outputPad ?? 0;
			for (const thenText of thenRunTexts) {
				container.addChild(new Spacer(1));
				container.addChild(new Text(formatThenRunForTui(thenText, theme, Boolean(options.expanded)), padX, 0));
			}
			return container;
		},
	});

	pi.registerTool(editTool);
	pi.registerTool(writeTool);
}

export default function actionFusion(pi: ExtensionAPI) {
	registerActionFusion(pi);
}
