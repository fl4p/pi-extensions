import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
	cleanupExpiredSpills,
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
