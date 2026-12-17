import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
	DEFAULT_MIDDLE_ERROR_BYTES,
	cleanupExpiredSpills,
	extractMiddleErrorSnippets,
	registerOutputSpill,
	resolveThresholdBytes,
	spillTextIfLarge,
} from "../extensions/output-spill.ts";

function makeLines(count, prefix = "line") {
	return Array.from({ length: count }, (_, i) => `${prefix}-${String(i + 1).padStart(5, "0")}: ${"x".repeat(60)}`).join("\n");
}

function registerHandlers(options) {
	const handlers = {};
	registerOutputSpill(
		{
			on(event, fn) {
				handlers[event] = fn;
			},
		},
		options,
	);
	return handlers;
}

test("leaves small outputs untouched and spills oversized bash/grep/fetch_content outputs with full fidelity", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-spill-test-"));
	try {
		const { tool_result } = registerHandlers({ spillDir: dir, thresholdBytes: 8 * 1024 });

		// Small output: untouched
		assert.equal(
			tool_result({
				toolName: "bash",
				toolCallId: "small-1",
				content: [{ type: "text", text: "ok\n" }],
				isError: false,
			}),
			undefined,
		);

		// Oversized bash output: spilled to disk, head + tail + path returned
		const big = makeLines(400); // ~30 KB
		const res = tool_result({
			toolName: "bash",
			toolCallId: "big/call:1",
			content: [{ type: "text", text: big }],
			isError: false,
		});
		assert.ok(res);
		assert.equal(res.content.length, 1);
		const summary = res.content[0].text;
		assert.ok(Buffer.byteLength(summary, "utf8") < 6 * 1024, "summary should stay bounded");
		assert.match(summary, /line-00001:/);
		assert.match(summary, /line-00400:/);
		assert.match(summary, /\[output-spill\]/);

		const match = /Full output saved to:\n  ([^\n]+)/.exec(summary);
		assert.ok(match, "spill path missing");
		const savedPath = match[1];
		assert.equal(await readFile(savedPath, "utf8"), big);
		const mode = (await stat(savedPath)).mode & 0o777;
		assert.equal(mode, 0o600);

		// Also covers grep and fetch_content, and preserves non-text blocks
		const imgBlock = { type: "image", data: "abc", mimeType: "image/png" };
		const grepRes = tool_result({
			toolName: "grep",
			toolCallId: "grep-1",
			content: [{ type: "text", text: big }, imgBlock],
			isError: false,
		});
		assert.equal(grepRes.content.length, 2);
		assert.deepEqual(grepRes.content[1], imgBlock);

		assert.ok(
			tool_result({
				toolName: "fetch_content",
				toolCallId: "fetch-1",
				content: [{ type: "text", text: big }],
				isError: false,
			}),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("never spills read tool, but appends a 1-line advisory note on large whole-file reads", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-spill-read-"));
	try {
		const { tool_result } = registerHandlers({ spillDir: dir, thresholdBytes: 4 * 1024, readWarnBytes: 8 * 1024 });
		const big = makeLines(300); // ~22 KB

		// Whole-file read > readWarnBytes: full content preserved + advisory note appended
		const wholeRes = tool_result({
			toolName: "read",
			toolCallId: "read-1",
			input: { path: "big.ts" },
			content: [{ type: "text", text: big }],
			isError: false,
		});
		assert.ok(wholeRes);
		assert.equal(wholeRes.content.length, 2);
		assert.equal(wholeRes.content[0].text, big);
		assert.match(wholeRes.content[1].text, /whole-file `read` returned/);
		assert.match(wholeRes.content[1].text, /offset, limit/);

		// Ranged read (with offset or limit): no warning
		assert.equal(
			tool_result({
				toolName: "read",
				toolCallId: "read-2",
				input: { path: "big.ts", offset: 1, limit: 300 },
				content: [{ type: "text", text: big }],
				isError: false,
			}),
			undefined,
		);

		// Small whole-file read: no warning
		assert.equal(
			tool_result({
				toolName: "read",
				toolCallId: "read-3",
				input: { path: "small.ts" },
				content: [{ type: "text", text: "short file\n" }],
				isError: false,
			}),
			undefined,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("monotonicity & UTF-8 safety: growing outputs stay bounded and never corrupt multi-byte characters", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-spill-mono-"));
	try {
		for (const lines of [300, 1500, 5000]) {
			const big = makeLines(lines, "λ日本語");
			const spilled = spillTextIfLarge(big, `mono-${lines}`, { spillDir: dir, thresholdBytes: 8 * 1024 });
			assert.ok(spilled, `expected spill for ${lines} lines`);
			assert.ok(Buffer.byteLength(spilled.summary, "utf8") < 6 * 1024);
			assert.ok(!spilled.summary.includes("\uFFFD"), "must not split UTF-8 codepoints");
			assert.equal(await readFile(spilled.spillPath, "utf8"), big);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("fail-safe: unwritable spill directory preserves original output instead of losing data", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-spill-fail-"));
	const blockingFile = join(dir, "not-a-dir");
	await writeFile(blockingFile, "block");
	try {
		const { tool_result } = registerHandlers({ spillDir: blockingFile, thresholdBytes: 4 * 1024 });
		const big = makeLines(200);
		assert.equal(
			tool_result({
				toolName: "bash",
				toolCallId: "fail-1",
				content: [{ type: "text", text: big }],
				isError: false,
			}),
			undefined,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("cleanupExpiredSpills deletes only expired .txt files and env config parses cleanly", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-spill-clean-"));
	try {
		const oldFile = join(dir, "old.txt");
		const freshFile = join(dir, "fresh.txt");
		await writeFile(oldFile, "old");
		await writeFile(freshFile, "fresh");
		const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
		await utimes(oldFile, twoDaysAgo, twoDaysAgo);

		const removed = cleanupExpiredSpills(dir, 24 * 60 * 60 * 1000);
		assert.equal(removed, 1);
		assert.equal(await readFile(freshFile, "utf8"), "fresh");
		await assert.rejects(readFile(oldFile, "utf8"));

		assert.equal(resolveThresholdBytes({ PI_OUTPUT_SPILL: "off" }), undefined);
		assert.equal(resolveThresholdBytes({ PI_OUTPUT_SPILL_BYTES: "32768" }), 32768);
		assert.equal(resolveThresholdBytes({ PI_OUTPUT_SPILL_BYTES: "100" }), 16 * 1024);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("loads cleanly through an external symlink (pi install path)", async () => {
	const { loadExtensions } = await import(
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js"
	);
	const dir = await mkdtemp(join(tmpdir(), "pi-output-spill-load-"));
	try {
		const installed = join(dir, "output-spill.ts");
		await symlink(fileURLToPath(new URL("../extensions/output-spill.ts", import.meta.url)), installed);
		const result = await loadExtensions([installed], dir);
		assert.deepEqual(result.errors, []);
		assert.equal(result.extensions.length, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("extracts buried middle error verbatim with accurate 1-based line numbers while preserving full spill and audit notice", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-spill-middle-err-"));
	try {
		const lines = Array.from(
			{ length: 560 },
			(_, i) => `log-${String(i + 1).padStart(4, "0")}: ${"ok ".repeat(22)}`,
		);
		lines[278] = "running test_payment_settlement";
		lines[279] = "AssertionError: expected balance 100 to equal 95 (tx=abc123)";
		lines[280] = "  at settle (src/ledger.ts:42:11)";
		lines[281] = "  at runSuite (src/runner.ts:88:5)";
		const fullText = lines.join("\n");

		const spilled = spillTextIfLarge(fullText, "middle-err-1", {
			spillDir: dir,
			thresholdBytes: 16 * 1024,
		});
		assert.ok(spilled);
		assert.equal(await readFile(spilled.spillPath, "utf8"), fullText);

		const { summary } = spilled;
		// Compatible with harness-audit/collect.py notice parser
		assert.match(
			summary,
			/\[output-spill\]\s+Omitted\s+~[0-9.]+\s*(?:B|KB|MB)\s+\(~?\d+\s+lines\)\s+of\s+([0-9.]+)\s*(B|KB|MB)/,
		);
		assert.match(
			summary,
			/\[output-spill\] Error excerpts from omitted middle \(1 match\(es\), showing 1\):/,
		);
		assert.ok(summary.includes("L279: running test_payment_settlement"));
		assert.ok(summary.includes("L280: AssertionError: expected balance 100 to equal 95 (tx=abc123)"));
		assert.ok(summary.includes("L281:   at settle (src/ledger.ts:42:11)"));
		assert.ok(summary.includes("L282:   at runSuite (src/runner.ts:88:5)"));

		// Placed right after [output-spill] notice and before tail
		const noticeIdx = summary.indexOf("[output-spill] Omitted");
		const excerptIdx = summary.indexOf("[output-spill] Error excerpts from omitted middle");
		const tailIdx = summary.indexOf("log-0560:");
		assert.ok(noticeIdx >= 0 && excerptIdx > noticeIdx && tailIdx > excerptIdx);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("omits error-excerpt block on clean logs, benign zero-error lines, or middleErrorBytes <= 0", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-spill-clean-mid-"));
	try {
		const lines = Array.from(
			{ length: 450 },
			(_, i) => `step-${String(i + 1).padStart(4, "0")}: ${"a".repeat(60)}`,
		);
		lines[200] = "Summary: 0 errors, 0 failed, 128 passed";
		lines[205] = "lint status: errors: 0, error_count=0, fail_count=0";
		lines[210] = "tsc --no-error-truncation --NO-ERROR-TRUNCATION completed without error (exit code 0)";
		lines[215] = "INFO: no errors detected in 42 modules; PASS: 10, FAIL: 0, 0 FAIL";
		const benignText = lines.join("\n");

		const spilled = spillTextIfLarge(benignText, "clean-1", {
			spillDir: dir,
			thresholdBytes: 16 * 1024,
		});
		assert.ok(spilled);
		assert.ok(!spilled.summary.includes("Error excerpts from omitted middle"));

		// Disabled via middleErrorBytes: 0 even with a real error in the middle
		lines[220] = "ERROR: real failure in middle";
		const withErr = lines.join("\n");
		const disabled = spillTextIfLarge(withErr, "disabled-1", {
			spillDir: dir,
			thresholdBytes: 16 * 1024,
			middleErrorBytes: 0,
		});
		assert.ok(disabled);
		assert.ok(!disabled.summary.includes("Error excerpts from omitted middle"));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("does not duplicate errors already visible in head or tail", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-spill-no-dup-"));
	try {
		const lines = Array.from(
			{ length: 450 },
			(_, i) => `info-${String(i + 1).padStart(4, "0")}: ${"b".repeat(60)}`,
		);
		lines[2] = "ERROR: startup warning in head";
		lines[447] = "FATAL: shutdown failure in tail";
		const text = lines.join("\n");

		const spilled = spillTextIfLarge(text, "nodup-1", {
			spillDir: dir,
			thresholdBytes: 16 * 1024,
		});
		assert.ok(spilled);
		assert.ok(spilled.summary.includes("ERROR: startup warning in head"));
		assert.ok(spilled.summary.includes("FATAL: shutdown failure in tail"));
		assert.ok(!spilled.summary.includes("Error excerpts from omitted middle"));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("adversarial 5000-line all-error UTF-8 log and super-long error line stay strictly bounded and valid UTF-8", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-spill-adv-"));
	try {
		const lines = Array.from(
			{ length: 5000 },
			(_, i) => `ERROR 日本語🚀-${String(i + 1).padStart(4, "0")}: ${"λ界🔥".repeat(12)}`,
		);
		// Include a super-long multi-byte error line inside the omitted middle
		lines[2500] = `FATAL: ${"日本語🚀".repeat(500)}`;
		const big = lines.join("\n");

		const spilled = spillTextIfLarge(big, "adv-1", {
			spillDir: dir,
			thresholdBytes: 16 * 1024,
		});
		assert.ok(spilled);
		assert.ok(
			Buffer.byteLength(spilled.summary, "utf8") < 8 * 1024,
			`summary too large: ${Buffer.byteLength(spilled.summary, "utf8")} bytes`,
		);
		assert.ok(!spilled.summary.includes("\uFFFD"), "must not split UTF-8 codepoints");
		assert.match(spilled.summary, /\[output-spill\] Error excerpts from omitted middle \(\d+ match\(es\), showing \d+\):/);
		assert.equal(await readFile(spilled.spillPath, "utf8"), big);

		// Direct unit check on extractMiddleErrorSnippets budget enforcement
		const head = lines.slice(0, 10).join("\n");
		const tail = lines.slice(-10).join("\n");
		const extracted = extractMiddleErrorSnippets(big, head, tail, DEFAULT_MIDDLE_ERROR_BYTES);
		assert.ok(extracted);
		assert.ok(
			Buffer.byteLength(extracted.block, "utf8") <= DEFAULT_MIDDLE_ERROR_BYTES,
			`middle block exceeded cap: ${Buffer.byteLength(extracted.block, "utf8")} > ${DEFAULT_MIDDLE_ERROR_BYTES}`,
		);
		assert.ok(!extracted.block.includes("\uFFFD"), "middle block must be valid UTF-8");
		assert.equal(extracted.totalMatches, 4980);
		assert.ok(extracted.shownMatches > 0 && extracted.shownMatches < extracted.totalMatches);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("extracts multiple non-overlapping error anchors with gap marker", () => {
	const lines = Array.from({ length: 100 }, (_, i) => `line-${i + 1}: normal output`);
	lines[29] = "src/app.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.";
	lines[69] = "Command failed with exit code 1";
	const text = lines.join("\n");
	const head = lines.slice(0, 10).join("\n");
	const tail = lines.slice(-10).join("\n");

	const extracted = extractMiddleErrorSnippets(text, head, tail);
	assert.ok(extracted);
	assert.equal(extracted.totalMatches, 2);
	assert.equal(extracted.shownMatches, 2);
	assert.ok(extracted.block.includes("L30: src/app.ts(10,5): error TS2322:"));
	assert.ok(extracted.block.includes("\n...\n"));
	assert.ok(extracted.block.includes("L70: Command failed with exit code 1"));
});

test("review regressions: no dangling context-only window, small budget still shows first match, CRLF, and 4KB threshold bound", async () => {
	// 1. Dangling context-only last window must be dropped cleanly
	const lines = Array.from({ length: 120 }, (_, i) => `ok-${i + 1}: ${"z".repeat(45)}`);
	lines[20] = "ERROR: first failure in middle";
	lines[35] = "ERROR: second failure in middle";
	lines[50] = "ERROR: third failure in middle";
	lines[65] = "ERROR: fourth failure in middle";
	lines[74] = `benign-context-before-fifth: ${"q".repeat(260)}`;
	lines[75] = "ERROR: fifth failure in middle";
	const text = lines.join("\n");
	const head = lines.slice(0, 10).join("\n");
	const tail = lines.slice(-10).join("\n");

	const extracted = extractMiddleErrorSnippets(text, head, tail, DEFAULT_MIDDLE_ERROR_BYTES);
	assert.ok(extracted);
	if (!extracted.block.includes("L76: ERROR: fifth failure")) {
		assert.ok(!extracted.block.includes("L75: benign-context-before-fifth"), "must not emit orphan CONTEXT_BEFORE line");
	}
	assert.ok(!extracted.block.trimEnd().endsWith("..."), "must not end with dangling gap marker");

	// 2. Small budget where CONTEXT_BEFORE would starve the first match still surfaces the match line
	const smallBudgetLines = Array.from({ length: 40 }, (_, i) => `pad-${i + 1}`);
	smallBudgetLines[19] = `long-before-context: ${"c".repeat(280)}`;
	smallBudgetLines[20] = "ERROR: must still appear under tight budget";
	const tight = extractMiddleErrorSnippets(
		smallBudgetLines.join("\n"),
		smallBudgetLines.slice(0, 5).join("\n"),
		smallBudgetLines.slice(-5).join("\n"),
		260,
	);
	assert.ok(tight);
	assert.equal(tight.shownMatches, 1);
	assert.ok(tight.block.includes("L21: ERROR: must still appear"));

	// 3. CRLF lines strip trailing \r in excerpt while preserving exact line numbers
	const crlfLines = Array.from({ length: 40 }, (_, i) => `row-${i + 1}`);
	crlfLines[19] = "FATAL: crlf boom";
	const crlfOut = extractMiddleErrorSnippets(
		crlfLines.join("\r\n"),
		crlfLines.slice(0, 5).join("\r\n"),
		crlfLines.slice(-5).join("\r\n"),
	);
	assert.ok(crlfOut);
	assert.ok(crlfOut.block.includes("L20: FATAL: crlf boom"));
	assert.ok(!crlfOut.block.includes("\r"));

	// 3b. Pytest custom *Error / *Exception lines (e.g. "E   emc.schema.SchemaError: ...")
	const pytestLines = Array.from({ length: 40 }, (_, i) => `row-${i + 1}`);
	pytestLines[19] = "E   emc.schema.SchemaError: invalid port impedance";
	const pytestOut = extractMiddleErrorSnippets(
		pytestLines.join("\n"),
		pytestLines.slice(0, 5).join("\n"),
		pytestLines.slice(-5).join("\n"),
	);
	assert.ok(pytestOut);
	assert.ok(pytestOut.block.includes("L20: E   emc.schema.SchemaError: invalid port impedance"));

	// 4. Low threshold (4096 B) clamps middleErrorBytes so summary stays smaller than totalBytes
	const dir = await mkdtemp(join(tmpdir(), "pi-spill-4k-"));
	try {
		const errLines = Array.from({ length: 90 }, (_, i) => `ERROR line-${String(i + 1).padStart(3, "0")}: ${"e".repeat(32)}`);
		const raw = errLines.join("\n");
		const totalBytes = Buffer.byteLength(raw, "utf8");
		assert.ok(totalBytes > 4096 && totalBytes < 5000);
		const spilled = spillTextIfLarge(raw, "low-thresh", { spillDir: dir, thresholdBytes: 4096 });
		assert.ok(spilled);
		assert.ok(
			Buffer.byteLength(spilled.summary, "utf8") < totalBytes,
			`summary (${Buffer.byteLength(spilled.summary, "utf8")}) must be < totalBytes (${totalBytes})`,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("extractMiddleErrorSnippets keeps early file:line:column error and late pytest NameError within budget", () => {
	const lines = Array.from(
		{ length: 700 },
		(_, i) => `log-${String(i + 1).padStart(4, "0")}: ${"ok ".repeat(16)}`,
	);
	lines[24] = "src/app.ts:12:5: error: Property 'foo' does not exist on type 'Bar'.";
	lines[25] = "  at render (src/app.tsx:80:3)";
	for (let i = 30; i < 600; i++) {
		lines[i] = `ERROR: repeated failure ${i + 1}`;
	}
	lines[610] = "E   NameError: name 'missing_symbol' is not defined";
	lines[611] = "tests/test_app.py:42: in test_something";

	const text = lines.join("\n");
	const head = lines.slice(0, 10).join("\n");
	const tail = lines.slice(-10).join("\n");

	const extracted = extractMiddleErrorSnippets(text, head, tail, DEFAULT_MIDDLE_ERROR_BYTES);
	assert.ok(extracted);
	assert.ok(
		Buffer.byteLength(extracted.block, "utf8") <= DEFAULT_MIDDLE_ERROR_BYTES,
		`middle block exceeded cap: ${Buffer.byteLength(extracted.block, "utf8")} > ${DEFAULT_MIDDLE_ERROR_BYTES}`,
	);
	assert.ok(extracted.totalMatches >= 572, `expected at least 572 matches, got ${extracted.totalMatches}`);
	assert.ok(extracted.block.includes("L25: src/app.ts:12:5: error:"), "missing early file:line:column error");
	assert.ok(extracted.block.includes("L611: E   NameError:"), "missing late pytest NameError");
});

test("extractMiddleErrorSnippets ignores source raise/except/pytest.raises and ok FAIL names", () => {
	const nonErrorLines = [
		"        raise ValueError(\"invalid input\")",
		"    except ValueError as exc:",
		"    except Exception:",
		"    with pytest.raises(ValueError):",
		"ok 1 - FAIL names are not failures",
		"ok 2 - test_ok_FAIL_name",
	];

	for (const nonErrorLine of nonErrorLines) {
		const lines = Array.from({ length: 80 }, (_, i) => `line-${i + 1}: ${"x".repeat(40)}`);
		lines[39] = nonErrorLine;
		const text = lines.join("\n");
		const head = lines.slice(0, 10).join("\n");
		const tail = lines.slice(-10).join("\n");

		assert.equal(
			extractMiddleErrorSnippets(text, head, tail, DEFAULT_MIDDLE_ERROR_BYTES),
			undefined,
			`unexpected excerpt for non-error line: ${nonErrorLine}`,
		);
	}
});

test("tool_result keeps one diagnostic on success and makes room for long messages on failure", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-spill-status-"));
	try {
		const { tool_result } = registerHandlers({ spillDir: dir });
		const compiler = "src/foo.c:30:4: fatal error: " + "x".repeat(390);
		const exception = "E   NameError: missing variable";
		const output = [makeLines(200), "FAILED: build", compiler, makeLines(10), exception, makeLines(200)].join("\n");
		for (const isError of [false, true]) {
			const result = await tool_result({
				toolName: "bash", toolCallId: "status", isError, content: [{ type: "text", text: output }],
			});
			const summary = result.content[0].text;
			assert.ok(summary.includes("L202: src/foo.c:30:4: fatal error:"));
			assert.equal(summary.includes(compiler), isError);
			assert.equal(summary.includes(exception), isError);
			assert.equal(summary.includes("FAILED: build"), isError);
			if (!isError) assert.equal(summary.match(/^L\d+: /gm).length, 1);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("repeated diagnostics already visible at the edges leave room for a new message", () => {
	const head = "E   ValueError: already visible";
	const tail = "done";
	const repeated = Array(500).fill("\x1b[31m" + head + "\x1b[0m");
	const text = [head, ...repeated, tail].join("\n");
	assert.equal(extractMiddleErrorSnippets(text, head, tail), undefined);
	const novel = "E   NameError: missing variable";
	const mixed = [head, ...repeated, novel, tail].join("\n");
	assert.ok(extractMiddleErrorSnippets(mixed, head, tail)?.block.includes(novel));
});

test("uses remaining space for long diagnostics", () => {
	const lines = [
		"f1.c:1:1: error: " + "a".repeat(480),
		"E   NameError: " + "b".repeat(480),
		"", "", "", "",
		"f2.c:2:2: error: " + "c".repeat(440),
	];
	const result = extractMiddleErrorSnippets(lines.join("\n"), "", "");
	assert.ok(result.block.includes("L7: f2.c:2:2: error: "));
	assert.ok(Buffer.byteLength(result.block) <= DEFAULT_MIDDLE_ERROR_BYTES);
});

test("recognizes failed pytest node IDs on Windows", () => {
	const id = String.raw`C:\work\tests\test_x.py::test_y FAILED`;
	assert.ok(extractMiddleErrorSnippets(id, "", "")?.block.includes(id));
});
