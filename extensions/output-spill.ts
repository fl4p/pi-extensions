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
const CONTEXT_BEFORE = 1;
const CONTEXT_AFTER = 2;

const BENIGN_ERROR_PHRASE_RE =
	/(?:^|(?<=\s))--no-error[\w-]*|\b(?:0\s+(?:errors?|fails?|failed|failures?)|(?:errors?|fails?|failed|failures?|error_count|fail_count)\s*[:=]\s*0\b|(?:no|without)\s+errors?\b)/gi;

const ERROR_ANCHOR_CS_RE =
	/Traceback \(most recent call last\):|\b(?:Assertion|Syntax|Type|Reference|Runtime|Value|Key|Import|ModuleNotFound)Error\b|\bFAILED\b|\bFAIL(?=\s|:)|\bPANIC\b|\bpanic:|\bFATAL\b|\bfatal:|\bERROR\b|\berror\[E\d+\]|\berror TS\d+|\bSegmentation fault\b|\bnpm ERR!|\bCaused by:|\bException:/;

const ERROR_ANCHOR_CI_RE = /\bexit code [1-9]\d*\b/i;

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

function isErrorAnchorLine(line: string): boolean {
	BENIGN_ERROR_PHRASE_RE.lastIndex = 0;
	const candidate = BENIGN_ERROR_PHRASE_RE.test(line)
		? line.replace(BENIGN_ERROR_PHRASE_RE, " ")
		: line;
	return ERROR_ANCHOR_CS_RE.test(candidate) || ERROR_ANCHOR_CI_RE.test(candidate);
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
): MiddleErrorExtraction | undefined {
	if (maxBytes <= 0 || text.length === 0) return undefined;

	const lines = text.split("\n");
	const middleStart = head.length === 0 ? 0 : countLines(head);
	const middleEnd = tail.length === 0 ? lines.length : lines.length - countLines(tail);
	if (middleStart >= middleEnd) return undefined;

	// Upper bound on lines we could ever fit in maxBytes (each line needs at least "L1: \n" ~ 5 bytes).
	const maxCandidateLines = Math.max(8, Math.ceil(maxBytes / 4));
	const windows: Array<{ start: number; end: number }> = [];
	const matchedIndices = new Set<number>();
	let totalMatches = 0;
	let budgetedLines = 0;

	for (let i = middleStart; i < middleEnd; i++) {
		const rawLine = lines[i];
		const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (!isErrorAnchorLine(cleanLine)) continue;

		totalMatches++;
		if (budgetedLines >= maxCandidateLines) continue;

		matchedIndices.add(i);
		const winStart = Math.max(middleStart, i - CONTEXT_BEFORE);
		const winEnd = Math.min(middleEnd - 1, i + CONTEXT_AFTER);
		const prev = windows[windows.length - 1];
		if (prev && winStart <= prev.end + 1) {
			const added = Math.max(0, winEnd - prev.end);
			prev.end = Math.max(prev.end, winEnd);
			budgetedLines += added;
		} else {
			windows.push({ start: winStart, end: winEnd });
			budgetedLines += winEnd - winStart + 1;
		}
	}

	if (totalMatches === 0 || windows.length === 0) return undefined;

	const maxHeader = `[output-spill] Error excerpts from omitted middle (${totalMatches} match(es), showing ${totalMatches}):`;
	const maxHeaderBytes = Buffer.byteLength(maxHeader, "utf8");
	let remainingBytes = maxBytes - maxHeaderBytes;
	if (remainingBytes <= 0) return undefined;

	const outLines: string[] = [];
	let shownMatches = 0;
	let shownLines = 0;
	let keptBytes = 0;

	const formatWindow = (startIdx: number, endIdx: number, budget: number) => {
		const winOut: string[] = [];
		let winRemaining = budget;
		let winMatches = 0;
		let winKeptBytes = 0;
		let truncated = false;

		for (let i = startIdx; i <= endIdx; i++) {
			const rawLine = lines[i];
			const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
			const prefix = `L${i + 1}: `;
			const prefixBytes = Buffer.byteLength(prefix, "utf8");
			const newlineBytes = 1; // "\n" joining header/previous line to this line
			const availForContent = winRemaining - newlineBytes - prefixBytes;
			if (availForContent < 0 || (cleanLine.length > 0 && availForContent < 8)) {
				truncated = true;
				break;
			}

			const lineCap = Math.min(MAX_EXCERPT_LINE_BYTES, availForContent);
			const content = truncateUtf8WithEllipsis(cleanLine, lineCap);
			const formatted = `${prefix}${content}`;
			const formattedBytes = Buffer.byteLength(formatted, "utf8");

			winOut.push(formatted);
			winRemaining -= newlineBytes + formattedBytes;
			winKeptBytes += Buffer.byteLength(content, "utf8");
			if (matchedIndices.has(i)) winMatches++;
		}
		return { winOut, winRemaining, winMatches, winKeptBytes, truncated };
	};

	for (let w = 0; w < windows.length; w++) {
		const win = windows[w];
		const needsSep = outLines.length > 0;
		const sepCost = needsSep ? 4 : 0; // "\n..."
		if (needsSep && remainingBytes <= sepCost + 12) break;

		let attempt = formatWindow(win.start, win.end, remainingBytes - sepCost);
		if (attempt.winMatches === 0 && !needsSep) {
			// If a long CONTEXT_BEFORE line starved the very first match, retry from the match line itself.
			let firstMatch = -1;
			for (let i = win.start; i <= win.end; i++) {
				if (matchedIndices.has(i)) {
					firstMatch = i;
					break;
				}
			}
			if (firstMatch > win.start) {
				attempt = formatWindow(firstMatch, win.end, remainingBytes);
			}
		}

		// Never commit a partial window that contains zero error anchors (avoids dangling "..." + benign context).
		if (attempt.winMatches === 0) break;

		if (needsSep) outLines.push("...");
		outLines.push(...attempt.winOut);
		remainingBytes = attempt.winRemaining;
		shownMatches += attempt.winMatches;
		shownLines += attempt.winOut.length;
		keptBytes += attempt.winKeptBytes;

		if (attempt.truncated) break;
	}

	if (outLines.length === 0 || shownMatches === 0) return undefined;

	const header = `[output-spill] Error excerpts from omitted middle (${totalMatches} match(es), showing ${shownMatches}):`;
	const block = `${header}\n${outLines.join("\n")}`;

	return {
		block,
		totalMatches,
		shownMatches,
		shownLines,
		keptBytes,
	};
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
	const middleErrors = extractMiddleErrorSnippets(text, head, tail, middleErrorBytes);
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

export function registerOutputSpill(pi: ExtensionAPI, options: SpillOptions = {}) {
	pi.on("session_start", () => {
		cleanupExpiredSpills(options.spillDir ?? SPILL_DIR, DEFAULT_MAX_AGE_MS, options.now);
	});

	pi.on("tool_result", (event) => {
		try {
			const thresholdBytes = options.thresholdBytes ?? resolveThresholdBytes();
			if (thresholdBytes === undefined) return undefined;

			// Advisory-only warning for whole-file `read` > 20 KB (never truncates/spills `read`).
			if (event.toolName === "read") {
				const inp = event.input as Record<string, unknown> | undefined;
				if (inp && (inp.offset !== undefined || inp.limit !== undefined)) return undefined;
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
			const spilled = spillTextIfLarge(combined, event.toolCallId, { ...options, thresholdBytes });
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
