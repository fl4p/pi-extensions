import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import bashBackgroundExtension from "../extensions/bash-background.ts";

// Comfortably longer than the extension's PUMP_MS, so "nothing was dispatched"
// assertions are not just racing the pump.
const PUMP_SETTLE_MS = 900;

function createHarness(options = {}) {
	const tools = new Map();
	const handlers = new Map();
	const messages = [];
	const userMessages = [];
	// Number of upcoming triggerTurn sends that pi should reject. Models
	// sendCustomMessage() rejecting (e.g. the core "Agent is already processing a
	// prompt" guard): the send is fire-and-forget, so nothing throws at the call
	// site and no message events are emitted, but _runAgentPrompt's finally still
	// emits agent_settled.
	let rejectSends = options.rejectSends ?? 0;
	// When set, EVERY triggerTurn send is rejected the way the core active-run guard
	// rejects it (agent.js:226): a foreign run owns activeRun and does not release it,
	// so the false agent_settled from the rejected wrapper's finally never means the
	// next attempt can succeed. This is what turns a synchronous retry into a hot loop.
	const activeRunHeld = options.activeRunHeld ?? false;
	const sendTimes = [];

	const emit = async (name, event, ctx) => {
		for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
	};

	const eventListeners = new Map();
	const publishedEvents = [];
	const pi = {
		events: {
			on(channel, handler) {
				const entries = eventListeners.get(channel) ?? [];
				entries.push(handler);
				eventListeners.set(channel, entries);
			},
			emit(channel, data) {
				publishedEvents.push({ channel, data });
				for (const handler of eventListeners.get(channel) ?? []) handler(data);
			},
		},
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		on(name, handler) {
			const entries = handlers.get(name) ?? [];
			entries.push(handler);
			handlers.set(name, entries);
		},
		sendMessage(message, sendOptions) {
			messages.push(message.content);
			if (!sendOptions?.triggerTurn) return;
			sendTimes.push(Date.now());
			// Pi's runAgentLoop emits agent_start, then message_start/message_end for
			// every prompt message (custom ones included), before the provider call.
			// agent_settled is driven by the test, as pi drives it from the run's end.
			void (async () => {
				if (activeRunHeld || rejectSends > 0) {
					if (!activeRunHeld) rejectSends -= 1;
					await emit("agent_settled");
					return;
				}
				await emit("agent_start");
				await emit("message_start", { message });
				await emit("message_end", { message });
			})();
		},
		sendUserMessage(message) {
			userMessages.push(message);
		},
	};
	bashBackgroundExtension(pi, options.extension);
	return { tools, handlers, messages, userMessages, emit, sendTimes, publishedEvents, events: pi.events };
}

async function waitFor(predicate, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("Timed out waiting for condition");
}

function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function removeLog(path) {
	try {
		unlinkSync(path);
	} catch {}
}

async function stopAndWait(stop, result) {
	await stop.execute("stop", { id: result.details.id }, undefined, undefined, { cwd: process.cwd() });
	await waitFor(() => !isAlive(result.details.pid), 4000);
}

test("bash_background requires a timeout without rejecting ordinary arguments", async () => {
	const { tools } = createHarness();
	const background = tools.get("bash_background");
	assert.equal(background.parameters.properties.timeout.type, "string");
	assert.ok(background.parameters.required.includes("timeout"));

	const rejected = await background.execute(
		"watch",
		{ command: "watch date", timeout: "1s" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	assert.equal(rejected.details.error, true);

	for (const command of ["echo watch", "echo tail -f"]) {
		const result = await background.execute(
			"finite",
			{ command, timeout: "1s" },
			undefined,
			undefined,
			{ cwd: process.cwd() },
		);
		assert.ok(result.details.pid);
		removeLog(result.details.logpath);
	}
});

test("timeout keeps descendants supervised and cancels unnecessary escalation", async () => {
	const { tools, messages } = createHarness();
	const background = tools.get("bash_background");
	const list = tools.get("background_list");
	const dir = mkdtempSync(join(tmpdir(), "pi-bg-test-"));
	const pidFile = join(dir, "descendant.pid");
	const command = `nohup sh -c 'echo $$ > "${pidFile}"; sleep 10' >/dev/null 2>&1 &`;
	const signals = [];
	const originalKill = process.kill;
	process.kill = function (pid, signal) {
		if (typeof pid === "number" && pid < 0) signals.push(signal);
		return originalKill.call(process, pid, signal);
	};

	let result;
	try {
		result = await background.execute(
			"timeout",
			{ command, timeout: "300ms", description: "descendant-test" },
			undefined,
			undefined,
			{ cwd: process.cwd() },
		);
		assert.equal(statSync(result.details.logpath).mode & 0o777, 0o600);
		await waitFor(() => existsSync(pidFile));
		const descendantPid = Number(readFileSync(pidFile, "utf8").trim());
		await waitFor(() => messages.some((message) => message.includes("timed out after 300ms")), 4000);
		await waitFor(() => !isAlive(descendantPid));
		const live = await list.execute("list", {}, undefined, undefined, { cwd: process.cwd() });
		assert.deepEqual(live.details.jobs, []);
		await new Promise((resolve) => setTimeout(resolve, 2100));
		assert.deepEqual(signals, ["SIGTERM"]);
	} finally {
		process.kill = originalKill;
		if (result) removeLog(result.details.logpath);
	}
});

test("timeout escalates only while the original process-group leader is alive", async () => {
	const { tools, messages } = createHarness();
	const background = tools.get("bash_background");
	const signals = [];
	const originalKill = process.kill;
	process.kill = function (pid, signal) {
		if (typeof pid === "number" && pid < 0) signals.push(signal);
		return originalKill.call(process, pid, signal);
	};
	let result;
	try {
		result = await background.execute(
			"stubborn",
			{
				command: `node -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"`,
				timeout: "300ms",
				description: "stubborn",
			},
			undefined,
			undefined,
			{ cwd: process.cwd() },
		);
		await waitFor(() => messages.some((message) => message.includes("timed out after 300ms")), 4000);
		assert.deepEqual(signals.slice(0, 2), ["SIGTERM", "SIGKILL"]);
	} finally {
		process.kill = originalKill;
		if (result) removeLog(result.details.logpath);
	}
});

test("session shutdown immediately kills every supervised process group", async () => {
	const { tools, handlers } = createHarness();
	const monitor = tools.get("monitor");
	const signals = [];
	const originalKill = process.kill;
	process.kill = function (pid, signal) {
		if (typeof pid === "number" && pid < 0) signals.push(signal);
		return originalKill.call(process, pid, signal);
	};
	let result;
	try {
		result = await monitor.execute(
			"shutdown",
			{ command: `node -e "setInterval(() => {}, 1000)"`, description: "shutdown" },
			undefined,
			undefined,
			{ cwd: process.cwd() },
		);
		for (const handler of handlers.get("session_shutdown")) handler();
		assert.deepEqual(signals.slice(0, 2), ["SIGTERM", "SIGKILL"]);
	} finally {
		process.kill = originalKill;
		if (result) removeLog(result.details.logpath);
	}
});

test("monitor holds busy output locally and releases one batch after agent_settled", async () => {
	const { tools, handlers, messages } = createHarness();
	const monitor = tools.get("monitor");
	const stop = tools.get("background_stop");
	for (const handler of handlers.get("agent_start") ?? []) await handler();

	const result = await monitor.execute(
		"monitor",
		{
			command: `node -e "console.log('first'); console.log('second'); setInterval(() => {}, 1000)"`,
			description: "busy-batch",
		},
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		await waitFor(() => readFileSync(result.details.logpath, "utf8").includes("second"));
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(messages, []);

		for (const handler of handlers.get("agent_settled") ?? []) await handler();
		assert.equal(messages.length, 1);
		assert.match(messages[0], /first/);
		assert.match(messages[0], /second/);
	} finally {
		await stopAndWait(stop, result);
		removeLog(result.details.logpath);
	}
});

// The descriptor this process holds open on `path`, found by inode.
function openDescriptorOf(path) {
	const { dev, ino } = statSync(path);
	for (let fd = 0; fd < 1024; fd += 1) {
		try {
			const st = fstatSync(fd);
			if (st.dev === dev && st.ino === ino) return fd;
		} catch {}
	}
	return undefined;
}

test("background_stop closes the log once, so the exit cannot close a reused descriptor", async () => {
	// pi crashed with an uncaught `read EBADF` on a Pipe: background_stop closed the
	// job's log descriptor, a bash tool call running in parallel spawned a child whose
	// pipe took the freed number, and the killed job's exit closed that number again.
	const { tools } = createHarness();
	const monitor = tools.get("monitor");
	const stop = tools.get("background_stop");
	const result = await monitor.execute(
		"monitor",
		{ command: `node -e "setInterval(() => {}, 1000)"`, description: "fd-reuse" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	const scratchDir = mkdtempSync(join(tmpdir(), "bg-fd-"));
	let reused;
	try {
		const logfd = openDescriptorOf(result.details.logpath);
		assert.notEqual(logfd, undefined, "the monitor's log descriptor was not found");
		await stop.execute("stop", { id: result.details.id }, undefined, undefined, { cwd: process.cwd() });
		reused = openSync(join(scratchDir, "reused"), "w");
		// Without this, a lower descriptor freed elsewhere would take the slot and the
		// test would pass with the bug present.
		assert.equal(reused, logfd, "precondition: the scratch file must reuse the log's descriptor");
		await waitFor(() => !isAlive(result.details.pid), 4000);
		// The job's close handler runs after the process is gone; watch the reused
		// descriptor long enough for it to have run.
		const deadline = Date.now() + 1000;
		while (Date.now() < deadline) {
			assert.doesNotThrow(() => fstatSync(reused), "the job's exit closed a descriptor it no longer owned");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	} finally {
		if (reused !== undefined) {
			try {
				closeSync(reused);
			} catch {}
		}
		rmSync(scratchDir, { recursive: true, force: true });
		removeLog(result.details.logpath);
	}
});

test("no wake is dispatched anywhere inside a pre-prompt compaction, session_compact included", async () => {
	const { tools, emit, messages } = createHarness();
	const monitor = tools.get("monitor");
	const stop = tools.get("background_stop");
	// Pi's pre-prompt auto-compaction runs from inside prompt() (agent-session.js:865)
	// with _isAgentRunActive still false, so agent_start/agent_settled both say "idle".
	// input (:814) is the first extension-visible point of that call.
	await emit("input");
	await emit("session_before_compact");

	const result = await monitor.execute(
		"monitor",
		{
			command: `node -e "console.log('during-compaction'); setInterval(() => {}, 1000)"`,
			description: "compaction-window",
		},
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		await waitFor(() => readFileSync(result.details.logpath, "utf8").includes("during-compaction"));
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(messages, [], "no wake may be sent while compaction is in flight");

		// session_compact fires at agent-session.js:1677 — still inside prompt(), before
		// the original prompt reaches _runAgentPrompt at :919. Dispatching here would
		// start a competing run and reproduce "Agent is already processing a prompt".
		await emit("session_compact");
		await new Promise((resolve) => setTimeout(resolve, PUMP_SETTLE_MS));
		assert.deepEqual(messages, [], "session_compact still runs inside prompt(): must not dispatch");

		// The original prompt now runs. Only once it settles is a wake safe.
		await emit("agent_start");
		await new Promise((resolve) => setTimeout(resolve, PUMP_SETTLE_MS));
		assert.deepEqual(messages, [], "the prompt's own run is active");

		await emit("agent_settled");
		assert.equal(messages.length, 1);
		assert.match(messages[0], /during-compaction/);
	} finally {
		await stopAndWait(stop, result);
		removeLog(result.details.logpath);
	}
});

test("a terminal wake held during compaction is pumped out, not stranded", async () => {
	const { tools, emit, messages } = createHarness();
	const background = tools.get("bash_background");
	// A manual compaction while the session is idle: no input, and no agent_start or
	// agent_settled will follow. A finite job clears its flush interval in finish(),
	// so nothing but the pump can release its one terminal wake.
	await emit("session_before_compact");

	const result = await background.execute(
		"bash_background",
		{ command: `node -e "process.exit(3)"`, timeout: "30s", description: "stranded-exit" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		await new Promise((resolve) => setTimeout(resolve, 400));
		assert.deepEqual(messages, [], "the exit wake must be held while compacting");

		await emit("session_compact");
		// No further lifecycle event is emitted: only the pump can deliver this.
		await waitFor(() => messages.length === 1, 3000);
		assert.match(messages[0], /exited with code 3/);
	} finally {
		removeLog(result.details.logpath);
	}
});

test("a persistently rejected send backs off instead of spinning", async () => {
	// The core active-run guard keeps rejecting while a foreign run holds activeRun,
	// and each rejected wrapper emits a false agent_settled from its finally. Retrying
	// on that settlement synchronously spins at microtask speed and starves the owner.
	const { tools, sendTimes, messages } = createHarness({ activeRunHeld: true });
	const background = tools.get("bash_background");
	const result = await background.execute(
		"bash_background",
		{ command: `node -e "process.exit(5)"`, timeout: "30s", description: "spin-guard" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		await waitFor(() => sendTimes.length >= 1, 3000);
		await new Promise((resolve) => setTimeout(resolve, 2000));
		// Backoff is 500 ms doubling: within ~2 s of the first attempt only a handful
		// of retries are possible. A synchronous retry loop produces thousands.
		assert.ok(sendTimes.length <= 6, `expected a backed-off retry count, got ${sendTimes.length}`);
		assert.ok(messages.every((message) => /exited with code 5/.test(message)));

		// Gaps must grow, not stay flat.
		if (sendTimes.length >= 3) {
			const first = sendTimes[1] - sendTimes[0];
			const last = sendTimes[sendTimes.length - 1] - sendTimes[sendTimes.length - 2];
			assert.ok(last >= first, `expected widening backoff, got ${first}ms then ${last}ms`);
		}
	} finally {
		removeLog(result.details.logpath);
	}
});

test("an accepted send is never requeued, even if a foreign settle arrives first", async () => {
	const { tools, emit, messages } = createHarness();
	const background = tools.get("bash_background");
	const result = await background.execute(
		"bash_background",
		{ command: `node -e "process.exit(11)"`, timeout: "30s", description: "accepted-once" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		await waitFor(() => messages.length === 1, 3000);
		assert.match(messages[0], /exited with code 11/);
		// A settle for some other run, after ours was acknowledged. Nothing to resend.
		await emit("agent_settled");
		await new Promise((resolve) => setTimeout(resolve, PUMP_SETTLE_MS));
		assert.equal(messages.length, 1, "an acknowledged batch must not be resent");
	} finally {
		removeLog(result.details.logpath);
	}
});

test("a stale abandoned prompt gate does not collapse the gate for the next prompt", async () => {
	// Shortened so the orphan can actually go stale within a test.
	const { tools, emit, messages } = createHarness({ extension: { promptGateMaxMs: 1500 } });
	const background = tools.get("bash_background");
	// A prompt that never reaches a run — pi has preflight exits after `input`
	// (a handled input result, or missing model / expired auth) with no closing event.
	await emit("input");
	// Let it go well past its deadline. Its timestamp must not be inherited below.
	await new Promise((resolve) => setTimeout(resolve, 2000));
	// A new, legitimate prompt. Its gate must be timed from here, not from the
	// abandoned one, or a wake arriving now expires immediately and dispatches
	// inside prompt() — exactly what the gate exists to prevent. No compaction is
	// emitted here on purpose: `compacting` would hold the gate on its own and mask
	// whether promptPending was timed correctly.
	await emit("input");

	const result = await background.execute(
		"bash_background",
		{ command: `node -e "process.exit(13)"`, timeout: "30s", description: "stale-gate" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		await new Promise((resolve) => setTimeout(resolve, 700));
		assert.deepEqual(messages, [], "the second prompt's gate must still hold");

		// Its own deadline then expires, and the wake goes out.
		await waitFor(() => messages.length === 1, 3000);
		assert.match(messages[0], /exited with code 13/);
	} finally {
		removeLog(result.details.logpath);
	}
});

test("a rejected send is requeued and redelivered rather than dropped", async () => {
	const { tools, emit, messages } = createHarness({ rejectSends: 1 });
	const background = tools.get("bash_background");
	const result = await background.execute(
		"bash_background",
		{ command: `node -e "process.exit(7)"`, timeout: "30s", description: "rejected-send" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		// First dispatch is rejected: pi emits agent_settled with no message_end, so
		// the batch is never acknowledged. drainMonitorBatch has already destroyed the
		// job's copy, making the held batch the only one left.
		await waitFor(() => messages.length >= 1, 3000);
		assert.match(messages[0], /exited with code 7/);

		// The requeue happens on that agent_settled; the pump carries it out.
		await waitFor(() => messages.length === 2, 3000);
		assert.match(messages[1], /exited with code 7/, "the wake must survive a rejected send");
	} finally {
		removeLog(result.details.logpath);
	}
});

test("monitor completion waits for the active custom wake and does not repeat output", async () => {
	const { tools, handlers, messages, userMessages } = createHarness();
	const monitor = tools.get("monitor");
	const result = await monitor.execute(
		"monitor",
		{
			command: `node -e "console.log('first'); setTimeout(() => process.exit(0), 400)"`,
			description: "exit-during-wake",
		},
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		await waitFor(() => messages.length === 1);
		await waitFor(() => !isAlive(result.details.pid), 3000);
		assert.equal(messages.length, 1);
		assert.match(messages[0], /first/);
		assert.deepEqual(userMessages, []);

		for (const handler of handlers.get("agent_settled") ?? []) await handler();
		assert.equal(messages.length, 2);
		assert.doesNotMatch(messages[1], /first/);
		assert.match(messages[1], /exited with code 0/);
	} finally {
		removeLog(result.details.logpath);
	}
});

test("background_stop discards monitor output accumulated while the agent is busy", async () => {
	const { tools, handlers, messages } = createHarness();
	const monitor = tools.get("monitor");
	const stop = tools.get("background_stop");
	for (const handler of handlers.get("agent_start") ?? []) await handler();

	const result = await monitor.execute(
		"monitor",
		{
			command: `node -e "console.log('must-not-wake'); setInterval(() => {}, 1000)"`,
			description: "cancel-pending",
		},
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		await waitFor(() => readFileSync(result.details.logpath, "utf8").includes("must-not-wake"));
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(messages, []);

		await stopAndWait(stop, result);
		for (const handler of handlers.get("agent_settled") ?? []) await handler();
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(messages, []);
	} finally {
		if (isAlive(result.details.pid)) await stopAndWait(stop, result);
		removeLog(result.details.logpath);
	}
});

test("monitor bounds newline-free output while retaining the full private log", async () => {
	const { tools, messages } = createHarness();
	const monitor = tools.get("monitor");
	const result = await monitor.execute(
		"monitor",
		{ command: `node -e "process.stdout.write('x'.repeat(100000))"`, description: "long-line" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	await waitFor(() => messages.some((message) => message.includes("[monitor:long-line]")));
	assert.equal(statSync(result.details.logpath).mode & 0o777, 0o600);
	assert.equal(statSync(result.details.logpath).size, 100000);
	assert.ok(Math.max(...messages.map((message) => Buffer.byteLength(message, "utf8"))) < 10_000);
	assert.ok(messages.some((message) => message.includes("dropped")));
	removeLog(result.details.logpath);
});

test("startup cleanup removes expired extension logs", () => {
	const path = join(tmpdir(), `pi-bg-stale-${Date.now()}.log`);
	writeFileSync(path, "stale", { mode: 0o600 });
	const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
	utimesSync(path, old, old);
	createHarness();
	assert.equal(existsSync(path), false);
});

// ---- monitor silence warning -----------------------------------------------
// A monitor wakes only on NEW OUTPUT, so one whose filter never matches is silent
// forever and reads exactly like a healthy quiet run.
//
// These tests must PUMP the harness (emit agent_settled after each delivery). Without
// that, agentBusy stays true after the first wake and every later wake sits in the
// deferred queue, so `messages.length === 1` holds even if the code warns repeatedly --
// the assertion passes for the wrong reason. Adversarial review of ee3888c caught
// exactly that in the first version of these tests.
// `silenceWarning` is given in ms so the tests need not wait out the real 10m default.

async function pump(handlers) {
	for (const handler of handlers.get("agent_settled") ?? []) await handler();
	await new Promise((resolve) => setTimeout(resolve, 150));
}

test("a monitor that produces nothing warns once that its filter may be wrong", async () => {
	const { tools, handlers, messages } = createHarness();
	const monitor = tools.get("monitor");
	const stop = tools.get("background_stop");
	for (const handler of handlers.get("agent_start") ?? []) await handler();
	await pump(handlers);

	const result = await monitor.execute(
		"monitor",
		{ command: `node -e "setInterval(() => {}, 1000)"`, description: "silent-filter", silenceWarning: "300ms" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		assert.match(result.content[0].text, /still silent after 300ms/);
		await waitFor(() => messages.length > 0);
		assert.match(messages[0], /has produced NO output in 300ms/);
		assert.match(messages[0], /the filter is probably wrong/);
		// One-shot: pump so a repeat COULD land, then confirm none does.
		await pump(handlers);
		await new Promise((resolve) => setTimeout(resolve, 700));
		await pump(handlers);
		assert.equal(messages.length, 1);
	} finally {
		await stop.execute("stop", { id: result.details.id }, undefined, undefined, {});
	}
});

test("output with no trailing newline does NOT disarm the warning", async () => {
	// Regression for the review's finding 1. A short write with no "\n" sits in `carry`;
	// flush() ignores carry and it is drained only when the process closes. So this output
	// can never reach the model, and disarming on it would recreate the wait-forever bug.
	const { tools, handlers, messages } = createHarness();
	const monitor = tools.get("monitor");
	const stop = tools.get("background_stop");
	for (const handler of handlers.get("agent_start") ?? []) await handler();
	await pump(handlers);

	const result = await monitor.execute(
		"monitor",
		{
			command: `node -e "process.stdout.write('partial-no-newline'); setInterval(() => {}, 1000)"`,
			description: "carry-only",
			silenceWarning: "400ms",
		},
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		// The byte really did arrive: it is in the logfile...
		await waitFor(() => readFileSync(result.details.logpath, "utf8").includes("partial-no-newline"));
		// ...and yet the model was never woken by it, so the warning must still fire.
		await waitFor(() => messages.length > 0);
		assert.match(messages[0], /has produced NO output in 400ms/);
	} finally {
		await stop.execute("stop", { id: result.details.id }, undefined, undefined, {});
	}
});

test("a monitor that produces a full line never warns about silence", async () => {
	const { tools, handlers, messages } = createHarness();
	const monitor = tools.get("monitor");
	const stop = tools.get("background_stop");
	for (const handler of handlers.get("agent_start") ?? []) await handler();
	await pump(handlers);

	const result = await monitor.execute(
		"monitor",
		{
			command: `node -e "console.log('matched'); setInterval(() => {}, 1000)"`,
			description: "producing",
			silenceWarning: "2s",
		},
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		await waitFor(() => messages.length > 0);
		assert.match(messages[0], /new output/);
		// Pump and sit past the window so a warning could land if disarm were broken.
		await pump(handlers);
		await new Promise((resolve) => setTimeout(resolve, 2200));
		await pump(handlers);
		for (const message of messages) assert.doesNotMatch(message, /produced NO output/);
	} finally {
		await stop.execute("stop", { id: result.details.id }, undefined, undefined, {});
	}
});

test('silenceWarning "off" suppresses the warning that an identical control monitor emits', async () => {
	// Waiting a second and seeing nothing would prove nothing on its own -- the default is
	// 10m, so an implementation that ignored "off" would also stay quiet. The control monitor
	// is what makes this a test: same command, same window, one warns and one must not.
	const { tools, handlers, messages } = createHarness();
	const monitor = tools.get("monitor");
	const stop = tools.get("background_stop");
	for (const handler of handlers.get("agent_start") ?? []) await handler();
	await pump(handlers);

	const command = `node -e "setInterval(() => {}, 1000)"`;
	const off = await monitor.execute(
		"monitor",
		{ command, description: "quiet-ok", silenceWarning: "off" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	const control = await monitor.execute(
		"monitor",
		{ command, description: "control", silenceWarning: "300ms" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	try {
		assert.doesNotMatch(off.content[0].text, /silent/);
		await waitFor(() => messages.length > 0);
		await pump(handlers);
		const all = messages.join("\n");
		assert.match(all, /\[monitor:control\][^\n]*has produced NO output/);
		assert.doesNotMatch(all, /quiet-ok/);
	} finally {
		await stop.execute("stop", { id: off.details.id }, undefined, undefined, {});
		await stop.execute("stop", { id: control.details.id }, undefined, undefined, {});
	}
});

test("an invalid silenceWarning is rejected without leaking a job or logfile", async () => {
	const { tools, handlers } = createHarness();
	const monitor = tools.get("monitor");
	const list = tools.get("background_list");
	for (const handler of handlers.get("agent_start") ?? []) await handler();

	const bad = await monitor.execute(
		"monitor",
		{ command: "true", description: "bad-duration", silenceWarning: "300" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	const text = bad.content?.[0]?.text ?? JSON.stringify(bad);
	assert.match(text, /Invalid silenceWarning/);
	// Rejected before spawn: nothing registered, and no logfile handed back.
	assert.equal(bad.details?.logpath, undefined);
	const listed = await list.execute("list", {}, undefined, undefined, {});
	assert.doesNotMatch(listed.content?.[0]?.text ?? "", /bad-duration/);
});

function sessionCtx(sessionId) {
	return { cwd: process.cwd(), sessionManager: { getSessionId: () => sessionId } };
}

test("persisted bash_background job survives session_shutdown and re-attaches on resume", async () => {
	const sessionId = `test-resume-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const ctx = sessionCtx(sessionId);
	const h1 = createHarness();
	await h1.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

	const bg1 = h1.tools.get("bash_background");
	const dir = mkdtempSync(join(tmpdir(), "pi-bg-resume-"));
	const gate = join(dir, "go");
	const command = `while [ ! -f "${gate}" ]; do sleep 0.05; done; echo resumed-ok; exit 7`;

	const armed = await bg1.execute(
		"bg",
		{ command, timeout: "30s", description: "survive-refresh" },
		undefined,
		undefined,
		ctx,
	);
	try {
		// Simulate Paseo refresh_agent_request: tear down process 1, start process 2 on same sessionId.
		await h1.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
		assert.equal(isAlive(armed.details.pid), true, "persisted bash_background must survive session_shutdown");

		const h2 = createHarness();
		await h2.emit("session_start", { type: "session_start", reason: "resume" }, ctx);
		const list2 = h2.tools.get("background_list");
		const listed = await list2.execute("list", {}, undefined, undefined, ctx);
		assert.equal(listed.details.jobs.length, 1);
		assert.equal(listed.details.jobs[0].id, armed.details.id);
		assert.equal(listed.details.jobs[0].pid, armed.details.pid);

		// A new job armed in session 2 must not collide with the re-attached job's id.
		const bg2 = h2.tools.get("bash_background");
		const second = await bg2.execute(
			"bg2",
			{ command: "true", timeout: "10s", description: "no-id-collision" },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(second.details.id, armed.details.id);
		await waitFor(() => h2.messages.some((m) => m.includes("no-id-collision")), 2000);
		await h2.emit("agent_settled");
		removeLog(second.details.logpath);

		// Release the gate so the re-attached job exits and wakes session 2.
		writeFileSync(gate, "go");
		await waitFor(() => h2.messages.some((m) => m.includes("survive-refresh")), 4000);
		const wake = h2.messages.find((m) => m.includes("survive-refresh"));
		assert.match(wake, /exited with code 7/);
		assert.match(wake, new RegExp(armed.details.logpath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.match(readFileSync(armed.details.logpath, "utf8"), /resumed-ok/);
		assert.equal(h1.messages.length, 0, "shut-down session must not receive wakes");
	} finally {
		try {
			process.kill(-armed.details.pid, "SIGKILL");
		} catch {}
		rmSync(dir, { recursive: true, force: true });
		removeLog(armed.details.logpath);
		removeLog(`${armed.details.logpath}.exit.json`);
	}
});

test("persisted bash_background job that finishes while offline delivers wake on resume", async () => {
	const sessionId = `test-offline-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const ctx = sessionCtx(sessionId);
	const h1 = createHarness();
	await h1.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

	const bg1 = h1.tools.get("bash_background");
	const armed = await bg1.execute(
		"bg",
		{ command: `sleep 0.15; echo offline-done; exit 4`, timeout: "30s", description: "offline-finish" },
		undefined,
		undefined,
		ctx,
	);
	try {
		await h1.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
		await waitFor(() => !isAlive(armed.details.pid), 4000);
		await waitFor(() => existsSync(`${armed.details.logpath}.exit.json`), 2000);

		const h2 = createHarness();
		await h2.emit("session_start", { type: "session_start", reason: "resume" }, ctx);
		await waitFor(() => h2.messages.some((m) => m.includes("offline-finish")), 4000);
		const wake = h2.messages.find((m) => m.includes("offline-finish"));
		assert.match(wake, /exited with code 4/);
		assert.match(readFileSync(armed.details.logpath, "utf8"), /offline-done/);
		assert.equal(existsSync(`${armed.details.logpath}.exit.json`), false, "exit sidecar should be cleaned up");
	} finally {
		try {
			process.kill(-armed.details.pid, "SIGKILL");
		} catch {}
		removeLog(armed.details.logpath);
		removeLog(`${armed.details.logpath}.exit.json`);
	}
});

test("a different sessionId (e.g. fork) does not re-attach another session's persisted job", async () => {
	const sessionA = `test-iso-a-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const sessionB = `test-iso-b-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const hA = createHarness();
	await hA.emit("session_start", { type: "session_start", reason: "startup" }, sessionCtx(sessionA));

	const armed = await hA.tools
		.get("bash_background")
		.execute("bg", { command: "sleep 10", timeout: "30s", description: "owned-by-a" }, undefined, undefined, sessionCtx(sessionA));
	try {
		await hA.emit("session_shutdown", { type: "session_shutdown", reason: "fork" }, sessionCtx(sessionA));

		const hB = createHarness();
		await hB.emit("session_start", { type: "session_start", reason: "fork" }, sessionCtx(sessionB));
		const listed = await hB.tools.get("background_list").execute("list", {}, undefined, undefined, sessionCtx(sessionB));
		assert.deepEqual(listed.details.jobs, []);

		// Re-attach on A and stop it cleanly.
		const hA2 = createHarness();
		await hA2.emit("session_start", { type: "session_start", reason: "resume" }, sessionCtx(sessionA));
		await hA2.tools.get("background_stop").execute("stop", { id: armed.details.id }, undefined, undefined, sessionCtx(sessionA));
		await waitFor(() => !isAlive(armed.details.pid), 4000);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(hA2.messages, [], "stopped re-attached job must not emit a wake");
	} finally {
		try {
			process.kill(-armed.details.pid, "SIGKILL");
		} catch {}
		removeLog(armed.details.logpath);
		removeLog(`${armed.details.logpath}.exit.json`);
	}
});

test("ephemeral bash_background job (no sessionId) is still killed on session_shutdown", async () => {
	const h = createHarness();
	const armed = await h.tools
		.get("bash_background")
		.execute("bg", { command: "sleep 10", timeout: "30s", description: "ephemeral" }, undefined, undefined, { cwd: process.cwd() });
	try {
		await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		await waitFor(() => !isAlive(armed.details.pid), 4000);
	} finally {
		removeLog(armed.details.logpath);
		removeLog(`${armed.details.logpath}.exit.json`);
	}
});

test("orphaned supervisor enforces fallback timeout and records timedOut for resume", async () => {
	const sessionId = `test-orphan-to-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const ctx = sessionCtx(sessionId);
	const h1 = createHarness();
	await h1.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

	const armed = await h1.tools
		.get("bash_background")
		.execute("bg", { command: "sleep 30", timeout: "200ms", description: "orphan-timeout" }, undefined, undefined, ctx);
	try {
		await h1.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
		// Supervisor fallback fires at timeoutMs + 2500ms.
		await waitFor(() => !isAlive(armed.details.pid), 6000);
		await waitFor(() => existsSync(`${armed.details.logpath}.exit.json`), 2000);

		const h2 = createHarness();
		await h2.emit("session_start", { type: "session_start", reason: "resume" }, ctx);
		await waitFor(() => h2.messages.some((m) => m.includes("orphan-timeout")), 4000);
		const wake = h2.messages.find((m) => m.includes("orphan-timeout"));
		assert.match(wake, /timed out after 200ms/);
	} finally {
		try {
			process.kill(-armed.details.pid, "SIGKILL");
		} catch {}
		removeLog(armed.details.logpath);
		removeLog(`${armed.details.logpath}.exit.json`);
	}
});

test("re-attach rejects a reused PID belonging to an unrelated process and never signals it", async () => {
	const sessionId = `test-pid-reuse-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
	const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
	const statePath = join(tmpdir(), `pi-bg-state-${safe}-${hash}.json`);
	const fakeLog = join(tmpdir(), `pi-bg-reuse-${Date.now()}.log`);
	const fakeExit = `${fakeLog}.exit.json`;
	const bystander = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
	try {
		writeFileSync(
			statePath,
			JSON.stringify([
				{
					id: "bg-9",
					pid: bystander.pid,
					description: "stale-pid",
					command: "echo old",
					logpath: fakeLog,
					exitPath: fakeExit,
					timeout: "100ms",
					deadlineMs: Date.now() - 1000,
				},
			]),
		);

		const h = createHarness();
		const ctx = sessionCtx(sessionId);
		await h.emit("session_start", { type: "session_start", reason: "resume" }, ctx);
		const listed = await h.tools.get("background_list").execute("list", {}, undefined, undefined, ctx);
		assert.deepEqual(listed.details.jobs, [], "must not attach to an unrelated process");
		await waitFor(() => h.messages.some((m) => m.includes("stale-pid")), 3000);
		assert.match(h.messages[0], /exited while session was offline/);
		assert.equal(isAlive(bystander.pid), true, "unrelated process must never be signalled");
	} finally {
		try {
			process.kill(-bystander.pid, "SIGKILL");
		} catch {}
		removeLog(statePath);
		removeLog(fakeLog);
		removeLog(fakeExit);
	}
});

test("offline exit wake survives a second session_shutdown before delivery acknowledgement", async () => {
	const sessionId = `test-ack-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const ctx = sessionCtx(sessionId);
	const h1 = createHarness();
	await h1.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

	const armed = await h1.tools
		.get("bash_background")
		.execute("bg", { command: `echo keep-wake; exit 2`, timeout: "30s", description: "double-restart" }, undefined, undefined, ctx);
	try {
		await h1.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
		await waitFor(() => !isAlive(armed.details.pid), 4000);
		await waitFor(() => existsSync(`${armed.details.logpath}.exit.json`), 2000);

		// Resume #1 shuts down immediately before the 50ms pump can deliver/ack the wake.
		const h2 = createHarness();
		await h2.emit("session_start", { type: "session_start", reason: "resume" }, ctx);
		await h2.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
		assert.equal(h2.messages.length, 0);
		assert.equal(existsSync(`${armed.details.logpath}.exit.json`), true, "exit sidecar must remain until ack");

		// Resume #2 delivers the wake and cleans up on message_end ack.
		const h3 = createHarness();
		await h3.emit("session_start", { type: "session_start", reason: "reload" }, ctx);
		await waitFor(() => h3.messages.some((m) => m.includes("double-restart")), 4000);
		assert.match(h3.messages[0], /exited with code 2/);
		await waitFor(() => !existsSync(`${armed.details.logpath}.exit.json`), 2000);
	} finally {
		try {
			process.kill(-armed.details.pid, "SIGKILL");
		} catch {}
		removeLog(armed.details.logpath);
		removeLog(`${armed.details.logpath}.exit.json`);
	}
});

test("live monitor is recorded in session state for idle-reap protection and pruned on shutdown", async () => {
	const sessionId = `test-mon-state-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
	const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
	const statePath = join(tmpdir(), `pi-bg-state-${safe}-${hash}.json`);
	const ctx = sessionCtx(sessionId);
	const h = createHarness();
	await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

	const mon = await h.tools
		.get("monitor")
		.execute("mon", { command: `node -e "setInterval(() => {}, 1000)"`, description: "long-watch" }, undefined, undefined, ctx);
	try {
		assert.equal(existsSync(statePath), true, "live monitor must appear in session state file");
		const entries = JSON.parse(readFileSync(statePath, "utf8"));
		assert.equal(entries.length, 1);
		assert.equal(entries[0].kind, "monitor");
		assert.equal(entries[0].pid, mon.details.pid);
		assert.equal(entries[0].exitPath, `${mon.details.logpath}.monitor`);

		// On session_shutdown, monitor is killed and pruned from state file.
		await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
		await waitFor(() => !isAlive(mon.details.pid), 4000);
		assert.equal(existsSync(statePath), false, "monitor entry must be pruned on session_shutdown");
	} finally {
		try {
			process.kill(-mon.details.pid, "SIGKILL");
		} catch {}
		removeLog(statePath);
		removeLog(mon.details.logpath);
	}
});

test("publishes paseo:background-work snapshots and handles paseo:background-work:stop", async () => {
	const { tools, publishedEvents, events, messages } = createHarness();
	const bg = await tools
		.get("bash_background")
		.execute("bg", { command: "sleep 30", timeout: "1m", description: "pill-bg" }, undefined, undefined, {
			cwd: process.cwd(),
		});
	const mon = await tools
		.get("monitor")
		.execute("mon", { command: "sleep 30", description: "pill-mon" }, undefined, undefined, {
			cwd: process.cwd(),
		});
	try {
		const snapshots = () =>
			publishedEvents.filter((e) => e.channel === "paseo:background-work").map((e) => e.data.items);
		const latest = snapshots().at(-1);
		assert.equal(latest.length, 2);
		assert.deepEqual(
			latest.map((item) => ({ id: item.id, kind: item.kind, description: item.description, canStop: item.canStop })),
			[
				{ id: bg.details.id, kind: "shell", description: "pill-bg", canStop: true },
				{ id: mon.details.id, kind: "shell", description: "pill-mon", canStop: true },
			],
		);

		// Stop bg via Paseo event bus; snapshot drops bg immediately and no wake fires.
		events.emit("paseo:background-work:stop", { id: bg.details.id });
		await waitFor(() => !isAlive(bg.details.pid), 4000);
		assert.deepEqual(
			snapshots()
				.at(-1)
				.map((item) => item.id),
			[mon.details.id],
		);

		events.emit("paseo:background-work:stop", { id: mon.details.id });
		await waitFor(() => !isAlive(mon.details.pid), 4000);
		assert.deepEqual(snapshots().at(-1), []);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.deepEqual(messages, [], "stopping via Paseo pill must not emit a wake");
	} finally {
		try {
			process.kill(-bg.details.pid, "SIGKILL");
		} catch {}
		try {
			process.kill(-mon.details.pid, "SIGKILL");
		} catch {}
		removeLog(bg.details.logpath);
		removeLog(`${bg.details.logpath}.exit.json`);
		removeLog(mon.details.logpath);
	}
});
