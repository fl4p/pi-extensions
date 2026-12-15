import assert from "node:assert/strict";
import test from "node:test";
import bashDurationExtension, { FOREGROUND_MAX_SECONDS, foregroundTimeout, parseDurationSeconds } from "../extensions/bash-duration.ts";

function createTool() {
	let tool;
	bashDurationExtension({
		registerTool(value) {
			tool = value;
		},
	});
	return tool;
}

function createCtx() {
	return {
		cwd: process.cwd(),
		sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined },
		model: undefined,
		thinkingLevel: undefined,
	};
}

test("bash override requires explicit duration strings and delegates execution", async () => {
	const tool = createTool();
	assert.equal(tool.parameters.properties.timeout.type, "string");
	await assert.rejects(tool.execute("invalid", { command: "true", timeout: 180 }, undefined, undefined, createCtx()), /explicit duration/);
	const result = await tool.execute("valid", { command: "printf ok", timeout: "1s" }, undefined, undefined, createCtx());
	assert.equal(result.content[0].text, "ok");
});

test("foreground bash is capped at 2 minutes and routes longer jobs to bash_background", async () => {
	assert.equal(FOREGROUND_MAX_SECONDS, 120);
	assert.equal(foregroundTimeout(undefined), 120);
	assert.equal(foregroundTimeout("2m"), 120);
	assert.equal(parseDurationSeconds("25h"), 25 * 60 * 60);
	assert.throws(() => foregroundTimeout("121s"), /2-minute foreground limit[\s\S]*bash_background/);
	assert.throws(() => foregroundTimeout("3m"), /bash_background/);
	assert.throws(() => foregroundTimeout("25h"), /2-minute foreground limit[\s\S]*bash_background/);

	const tool = createTool();
	await assert.rejects(
		tool.execute("long", { command: "printf should-not-run", timeout: "3m" }, undefined, undefined, createCtx()),
		/bash_background/,
	);
	const result = await tool.execute("omitted", { command: "printf ok" }, undefined, undefined, createCtx());
	assert.equal(result.content[0].text, "ok");
});

test("hitting the foreground timeout points at bash_background", async () => {
	const tool = createTool();
	await assert.rejects(
		tool.execute("timed-out", { command: "sleep 1", timeout: "50ms" }, undefined, undefined, createCtx()),
		/Command timed out after[\s\S]*bash_background/,
	);
});
