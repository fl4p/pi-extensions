/**
 * output-spill — spill oversized tool outputs to a private temp file instead of flooding context.
 *
 * Zero schema/prompt overhead: registers no tools and adds no system-prompt tokens.
 * On `tool_result` for `bash`, `bash_background`, `grep`, `fetch_content`, and `get_search_content`:
 *   - 98%+ of calls (below threshold, default 16 KB) return `undefined` immediately.
 *   - Above threshold, writes the full text to `/tmp/pi-output-spill/<id>.txt` (0700 dir, 0600 file)
 *     and returns head (~2 KB) + tail (~2 KB) + exact path (plus bounded error excerpts from the
 *     omitted middle when error/failure anchors are present) so the agent can inspect with `rg` or
 *     `read({ path, offset, limit })` if it actually needs more of the middle.
 *   - Never spills `read` (the agent asked for that file, and must be able to read spilled files).
 *   - If writing the spill file fails, returns `undefined` (preserves original output; never loses data).
 *
 * Configure with `PI_OUTPUT_SPILL=off` to disable or `PI_OUTPUT_SPILL_BYTES=20480` to tune threshold.
 */
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DEFAULT_THRESHOLD_BYTES = 16 * 1024;
export const DEFAULT_READ_WARN_BYTES = 20 * 1024;
export const DEFAULT_HEAD_BYTES = 2 * 1024;
export const DEFAULT_TAIL_BYTES = 2 * 1024;
export const DEFAULT_MIDDLE_ERROR_BYTES = 1536;
export const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SPILL_DIR = join(tmpdir(), "pi-output-spill");

export const SPILL_TOOLS = new Set([
	"bash",
	"bash_background",
	"grep",
	"fetch_content",
	"get_search_content",
]);

export interface SpillOptions {
	thresholdBytes?: number;
	readWarnBytes?: number;
	headBytes?: number;
	tailBytes?: number;
	middleErrorBytes?: number;
	isError?: boolean;
	spillDir?: string;
	now?: () => number;
}

export interface MiddleErrorExtraction {
	block: string;
	totalMatches: number;
	shownMatches: number;
	shownLines: number;
	keptBytes: number;
}

const MAX_EXCERPT_LINE_BYTES = 300;
const MAX_DIAGNOSTIC_BYTES = 512;
const PER_KIND = 4;
const PRIORITY = ["compiler", "exception", "fatal", "log", "status"] as const;
type DiagnosticKind = typeof PRIORITY[number];

// Prefer messages with a location or exception type over progress and status lines.
function normalizedLine(line: string) {
	return line.replace(/\x1b\[[0-9;]*m/g, "").trim();
}

function diagnosticKind(text: string, successful: boolean): DiagnosticKind | undefined {
	if (/^\S+:(?:\d+:){1,2} (?:fatal )?error:|^(?:.*?\(\d+,\d+\): )?error TS\d+:|^error\[E\d+\]:/.test(text)) return "compiler";
	if (/^(?:E +)?(?:[\w.]+(?:Error|Exception)|Error|Exception):\s+\S/.test(text)) return "exception";
	if (/^(?:fatal:|panic:|npm (?:ERR!|error) |Segmentation fault\b|Caused by:)/.test(text)) return "fatal";
	if (/^(?:ERROR|FATAL|PANIC)[: ]/.test(text) && !/^(?:ERROR|FATAL|PANIC)[: ]+0\b/.test(text)) return "log";
	if (successful) return;
	if (/^(?:FAIL(?:ED)?[ :]|(?=\S+::\S)\S+ +(?:FAILED|ERROR)\b|Traceback \(most recent call last\):|(?:Command failed with )?exit code [1-9]\d*\b)/.test(text)
		&& !/^FAIL(?:ED)?[: ]+0\b/.test(text)) return "status";
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function safeId(raw: string | undefined, now: () => number): string {
	const cleaned = (raw ?? "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80);
	const rand = Math.random().toString(36).slice(2, 8);
	return cleaned ? `${cleaned}-${rand}` : `spill-${now()}-${rand}`;
}

function sliceUtf8Head(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	// Walk back past any UTF-8 continuation bytes (10xxxxxx) so we never split a codepoint.
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
	const raw = buf.subarray(0, end).toString("utf8");
	const lastNl = raw.lastIndexOf("\n");
	return lastNl >= Math.floor(raw.length * 0.5) ? raw.slice(0, lastNl) : raw;
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let start = buf.length - maxBytes;
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
	const raw = buf.subarray(start).toString("utf8");
	const firstNl = raw.indexOf("\n");
	return firstNl >= 0 && firstNl <= Math.floor(raw.length * 0.5) ? raw.slice(firstNl + 1) : raw;
}

function truncateUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	// Walk back past any UTF-8 continuation bytes (10xxxxxx) so we never split a codepoint.
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
	return buf.subarray(0, end).toString("utf8");
}

function truncateUtf8WithEllipsis(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	if (maxBytes <= 3) return truncateUtf8(text, maxBytes);
	return `${truncateUtf8(text, maxBytes - 3)}...`;
}

/**
 * Scan the strictly omitted middle of `text` (lines strictly after `head` and strictly before `tail`)
 * for high-signal error/failure anchors and format bounded verbatim context windows with 1-based line numbers.
 */
export function extractMiddleErrorSnippets(
	text: string,
	head: string,
	tail: string,
	maxBytes: number = DEFAULT_MIDDLE_ERROR_BYTES,
	successful = false,
): MiddleErrorExtraction | undefined {
	if (maxBytes <= 0 || text.length === 0) return undefined;

	const lines = text.split("\n");
	const middleStart = head.length === 0 ? 0 : countLines(head);
	const middleEnd = tail.length === 0 ? lines.length : lines.length - countLines(tail);
	if (middleStart >= middleEnd) return undefined;

	// Bound candidates per family, so even very late exceptions survive a compiler flood.
	const groups = new Map<DiagnosticKind, number[]>();
	const seen = new Set([...head.split("\n"), ...tail.split("\n")].map(normalizedLine));
	let totalMatches = 0;
	for (let i = middleStart; i < middleEnd; i++) {
		const line = normalizedLine(lines[i]);
		const kind = diagnosticKind(line, successful);
		if (!kind) continue;
		totalMatches++;
		const group = groups.get(kind) ?? [];
		if (group.length >= PER_KIND || seen.has(line)) continue;
		seen.add(line);
		group.push(i);
		groups.set(kind, group);
	}
	if (!groups.size) return undefined;

	const header = (shown: number) =>
		`[output-spill] Error excerpts from omitted middle (${totalMatches} match(es), showing ${shown}):`;
	let remaining = maxBytes - Buffer.byteLength(header(totalMatches));
	const selected = new Map<number, string>();
	let keptBytes = 0;
	let shownMatches = 0;
	function include(i: number, limit = MAX_EXCERPT_LINE_BYTES) {
		if (i < middleStart || i >= middleEnd || selected.has(i)) return;
		const prefix = `L${i + 1}: `;
		// Reserve a possible gap for each further line, then render in source order.
		const overhead = (selected.size ? 5 : 1) + prefix.length;
		const raw = lines[i].replace(/\r$/, "");
		const cap = Math.min(limit, remaining - overhead);
		if (cap < 8 || (selected.size && Buffer.byteLength(raw) > cap && cap < MAX_EXCERPT_LINE_BYTES)) return;
		const content = truncateUtf8WithEllipsis(raw, cap);
		const bytes = Buffer.byteLength(content);
		selected.set(i, prefix + content);
		remaining -= overhead + bytes;
		keptBytes += bytes;
		if (diagnosticKind(normalizedLine(raw), successful)) shownMatches++;
	}

	// Spend the budget on distinct diagnostics before adding surrounding context.
	const rounds = successful ? 1 : PER_KIND;
	for (let round = 0; round < rounds; round++) {
		for (const kind of PRIORITY) {
			const i = groups.get(kind)?.[round];
			if (i === undefined) continue;
			const detailed = !successful && (kind === "compiler" || kind === "exception");
			include(i, detailed ? MAX_DIAGNOSTIC_BYTES : MAX_EXCERPT_LINE_BYTES);
			if (successful && selected.size) break;
		}
	}
	if (!shownMatches) return undefined;
	if (!successful) {
		for (const i of [...selected.keys()]) {
			include(i - 1);
			include(i + 1);
			if (selected.has(i + 1)) include(i + 2);
		}
	}
	const output = [header(shownMatches)];
	let previous: number | undefined;
	for (const i of [...selected.keys()].sort((a, b) => a - b)) {
		if (previous !== undefined && i > previous + 1) output.push("...");
		output.push(selected.get(i)!);
		previous = i;
	}
	return { block: output.join("\n"), totalMatches, shownMatches, shownLines: selected.size, keptBytes };
}

function countLines(text: string): number {
	if (text.length === 0) return 0;
	let lines = 1;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) lines++;
	}
	return lines;
}

export function resolveThresholdBytes(env: NodeJS.ProcessEnv = process.env): number | undefined {
	const flag = (env.PI_OUTPUT_SPILL ?? "").trim().toLowerCase();
	if (flag === "off" || flag === "0" || flag === "false") return undefined;
	const raw = env.PI_OUTPUT_SPILL_BYTES;
	if (raw !== undefined && raw.trim() !== "") {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed >= 4 * 1024) return Math.floor(parsed);
	}
	return DEFAULT_THRESHOLD_BYTES;
}

export function cleanupExpiredSpills(spillDir: string = SPILL_DIR, maxAgeMs: number = DEFAULT_MAX_AGE_MS, now: () => number = Date.now): number {
	let removed = 0;
	try {
		const cutoff = now() - maxAgeMs;
		for (const name of readdirSync(spillDir)) {
			if (!name.endsWith(".txt")) continue;
			const full = join(spillDir, name);
			try {
				if (statSync(full).mtimeMs < cutoff) {
					unlinkSync(full);
					removed++;
				}
			} catch {
				// ignore individual file errors
			}
		}
	} catch {
		// directory does not exist yet or unreadable
	}
	return removed;
}

export function spillTextIfLarge(
	text: string,
	toolCallId: string | undefined,
	options: SpillOptions = {},
): { summary: string; spillPath: string; totalBytes: number } | undefined {
	const thresholdBytes = options.thresholdBytes ?? DEFAULT_THRESHOLD_BYTES;
	// Fast path: UTF-8 is at most 4 bytes per UTF-16 code unit, so short strings skip Buffer allocation.
	if (text.length * 4 <= thresholdBytes) return undefined;
	const totalBytes = Buffer.byteLength(text, "utf8");
	if (totalBytes <= thresholdBytes) return undefined;

	const headBytes = Math.min(options.headBytes ?? DEFAULT_HEAD_BYTES, Math.floor(thresholdBytes / 3));
	const tailBytes = Math.min(options.tailBytes ?? DEFAULT_TAIL_BYTES, Math.floor(thresholdBytes / 3));
	const spillDir = options.spillDir ?? SPILL_DIR;
	const now = options.now ?? Date.now;
	const spillPath = join(spillDir, `${safeId(toolCallId, now)}.txt`);

	try {
		mkdirSync(spillDir, { recursive: true, mode: 0o700 });
		writeFileSync(spillPath, text, { encoding: "utf8", mode: 0o600 });
	} catch {
		// Never discard output if the spill file could not be written.
		return undefined;
	}

	const head = sliceUtf8Head(text, headBytes);
	const tail = sliceUtf8Tail(text, tailBytes);
	const middleErrorBytes = Math.min(
		options.middleErrorBytes ?? DEFAULT_MIDDLE_ERROR_BYTES,
		Math.max(0, Math.floor(thresholdBytes / 4)),
	);
	const middleErrors = extractMiddleErrorSnippets(text, head, tail, middleErrorBytes, options.isError === false);
	const totalLines = countLines(text);
	const keptBytes = Math.min(
		totalBytes,
		Buffer.byteLength(head, "utf8") + Buffer.byteLength(tail, "utf8") + (middleErrors?.keptBytes ?? 0),
	);
	const omittedBytes = Math.max(0, totalBytes - keptBytes);
	const omittedLines = Math.max(
		0,
		totalLines - countLines(head) - countLines(tail) - (middleErrors?.shownLines ?? 0),
	);

	const notice =
		`[output-spill] Omitted ~${formatBytes(omittedBytes)} (~${omittedLines} lines) of ` +
		`${formatBytes(totalBytes)} (${totalLines} lines). Full output saved to:\n` +
		`  ${spillPath}\n` +
		`Inspect with \`rg\` or \`read({ path: "${spillPath}", offset, limit })\`.`;

	const summary = middleErrors
		? `${head}\n\n${notice}\n\n${middleErrors.block}\n\n${tail}`
		: `${head}\n\n${notice}\n\n${tail}`;

	return {
		summary,
		spillPath,
		totalBytes,
	};
}

// Keep large, unqualified GB10 DeepSeek reads navigable without copying source to disk.
// Byte budgets are heuristics. Explicit ranges always use Pi's native limits.
function readPreview(path: string, text: string, details: unknown) {
	if (process.env.PI_READ_PREVIEW === "off" || /(?:^|\/)(?:AGENTS|SKILL|CLAUDE|GEMINI|SYSTEM|APPEND_SYSTEM)\.md$/i.test(path)) return;
	if (Buffer.byteLength(text) <= 24 * 1024 || text.includes("\0")) return;
	const truncation = (details as { truncation?: { truncated: boolean; content: string } } | undefined)?.truncation;
	const source = truncation?.truncated ? truncation.content : text;
	if (!source || !text.startsWith(source)) return;
	const lines = source.split("\n");
	let end = 0;
	let bytes = 0;
	for (const line of lines) {
		bytes += Buffer.byteLength(line) + 1;
		if (bytes > 10 * 1024) break;
		end++;
	}
	if (!end || end === lines.length) return;

	const outline: string[] = [];
	for (let i = end; i < lines.length && outline.length < 8; i++) {
		const match = lines[i].match(/^\s*(?:#{1,4}\s+(.{1,60})|(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|def|fn|func|interface|struct)\s+([\w$]{1,60}))/);
		if (match) outline.push(`${i + 1} ${match[1] ?? match[2]}`);
	}
	const index = outline.length ? `\nSelected headings and symbols by line: ${outline.join(" · ")}` : "";
	const note = `[Preview: lines 1-${end} only. Use offset=${end + 1} to continue, or rg and read with offset and limit.]`;
	return { content: [{ type: "text" as const, text: lines.slice(0, end).join("\n") + "\n\n" + note + index }], details: {} };
}

export function registerOutputSpill(pi: ExtensionAPI, options: SpillOptions = {}) {
	pi.on("session_start", () => {
		cleanupExpiredSpills(options.spillDir ?? SPILL_DIR, DEFAULT_MAX_AGE_MS, options.now);
	});

	pi.on("tool_result", (event, ctx) => {
		try {
			const thresholdBytes = options.thresholdBytes ?? resolveThresholdBytes();
			if (thresholdBytes === undefined) return undefined;

			// Preview GB10 DeepSeek whole-file reads, otherwise retain the advisory.
			if (event.toolName === "read") {
				const inp = event.input as Record<string, unknown> | undefined;
				if (inp && (inp.offset !== undefined || inp.limit !== undefined)) return undefined;
				if (ctx?.model?.provider === "gb10-deepseek") {
					if (event.isError || typeof inp?.path !== "string" || event.content.length !== 1
						|| event.content[0].type !== "text") return undefined;
					const preview = readPreview(inp.path, event.content[0].text, event.details);
					if (preview) return preview;
				}
				const readWarnBytes = options.readWarnBytes ?? DEFAULT_READ_WARN_BYTES;
				let totalChars = 0;
				const textBlocks: string[] = [];
				for (const block of event.content) {
					if (block.type === "text") {
						textBlocks.push(block.text);
						totalChars += block.text.length;
					}
				}
				if (textBlocks.length === 0 || totalChars * 4 <= readWarnBytes) return undefined;
				const combined = textBlocks.join("\n");
				const totalBytes = Buffer.byteLength(combined, "utf8");
				if (totalBytes <= readWarnBytes) return undefined;
				const totalLines = countLines(combined);
				const note =
					`[output-spill] Note: whole-file \`read\` returned ${formatBytes(totalBytes)} (${totalLines} lines) into context. ` +
					`For large files, prefer \`read({ path, offset, limit })\` or \`rg\` first.`;
				return {
					content: [...event.content, { type: "text" as const, text: note }],
				};
			}

			if (!SPILL_TOOLS.has(event.toolName)) return undefined;

			const textBlocks: string[] = [];
			const otherBlocks: typeof event.content = [];
			let totalChars = 0;
			for (const block of event.content) {
				if (block.type === "text") {
					textBlocks.push(block.text);
					totalChars += block.text.length;
				} else {
					otherBlocks.push(block);
				}
			}
			if (textBlocks.length === 0) return undefined;
			if (totalChars * 4 <= thresholdBytes) return undefined;

			const combined = textBlocks.join("\n");
			const spilled = spillTextIfLarge(combined, event.toolCallId, { ...options, thresholdBytes, isError: event.isError });
			if (!spilled) return undefined;

			return {
				content: [{ type: "text" as const, text: spilled.summary }, ...otherBlocks],
			};
		} catch {
			return undefined;
		}
	});
}

export default function outputSpill(pi: ExtensionAPI) {
	registerOutputSpill(pi);
}
