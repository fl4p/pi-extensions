import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { executeGuardedThenRun, registerActionFusion } from "../extensions/action-fusion.ts";

function createTools(deps) {
	const tools = {};
	registerActionFusion(
		{
			registerTool(tool) {
				tools[tool.name] = tool;
			},
		},
		deps,
	);
	return tools;
}

function createCtx(cwd) {
	return {
		cwd,
		sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined },
		model: undefined,
		thinkingLevel: undefined,
	};
}

test("edit + then_run fuses edit and validation in one call and skips then_run if edit fails", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-af-edit-"));
	try {
		const file = join(dir, "a.txt");
		await writeFile(file, "value = 1\n");
		let bashRan = 0;
		const { edit } = createTools({
			runParallelGuard: async () => undefined,
			runBash: async (_id, cmd) => {
				bashRan++;
				return { text: `ran: ${cmd}`, isError: false };
			},
		});

		const ok = await edit.execute(
			"e1",
			{
				path: "a.txt",
				edits: [{ oldText: "value = 1", newText: "value = 2" }],
				then_run: { command: "echo ok", timeout: "10s" },
			},
			undefined,
			undefined,
			createCtx(dir),
		);
		assert.equal(await readFile(file, "utf8"), "value = 2\n");
		assert.equal(bashRan, 1);
		assert.match(ok.content[ok.content.length - 1].text, /\[then_run:succeeded\]/);

		// Failed edit must NOT run then_run
		await assert.rejects(
			edit.execute(
				"e2",
				{
					path: "a.txt",
					edits: [{ oldText: "nonexistent", newText: "x" }],
					then_run: { command: "echo should-not-run" },
				},
				undefined,
				undefined,
				createCtx(dir),
			),
		);
		assert.equal(bashRan, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("then_run enforces bash-duration (2m cap & unit-bearing timeout) and local-parallelism-guard", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-af-guards-"));
	try {
		const file = join(dir, "b.txt");
		await writeFile(file, "hi\n");
		let bashRan = 0;
		const { write } = createTools({
			runParallelGuard: async (cmd) => (cmd.includes("pytest -n 8") ? "blocked: too many workers" : undefined),
			runBash: async () => {
				bashRan++;
				return { text: "ok", isError: false };
			},
		});

		// Bare number or >2m timeout is blocked without running bash (file write still succeeded)
		const overCap = await write.execute(
			"w1",
			{ path: "b.txt", content: "v2\n", then_run: { command: "pytest", timeout: "5m" } },
			undefined,
			undefined,
			createCtx(dir),
		);
		assert.equal(await readFile(file, "utf8"), "v2\n");
		assert.equal(bashRan, 0);
		assert.match(overCap.content[overCap.content.length - 1].text, /\[then_run:blocked\][\s\S]*bash_background/);

		// local-parallelism-guard blocks wide parallel command
		const blocked = await write.execute(
			"w2",
			{ path: "b.txt", content: "v3\n", then_run: { command: "pytest -n 8" } },
			undefined,
			undefined,
			createCtx(dir),
		);
		assert.equal(bashRan, 0);
		assert.match(blocked.content[blocked.content.length - 1].text, /\[then_run:blocked\] blocked: too many workers/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("then_run routes through output-spill (>16 KB) and grep-r-guard warnings", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-af-spill-"));
	const spillDir = join(dir, "spills");
	try {
		const file = join(dir, "c.txt");
		await writeFile(file, "hello\n");
		const bigOut = Array.from({ length: 400 }, (_, i) => `line-${i}: ${"x".repeat(60)}`).join("\n");
		const res = await executeGuardedThenRun(
			{ command: "grep -rn foo .", timeout: "30s" },
			{
				toolCallId: "t1",
				cwd: dir,
				targetPath: file,
				expectedHash: undefined,
				signal: undefined,
				ctx: createCtx(dir),
				deps: {
					runParallelGuard: async () => undefined,
					runBash: async () => ({ text: bigOut, isError: false }),
					spillThresholdBytes: () => 8 * 1024,
					spillDir,
				},
			},
		);
		assert.equal(res.status, "succeeded");
		assert.match(res.text, /\[output-spill\]/);
		assert.match(res.text, /\[grep-r-guard\] Warning:/);
		assert.ok(Buffer.byteLength(res.text, "utf8") < 7 * 1024);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("then_run skips if target file SHA-256 changed externally before command starts", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-af-sha-"));
	try {
		const file = join(dir, "d.txt");
		await writeFile(file, "changed-content\n");
		const res = await executeGuardedThenRun(
			{ command: "echo test" },
			{
				toolCallId: "t2",
				cwd: dir,
				targetPath: file,
				expectedHash: "0".repeat(64),
				signal: undefined,
				ctx: createCtx(dir),
				deps: {
					runParallelGuard: async () => undefined,
					runBash: async () => {
						throw new Error("should not run");
					},
				},
			},
		);
		assert.equal(res.status, "skipped");
		assert.match(res.text, /\[then_run:skipped\]/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("loads cleanly through an external symlink (pi install path)", async () => {
	const { loadExtensions } = await import(
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js"
	);
	const dir = await mkdtemp(join(tmpdir(), "pi-af-load-"));
	try {
		const installed = join(dir, "action-fusion.ts");
		await symlink(fileURLToPath(new URL("../extensions/action-fusion.ts", import.meta.url)), installed);
		const result = await loadExtensions([installed], dir);
		assert.deepEqual(result.errors, []);
		assert.equal(result.extensions.length, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
