import assert from "node:assert/strict";
import test from "node:test";
import { registerOutputSpill } from "../extensions/output-spill.ts";

let run;
registerOutputSpill({ on(name, fn) { if (name === "tool_result") run = fn; } }, { thresholdBytes: 16384 });
const ctx = { model: { provider: "gb10-deepseek" } };
const lines = Array.from({ length: 950 }, (_, i) => `${i + 1} ${"界".repeat(12)}`);
lines[500] = "export async function inspect() {";
lines[600] = "## Follow-up";
const text = lines.join("\n");
const input = { path: "demo.ts" };
const event = { toolName: "read", input, content: [{ type: "text", text }] };

test("preview preserves complete UTF-8 lines and exactly one continuation", () => {
	for (const e of [event, {
		...event, content: [{ type: "text", text: text + "\n\n[Use offset=951 to continue.]" }],
		details: { truncation: { truncated: true, content: text } },
	}]) {
		const result = run(e, ctx);
		const preview = result.content[0].text;
		const [head] = preview.split("\n\n[Preview:");
		assert.ok(Buffer.byteLength(head) <= 10240 && head.length > 0);
		const offsets = [...preview.matchAll(/offset=(\d+)/g)];
		assert.equal(offsets.length, 1);
		assert.equal([head, ...lines.slice(Number(offsets[0][1]) - 1)].join("\n"), text);
		assert.match(preview, /501 inspect · 601 Follow-up/);
		assert.deepEqual(result.details, {});
	}
});

test("ranges, instructions, errors, images and other providers keep original content", () => {
	for (const change of [{ offset: 1 }, { offset: 251 }, { limit: 500 }, { path: "sub/AGENTS.md" }, { path: "SKILL.md" }]) {
		const result = run({ ...event, input: { ...input, ...change } }, ctx);
		assert.equal(result?.content[0].text ?? text, text);
	}
	assert.equal(run({ ...event, isError: true }, ctx), undefined);
	assert.equal(run({ ...event, content: [...event.content, { type: "image" }] }, ctx), undefined);
	assert.equal(run(event, { model: { provider: "fireworks" } }).content[0].text, text);
	for (const value of ["small", "x".repeat(32000), "\0" + text]) {
		const result = run({ ...event, content: [{ type: "text", text: value }] }, ctx);
		assert.equal(result?.content[0].text ?? value, value);
	}
});
