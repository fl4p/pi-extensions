/**
 * pi-bash-background — run shell commands detached and get woken when they
 * produce output or finish. Brings Claude Code's `Bash(run_in_background)`
 * semantic (and a batched `monitor`) to the Pi coding agent, which otherwise
 * has no background-bash support (Pi's stance is "use tmux").
 *
 * Tools registered:
 *   bash_background({ command, timeout, description? }) — detached; wake ONCE on exit or timeout.
 *   monitor({ command, description? })         — detached; wake on NEW output
 *                                                (coalesced into batches).
 *   background_stop({ id })                    — tree-kill a job; no wake.
 *   background_list()                          — list live jobs.
 *
 * Wakes use `pi.sendMessage(..., { triggerTurn: true })` only after the agent is
 * settled AND no compaction is in flight. This bypasses the user-input queue while
 * preserving a normal model turn. The session-bound `pi` handle keeps wakes attached
 * to the active session.
 *
 * Install:  pi -e /path/to/pi-bash-background/src/index.ts
 *   or symlink src/index.ts into ~/.pi/agent/extensions/ (see README).
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Kind = "background" | "monitor";

interface Job {
	id: string;
	kind: Kind;
	description: string;
	command: string;
	logpath: string;
	pid?: number;
	child?: ChildProcess;
	stopped: boolean; // user stopped it intentionally -> suppress wakes
	done: boolean; // dedup: error+exit can both fire -> finish at most once
	timeout?: string;
	timedOut?: boolean;
	timeoutHandle?: ReturnType<typeof setTimeout>;
	killHandle?: ReturnType<typeof setTimeout>;
	// background persistence / re-attach state:
	sessionId?: string;
	exitPath?: string;
	deadlineMs?: number;
	persisted?: boolean;
	pollTimer?: ReturnType<typeof setInterval>;
	// monitor-only state:
	logfd?: number;
	pending?: string[]; // complete lines not yet delivered
	pendingBytes?: number;
	carry?: string; // partial trailing line across chunks
	droppingLine?: boolean;
	truncated?: boolean; // pending was capped since last flush
	flushTimer?: ReturnType<typeof setInterval>;
	everProduced?: boolean; // the pipeline has emitted at least one byte
	silenceHandle?: ReturnType<typeof setTimeout>; // one-shot "filter matched nothing" warning
}

interface PersistedJob {
	id: string;
	kind?: Kind;
	pid: number;
	description: string;
	command: string;
	logpath: string;
	exitPath: string;
	timeout: string;
	deadlineMs?: number;
}

interface ExitRecord {
	code: number | null;
	signal: NodeJS.Signals | null;
	timedOut?: boolean;
	finishedAt?: number;
}

// monitor: how often to deliver accumulated new output, and how much to keep
// per batch (so a chatty process can't flood a single turn). 200ms coalesces a
// burst into one wake while still feeling near-real-time.
const MONITOR_FLUSH_MS = 200;
const MONITOR_MAX_PENDING_BYTES = 8_000;
// monitor: a monitor only ever wakes on NEW OUTPUT, so one whose filter matches nothing is
// silent forever and looks exactly like a healthy quiet run. That is the worst failure mode
// this tool has: the agent waits on a notification that can never arrive. Measured 2026-09-05
// on a 72-minute bench sweep -- a monitor armed on `pwm_freq ->` matched 0 of ~800 log lines
// because that string came from a different launcher, and the mistake surfaced only when the
// pattern was grepped by hand. So warn ONCE if a live monitor has produced nothing for this
// long. One-shot, never repeating: the point is to question the filter, not to nag.
const MONITOR_SILENCE_WARN_MS = 10 * 60 * 1000;
// Monitors are unbounded, so the only reason to bound this at all is to catch a typo.
const MAX_SILENCE_WARN_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BACKGROUND_TIMEOUT_MS = 24 * 60 * 60 * 1000;

function formatDurationMs(ms: number) {
	if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
	if (ms % 60_000 === 0) return `${ms / 60_000}m`;
	if (ms % 1_000 === 0) return `${ms / 1_000}s`;
	return `${ms}ms`;
}
const LOG_RETENTION_MS = 24 * 60 * 60 * 1000;
const LOG_PREFIX = "pi-bg-";
const STATE_PREFIX = "pi-bg-state-";
const REATTACH_POLL_MS = 250;
// Give pi's own timeoutHandle priority while pi is alive, while ensuring an
// orphaned supervisor still enforces its timeout and cannot leak indefinitely.
const SUPERVISOR_TIMEOUT_GRACE_MS = 2500;
const DURATION_PATTERN = "^[0-9]+(?:\\.[0-9]+)?(?:ms|s|m|h)$";
const DURATION_RE = /^([0-9]+(?:\.[0-9]+)?)(ms|s|m|h)$/;
const MILLISECONDS_PER_UNIT = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const;

// `label` and `maxMs` are parameters because this parser serves two callers with different
// limits: bash_background's timeout is capped at 24h, while monitor's silenceWarning has no
// natural maximum (monitors are unbounded). Sharing the cap silently rejected "48h" with
// "bash_background is limited to 24h" on a monitor -- a wrong limit under a wrong name.
function parseDurationMs(duration: string, label = "timeout", maxMs = MAX_BACKGROUND_TIMEOUT_MS): number {
	const match = DURATION_RE.exec(duration);
	if (!match) {
		throw new Error(`Invalid ${label}: use an explicit duration such as "30m", "2h", or "500ms"`);
	}
	const ms = Number(match[1]) * MILLISECONDS_PER_UNIT[match[2] as keyof typeof MILLISECONDS_PER_UNIT];
	if (!Number.isFinite(ms) || ms < 1) {
		throw new Error(`Invalid ${label}: duration must be at least 1ms`);
	}
	if (ms > maxMs) {
		throw new Error(`Invalid ${label}: limited to ${formatDurationMs(maxMs)}`);
	}
	return ms;
}

// Watch-shaped commands never exit, so bash_background's wake-on-exit never fires.
// Match only at a real shell-command boundary; ordinary arguments such as
// `echo watch` must remain valid finite commands.
const WATCH_SHAPED =
	/(?:^|[|;&]\s*|\n\s*)(?:tail\s+(?:-[a-zA-Z]*[fF]\b|--follow)|watch\b|journalctl\b[^|;&]*\s-f\b|while\s+(?:true\b|:)|until\s+false\b|for\s*\(\(\s*;\s*;\s*\)\))/;

const SUPERVISOR_SOURCE = [
	'const { spawn, spawnSync } = require("node:child_process");',
	'const { renameSync, writeFileSync } = require("node:fs");',
	"const [shell, command, exitPath, fallbackTimeoutMsRaw] = process.argv.slice(1);",
	"const fallbackTimeoutMs = fallbackTimeoutMsRaw ? Number(fallbackTimeoutMsRaw) : 0;",
	'process.on("SIGTERM", () => {});',
	'process.on("SIGINT", () => {});',
	"let timedOut = false;",
	"let recorded = false;",
	"function recordExit(code, signal) {",
	"  if (!exitPath || recorded) return;",
	"  recorded = true;",
	"  const tmp = `${exitPath}.${process.pid}.tmp`;",
	"  try {",
	"    writeFileSync(tmp, JSON.stringify({ code, signal, timedOut, finishedAt: Date.now() }), { mode: 0o600 });",
	"    renameSync(tmp, exitPath);",
	"  } catch {}",
	"}",
	'const child = spawn(shell, ["-c", command], { stdio: "inherit" });',
	"let fallbackTimer;",
	"let fallbackKillTimer;",
	"if (fallbackTimeoutMs > 0 && Number.isFinite(fallbackTimeoutMs)) {",
	"  fallbackTimer = setTimeout(() => {",
	"    timedOut = true;",
	'    try { process.kill(-process.pid, "SIGTERM"); } catch {}',
	"    fallbackKillTimer = setTimeout(() => {",
	'      recordExit(null, "SIGKILL");',
	'      try { process.kill(-process.pid, "SIGKILL"); } catch {}',
	"    }, 2000);",
	"    fallbackKillTimer.unref();",
	"  }, fallbackTimeoutMs);",
	"  fallbackTimer.unref();",
	"}",
	'child.on("error", () => { recordExit(1, null); process.exit(1); });',
	'child.on("exit", (code, signal) => {',
	"  const check = () => {",
	'    const result = spawnSync("ps", ["-o", "pid=", "-g", String(process.pid)], { encoding: "utf8", detached: true });',
	"    if (result.status !== 0) return setTimeout(check, 50);",
	"    const others = result.stdout.split(/\\s+/).filter(Boolean).some((pid) => Number(pid) !== process.pid);",
	"    if (others) return setTimeout(check, 50);",
	"    if (fallbackTimer) clearTimeout(fallbackTimer);",
	"    if (fallbackKillTimer) clearTimeout(fallbackKillTimer);",
	"    recordExit(code, signal);",
	"    process.exit(code ?? 1);",
	"  };",
	"  check();",
	"});",
].join("\n");

function createLogFile(id: string): { logpath: string; logfd: number } {
	const logpath = join(tmpdir(), `${LOG_PREFIX}${id}-${randomUUID()}.log`);
	const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
	return { logpath, logfd: openSync(logpath, flags, 0o600) };
}

function statePathFor(sessionId: string): string {
	const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
	const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
	return join(tmpdir(), `${STATE_PREFIX}${safe}-${hash}.json`);
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: unknown) {
		return (err as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

// Verify a persisted PID still belongs to OUR detached supervisor process group
// (leader PGID === pid and argv contains this job's unique UUID exitPath) so OS
// PID reuse can never cause re-attach or killTree to signal an unrelated group.
function isSupervisorAlive(pid: number, exitPath: string): boolean {
	if (!isProcessAlive(pid)) return false;
	const result = spawnSync("ps", ["-p", String(pid), "-o", "pgid=,args="], { encoding: "utf8" });
	if (result.status !== 0) return false;
	const line = result.stdout.trim();
	if (!line) return false;
	const match = /^(\d+)\s+([\s\S]+)$/.exec(line);
	if (!match) return false;
	return Number(match[1]) === pid && match[2]!.includes(exitPath);
}

function writeExitRecord(exitPath: string, rec: ExitRecord): void {
	const tmp = `${exitPath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
		renameSync(tmp, exitPath);
	} catch {
		try {
			unlinkSync(tmp);
		} catch {
			/* ignore */
		}
	}
}

function readExitRecord(exitPath: string): ExitRecord | undefined {
	try {
		const raw = JSON.parse(readFileSync(exitPath, "utf8")) as Partial<ExitRecord>;
		if (typeof raw !== "object" || raw === null) return undefined;
		return {
			code: typeof raw.code === "number" ? raw.code : null,
			signal: typeof raw.signal === "string" ? (raw.signal as NodeJS.Signals) : null,
			timedOut: Boolean(raw.timedOut),
			finishedAt: typeof raw.finishedAt === "number" ? raw.finishedAt : undefined,
		};
	} catch {
		return undefined;
	}
}

function readPersistedState(sessionId: string): PersistedJob[] {
	try {
		const raw = JSON.parse(readFileSync(statePathFor(sessionId), "utf8"));
		if (!Array.isArray(raw)) return [];
		return raw.filter(
			(item): item is PersistedJob =>
				typeof item === "object" &&
				item !== null &&
				typeof item.id === "string" &&
				(item.kind === undefined || item.kind === "background" || item.kind === "monitor") &&
				typeof item.pid === "number" &&
				typeof item.description === "string" &&
				typeof item.command === "string" &&
				typeof item.logpath === "string" &&
				typeof item.exitPath === "string" &&
				typeof item.timeout === "string" &&
				(item.kind === "monitor"
					? item.deadlineMs === undefined || typeof item.deadlineMs === "number"
					: typeof item.deadlineMs === "number"),
		);
	} catch {
		return [];
	}
}

function cleanupOldLogs(now = Date.now()): void {
	try {
		for (const name of readdirSync(tmpdir())) {
			if (!name.startsWith(LOG_PREFIX)) continue;
			if (
				!name.endsWith(".log") &&
				!name.endsWith(".exit.json") &&
				!name.endsWith(".tmp") &&
				!name.startsWith(STATE_PREFIX)
			) {
				continue;
			}
			const path = join(tmpdir(), name);
			try {
				if (now - statSync(path).mtimeMs > LOG_RETENTION_MS) unlinkSync(path);
			} catch {
				/* raced with another cleanup */
			}
		}
	} catch {
		/* temp directory unavailable */
	}
}

function scheduleLogCleanup(logpath: string): void {
	setTimeout(() => {
		try {
			unlinkSync(logpath);
		} catch {
			/* already removed */
		}
	}, LOG_RETENTION_MS).unref();
}

/**
 * `options` is a test seam only. Pi loads extensions as `extension(pi)`, so every
 * value below is the production one unless a test overrides it; the orphaned-prompt
 * deadline is otherwise minutes long and cannot be exercised by a unit test.
 */
export default function (pi: ExtensionAPI, options?: { promptGateMaxMs?: number }) {
	const jobs = new Map<string, Job>();
	// Finished persisted jobs whose exit wake has not yet been acknowledged by
	// message_end / accepted agent_settled. Keeping them in the session state
	// file until ack prevents losing an exit wake if session_shutdown fires first.
	const pendingAckJobs = new Map<string, { sessionId: string; entry: PersistedJob }>();
	let seq = 0;
	let currentSessionId: string | undefined;
	cleanupOldLogs();

	function getSessionId(ctx?: ExtensionContext): string | undefined {
		const id = ctx?.sessionManager?.getSessionId?.();
		return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
	}

	function toPersistedJob(job: Job): PersistedJob | undefined {
		if (!job.persisted || job.pid === undefined || !job.exitPath) {
			return undefined;
		}
		if (job.kind === "monitor") {
			return {
				id: job.id,
				kind: "monitor",
				pid: job.pid,
				description: job.description,
				command: job.command,
				logpath: job.logpath,
				exitPath: job.exitPath,
				timeout: "",
			};
		}
		if (!job.timeout || job.deadlineMs === undefined) {
			return undefined;
		}
		return {
			id: job.id,
			kind: "background",
			pid: job.pid,
			description: job.description,
			command: job.command,
			logpath: job.logpath,
			exitPath: job.exitPath,
			timeout: job.timeout,
			deadlineMs: job.deadlineMs,
		};
	}

	function syncPersistedState(sessionId: string | undefined): void {
		if (!sessionId) return;
		const path = statePathFor(sessionId);
		const byId = new Map<string, PersistedJob>();
		for (const job of jobs.values()) {
			if (job.sessionId !== sessionId || job.done || job.stopped) continue;
			const entry = toPersistedJob(job);
			if (entry) byId.set(entry.id, entry);
		}
		for (const pending of pendingAckJobs.values()) {
			if (pending.sessionId !== sessionId) continue;
			if (!byId.has(pending.entry.id)) byId.set(pending.entry.id, pending.entry);
		}
		const entries = [...byId.values()];
		if (entries.length === 0) {
			try {
				unlinkSync(path);
			} catch {
				/* already removed */
			}
			return;
		}
		const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
			renameSync(tmp, path);
		} catch {
			try {
				unlinkSync(tmp);
			} catch {
				/* ignore */
			}
		}
	}

	function acknowledgeWakes(batch: DeferredWake[]): void {
		const touchedSessions = new Set<string>();
		for (const wake of batch) {
			const pending = pendingAckJobs.get(wake.jobId);
			if (!pending) continue;
			pendingAckJobs.delete(wake.jobId);
			touchedSessions.add(pending.sessionId);
			try {
				unlinkSync(pending.entry.exitPath);
			} catch {
				/* already removed */
			}
			scheduleLogCleanup(pending.entry.logpath);
		}
		for (const sid of touchedSessions) syncPersistedState(sid);
	}

	function publishBackgroundWork(): void {
		const items = [...jobs.values()]
			.filter((j) => !j.done && !j.stopped)
			.map((j) => ({
				id: j.id,
				kind: "shell" as const,
				description: j.description,
				command: j.command,
				canStop: true,
			}));
		pi.events?.emit("paseo:background-work", { items });
	}

	function stopJob(id: string): Job | undefined {
		const job = jobs.get(id);
		if (!job) return undefined;
		job.stopped = true;
		if (job.pending) job.pending.length = 0;
		job.pendingBytes = 0;
		job.carry = "";
		job.truncated = false;
		for (let i = deferredWakes.length - 1; i >= 0; i--) {
			if (deferredWakes[i]!.jobId === job.id) deferredWakes.splice(i, 1);
		}
		if (job.timeoutHandle) clearTimeout(job.timeoutHandle);
		if (job.flushTimer) clearInterval(job.flushTimer);
		if (job.silenceHandle) clearTimeout(job.silenceHandle);
		if (job.pollTimer) clearInterval(job.pollTimer);
		closeLog(job);
		jobs.delete(id);
		pendingAckJobs.delete(id);
		if (job.persisted) syncPersistedState(job.sessionId);
		killTree(job);
		if (job.exitPath) {
			try {
				unlinkSync(job.exitPath);
			} catch {
				/* not written yet or already removed */
			}
			scheduleLogCleanup(job.exitPath);
		}
		publishBackgroundWork();
		return job;
	}

	pi.events?.on("paseo:background-work:stop", (payload: unknown) => {
		const id = typeof payload === "object" && payload !== null ? (payload as { id?: unknown }).id : undefined;
		if (typeof id === "string") stopJob(id);
	});

	function formatBackgroundExit(
		description: string,
		id: string,
		logpath: string,
		timeout: string,
		rec: ExitRecord,
	): string {
		const outcome = rec.timedOut ? `timed out after ${timeout}` : exitClause(rec.code, rec.signal);
		return `[bash_background:${description}] (${id}) ${outcome}. Combined output is in ${logpath} — Read it to see the results.`;
	}

	type DeferredWake = { jobId: string; text: string; silenceWarning?: boolean };

	// A wake must never start a turn while pi is inside prompt() or compacting.
	//
	// Pi runs auto-compaction from two places. The post-turn path sits inside the
	// agent run, so agent_settled has not fired yet and agent_start/agent_settled
	// already covered it. The pre-prompt path runs from inside prompt()
	// (agent-session.js:865, before _runAgentPrompt at :919) with
	// `_isAgentRunActive` still false, so isStreaming and isIdle both report idle and
	// sendMessage({triggerTurn}) goes straight to a fresh agent run — which then
	// executes on the pre-compaction message array and discards the summary pi is
	// still generating, and collides with the original prompt when it resumes.
	//
	// The suppression window therefore has to be the whole of prompt(), not just the
	// compaction inside it. `input` (agent-session.js:814) is the earliest
	// extension-visible point in prompt(); `session_compact` fires at :1677, still
	// inside it, so dispatching from that handler recreates the same race one step
	// later. Nothing dispatches until agent_start or agent_settled.
	//
	// Note: pi's compaction_start/compaction_end are UI events and are NOT delivered
	// to extensions (see ExtensionEvent in core/extensions/types.d.ts:774). The only
	// compaction hooks extensions get are session_before_compact (start of both manual
	// and auto compaction) and session_compact (success only). Registering a
	// session_before_compact handler is also what makes pi emit the event at all.
	//
	// The gate is released by events, never by elapsed time while a compaction is
	// actually running. Letting a deadline reopen it mid-compaction is not a harmless
	// collision: the wake starts against the pre-compaction snapshot, compaction then
	// replaces agent.state.messages under it (agent-session.js:1670), and in the
	// pre-prompt case the user's original prompt hits the active-run guard and is
	// dropped. A wake that stalls instead is bounded in practice — any later agent_start
	// or agent_settled opens the gate, so the next thing the user does releases it.
	// The one path with no closing event at all is a manual compaction that fails while
	// the session is otherwise idle, and that is by definition user-initiated.
	//
	// promptPending does get a deadline, because prompt() has preflight exits after
	// `input` that never reach a run: a "handled" input result (agent-session.js:815)
	// and missing model / expired auth (:847). Those orphan the flag, and an orphan is
	// only ever a stall. The deadline is suspended while `compacting` is set, so a long
	// compaction inside the same prompt() cannot expire it.
	const PROMPT_GATE_MAX_MS = options?.promptGateMaxMs ?? 2 * 60 * 1000;
	// Finite jobs clear their flush interval in finish(), so a terminal wake declined
	// while the gate is shut has no timer of its own to retry it. Pump it actively.
	const PUMP_MS = 500;
	// A rejected send re-dispatches on a backoff, never synchronously. The main rejection
	// is the core active-run guard (agent.js:226), and a rejected _runAgentPrompt still
	// emits agent_settled from its finally (agent-session.js:752) while the owning run is
	// still live — so an immediate retry hits the same guard and spins at microtask speed.
	const PUMP_MAX_MS = 30 * 1000;

	let agentBusy = false;
	let promptPending = false;
	let promptPendingSince = 0;
	let compacting = false;
	let pumpTimer: ReturnType<typeof setTimeout> | undefined;
	let rejectStreak = 0;

	// A wake batch handed to sendMessage, held until pi acknowledges it. sendMessage is
	// fire-and-forget (bindCore wraps it in .catch) and drainMonitorBatch() has already
	// destroyed the job's pending lines, so this is the only copy. The acknowledgement
	// is the message_end pi emits for each prompt message (agent-loop.js runAgentLoop),
	// matched on our own wakeId.
	let inFlight: DeferredWake[] = [];
	let inFlightId: string | undefined;
	// Whether a run began after the current batch was sent. agent_settled is not causally
	// tied to our send — a rejected wrapper emits one while another run owns activeRun —
	// so this distinguishes "never accepted, requeue" from "accepted, ack is imminent".
	let sawAgentStartSinceSend = false;
	const deferredWakes: DeferredWake[] = [];

	// Pure: no side effects, so it is safe to call from anywhere.
	function gateShut() {
		if (agentBusy || inFlightId !== undefined) return true;
		// No deadline while compacting: releasing into a live compaction is the failure
		// this gate exists to prevent.
		if (compacting) return true;
		return promptPending;
	}

	function releaseOrphanedPromptGate() {
		if (!promptPending || compacting) return;
		if (Date.now() - promptPendingSince > PROMPT_GATE_MAX_MS) promptPending = false;
	}

	function openGate() {
		promptPending = false;
		promptPendingSince = 0;
		compacting = false;
	}

	function armPump(delayMs = PUMP_MS) {
		if (pumpTimer !== undefined) return;
		pumpTimer = setTimeout(() => {
			pumpTimer = undefined;
			dispatchPendingWakes();
		}, delayMs);
		pumpTimer.unref?.();
	}

	function backoffMs() {
		return Math.min(PUMP_MS * 2 ** Math.max(0, rejectStreak - 1), PUMP_MAX_MS);
	}

	// A prompt submission is in flight from here until the run starts or the call bails
	// out. Returning undefined leaves the input untouched (runner.emitInput only acts on
	// action "handled"/"transform"). The timestamp is refreshed on every input: an
	// abandoned earlier one must not donate its stale deadline to this prompt, or a wake
	// arriving now would expire it immediately and dispatch inside prompt().
	pi.on("input", () => {
		promptPending = true;
		promptPendingSince = Date.now();
		return undefined;
	});
	pi.on("session_before_compact", () => {
		compacting = true;
		return undefined;
	});
	// Deliberately does NOT dispatch: session_compact still runs inside prompt(), before
	// the original prompt reaches _runAgentPrompt. Refresh the prompt deadline instead —
	// what remains of prompt() after this point is fast.
	pi.on("session_compact", () => {
		compacting = false;
		if (promptPending) promptPendingSince = Date.now();
	});
	pi.on("session_compact_failed", () => {
		compacting = false;
		if (promptPending) promptPendingSince = Date.now();
	});

	pi.on("agent_start", () => {
		agentBusy = true;
		if (inFlightId !== undefined) sawAgentStartSinceSend = true;
		openGate();
	});
	// Pi emits message_end for every prompt message before the provider call, custom
	// messages included, so this is a true delivery acknowledgement.
	pi.on("message_end", (event) => {
		const message = event.message as { customType?: string; details?: { wakeId?: string } };
		if (inFlightId !== undefined && message?.customType === "monitor" && message.details?.wakeId === inFlightId) {
			const acked = inFlight;
			inFlight = [];
			inFlightId = undefined;
			sawAgentStartSinceSend = false;
			rejectStreak = 0;
			acknowledgeWakes(acked);
		}
		return undefined;
	});
	pi.on("agent_settled", () => {
		agentBusy = false;
		openGate();
		if (inFlightId !== undefined) {
			const accepted = sawAgentStartSinceSend;
			const batch = inFlight;
			inFlight = [];
			inFlightId = undefined;
			sawAgentStartSinceSend = false;
			if (!accepted) {
				// No run ever began for this batch: the send was rejected. Requeue rather
				// than drop it — a lost job-exit wake leaves the agent waiting forever on
				// a job that already finished — but retry on a backoff, never here.
				deferredWakes.unshift(...batch);
				rejectStreak += 1;
				armPump(backoffMs());
				return;
			}
			// A run did begin, so the message was accepted and its message_end either
			// already arrived or is immediately behind it. Resending would duplicate.
			rejectStreak = 0;
			acknowledgeWakes(batch);
		}
		dispatchPendingWakes();
	});

	function enqueueWake(jobId: string, text: string, silenceWarning = false) {
		deferredWakes.push({ jobId, text, silenceWarning });
		dispatchPendingWakes();
	}

	function drainMonitorBatch(job: Job): string | undefined {
		if (job.stopped || job.done || (job.pending!.length === 0 && !job.truncated)) return undefined;
		const body = job.pending!.join("\n");
		job.pending!.length = 0;
		job.pendingBytes = 0;
		const note = job.truncated ? "\n(some lines dropped this batch — Read the logfile for full output)" : "";
		job.truncated = false;
		return `[monitor:${job.description}] (${job.id}) new output:\n${body}${note}`;
	}

	// One-shot. Fires only while the job is alive and has produced NOTHING; any byte on either
	// stream disarms it in ingest(). Deliberately does not stop or touch the job -- a genuinely
	// quiet source (an idle dev server) is legitimate, so this reports a suspicion, not a fault.
	function armSilenceWarning(job: Job, ms: number) {
		if (ms <= 0) return;
		job.silenceHandle = setTimeout(() => {
			job.silenceHandle = undefined;
			if (job.stopped || job.done || job.everProduced) return;
			enqueueWake(
				job.id,
				`[monitor:${job.description}] (${job.id}) has produced NO output in ${formatDurationMs(ms)} ` +
					`and is still running. If it was expected to be quiet, ignore this. Otherwise the filter is ` +
					`probably wrong -- a grep pattern that never matches is indistinguishable from a quiet run. ` +
					`Check it against what the source actually emits (e.g. \`grep -c <pattern> <file>\`) rather ` +
					`than waiting longer. Command: ${job.command}`,
				true,
			);
		}, ms);
		job.silenceHandle.unref?.();
	}

	function hasPendingWork() {
		if (deferredWakes.length > 0) return true;
		for (const job of jobs.values()) {
			if (job.kind !== "monitor" || job.stopped || job.done) continue;
			if (job.pending!.length > 0 || job.truncated) return true;
		}
		return false;
	}

	function dispatchPendingWakes() {
		releaseOrphanedPromptGate();
		if (gateShut()) {
			// Keep retrying: a terminal wake from a finite job has no timer of its own.
			if (hasPendingWork()) armPump(backoffMs());
			return;
		}

		const batch = deferredWakes.splice(0);
		for (const job of jobs.values()) {
			if (job.kind !== "monitor") continue;
			const message = drainMonitorBatch(job);
			if (message) batch.push({ jobId: job.id, text: message });
		}
		if (batch.length === 0) return;

		const wakeId = randomUUID();
		inFlight = batch;
		inFlightId = wakeId;
		sawAgentStartSinceSend = false;
		try {
			pi.sendMessage(
				{
					customType: "monitor",
					content: batch.map((entry) => entry.text).join("\n\n"),
					display: true,
					details: { wakeId },
				},
				{ triggerTurn: true },
			);
		} catch {
			// Synchronous throw. An async rejection instead shows up as a missing
			// message_end and is requeued at agent_settled.
			deferredWakes.unshift(...batch);
			inFlight = [];
			inFlightId = undefined;
			sawAgentStartSinceSend = false;
			rejectStreak += 1;
			armPump(backoffMs());
		}
	}

	function killTree(job: Job, immediate = false) {
		const { child, pid } = job;
		if (pid === undefined) return;
		if (child) {
			if (child.exitCode !== null || child.signalCode !== null) return;
		} else if (!job.exitPath || !isSupervisorAlive(pid, job.exitPath)) {
			return;
		}
		if (job.killHandle) {
			if (!immediate) return;
			clearTimeout(job.killHandle);
			job.killHandle = undefined;
		}
		try {
			process.kill(-pid, "SIGTERM");
		} catch {
			return;
		}
		if (immediate) {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {
				/* already gone */
			}
			return;
		}
		job.killHandle = setTimeout(() => {
			job.killHandle = undefined;
			// A live leader proves this is still the original process group; once
			// it exits, its numeric PGID must never be signalled again.
			if (child) {
				if (child.exitCode !== null || child.signalCode !== null) return;
			} else {
				if (!job.exitPath || existsSync(job.exitPath) || !isSupervisorAlive(pid, job.exitPath)) return;
			}
			if (job.timedOut && job.exitPath && !existsSync(job.exitPath)) {
				writeExitRecord(job.exitPath, { code: null, signal: "SIGKILL", timedOut: true, finishedAt: Date.now() });
			}
			try {
				process.kill(-pid, "SIGKILL");
			} catch {
				/* already gone */
			}
		}, 2000);
		job.killHandle.unref();
	}

	function newId() {
		return `bg-${seq++}`;
	}

	// ---- monitor line handling --------------------------------------------

	function queueLine(job: Job, line: string) {
		if (job.stopped || job.done) return;
		const bytes = Buffer.byteLength(line, "utf8") + 1;
		if (bytes > MONITOR_MAX_PENDING_BYTES || (job.pendingBytes ?? 0) + bytes > MONITOR_MAX_PENDING_BYTES) {
			job.truncated = true;
			markDeliverable(job); // an oversized line still wakes: flush() fires on `truncated`
			return;
		}
		job.pending!.push(line);
		job.pendingBytes = (job.pendingBytes ?? 0) + bytes;
		markDeliverable(job);
	}

	// Disarm the silence warning only when output can actually REACH the model. Marking it in
	// ingest() on any raw chunk was wrong: a short write with no trailing newline sits in
	// `job.carry`, and flush() returns early unless `pending` is non-empty or `truncated` is set,
	// while carry is drained only in the close handler. So `printf matched; sleep forever`
	// disarmed the warning and then never woke anyone -- exactly the wait-forever failure this
	// feature exists to catch, reintroduced by the disarm. Found by adversarial review of ee3888c.
	function markDeliverable(job: Job) {
		if (job.everProduced) return;
		job.everProduced = true;
		if (job.silenceHandle) {
			clearTimeout(job.silenceHandle);
			job.silenceHandle = undefined;
		}
		dropPendingSilenceWake(job.id);
	}

	// A warning already queued (or waiting out a shut compaction gate) must not be delivered
	// after it has become false -- it would arrive in the same batch as the very output it
	// claims is absent, or behind the job's own exit notice.
	function dropPendingSilenceWake(jobId: string) {
		for (let i = deferredWakes.length - 1; i >= 0; i--) {
			const wake = deferredWakes[i]!;
			if (wake.jobId === jobId && wake.silenceWarning) deferredWakes.splice(i, 1);
		}
	}

	function ingest(job: Job, chunk: Buffer) {
		if (job.stopped || job.done) return;
		if (job.logfd !== undefined) {
			try {
				writeSync(job.logfd, chunk);
			} catch {
				/* logfile gone; keep streaming to the model anyway */
			}
		}

		let incoming = chunk.toString("utf8");
		if (job.droppingLine) {
			const newline = incoming.indexOf("\n");
			if (newline === -1) return;
			incoming = incoming.slice(newline + 1);
			job.droppingLine = false;
		}

		const parts = `${job.carry ?? ""}${incoming}`.split("\n");
		const carry = parts.pop() ?? "";
		if (Buffer.byteLength(carry, "utf8") > MONITOR_MAX_PENDING_BYTES) {
			job.carry = "";
			job.droppingLine = true;
			job.truncated = true;
		} else {
			job.carry = carry;
		}
		for (const line of parts) queueLine(job, line);
	}

	function flush(job: Job) {
		if (job.stopped || job.done || (job.pending!.length === 0 && !job.truncated)) return;
		dispatchPendingWakes();
	}

	// Close a job's log descriptor exactly once. background_stop closes it and the
	// killed job's exit runs finish() later; closing the same NUMBER twice closes
	// whatever reused it in between (a parallel bash call's pipe), and pi then dies
	// on an uncaught `read EBADF`.
	function closeLog(job: Job) {
		const fd = job.logfd;
		if (fd === undefined) return;
		job.logfd = undefined;
		try {
			closeSync(fd);
		} catch {
			/* ignore */
		}
	}

	function finish(job: Job, text: string) {
		if (job.done) return;
		job.done = true;
		if (job.timeoutHandle) clearTimeout(job.timeoutHandle);
		if (job.killHandle) clearTimeout(job.killHandle);
		if (job.flushTimer) clearInterval(job.flushTimer);
		if (job.silenceHandle) clearTimeout(job.silenceHandle);
		if (job.pollTimer) clearInterval(job.pollTimer);
		dropPendingSilenceWake(job.id);
		closeLog(job);
		jobs.delete(job.id);
		publishBackgroundWork();
		const persistedEntry =
			job.kind === "background" && !job.stopped && job.sessionId ? toPersistedJob(job) : undefined;
		if (persistedEntry && job.sessionId) {
			// Retain persisted state + exit sidecar until message_end acknowledges
			// delivery, so a shutdown while the wake is deferred cannot lose it.
			pendingAckJobs.set(job.id, { sessionId: job.sessionId, entry: persistedEntry });
			syncPersistedState(job.sessionId);
		} else {
			if (job.persisted) syncPersistedState(job.sessionId);
			if (job.exitPath) {
				try {
					unlinkSync(job.exitPath);
				} catch {
					/* already removed */
				}
			}
			scheduleLogCleanup(job.logpath);
		}
		if (!job.stopped) enqueueWake(job.id, text);
	}

	function exitClause(code: number | null, signal: NodeJS.Signals | null) {
		return code !== null ? `exited with code ${code}` : `terminated by signal ${signal ?? "unknown"}`;
	}

	// ---- bash_background ----------------------------------------------------

	const bashBackground = defineTool({
		name: "bash_background",
		label: "Bash (background)",
		description:
			"Run a shell command detached and return immediately; combined stdout+stderr go to a " +
			"logfile you can Read anytime. Requires a unit-bearing timeout and notifies once when the job exits or times out. " +
			"For FINITE long jobs (builds, tests, servers). To watch a file/stream (tail -F, log tails, poll loops) " +
			"use `monitor` — those intentionally run without a timeout.",
		promptSnippet:
			"bash_background({command, timeout, description}): run a finite command detached; get notified on exit or timeout.",
		promptGuidelines: [
			"Finite jobs only (wakes once on exit or timeout). For file/stream watching use `monitor` (wakes on new output).",
			'Always give bash_background a unit-bearing timeout such as "30m" or "2h"; bare numbers are invalid.',
			"Don't sleep-and-poll the logfile to await completion — the exit wake is automatic; Read it anytime for progress.",
			"Stop with background_stop({id}); list with background_list().",
			"A monitor only wakes on output, so a filter that never matches looks exactly like a quiet run. " +
				'You get one warning after 10m of silence; tune with silenceWarning ("5m", or "off").',
		],
		parameters: Type.Object({
			command: Type.String({ description: "The shell command to run in the background." }),
			timeout: Type.String({
				pattern: DURATION_PATTERN,
				description: 'Required unit-bearing timeout such as "30m", "2h", or "500ms" (maximum 24h).',
			}),
			description: Type.Optional(
				Type.String({ description: "Short human-readable label (shown in the exit notification)." }),
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			// Code-level routing guard: a watch never exits, so the wake-on-exit never
			// fires. Refuse (don't even arm) and point at monitor — works even for
			// models that ignore the prose guideline.
			if (WATCH_SHAPED.test(params.command)) {
				return errorResult(
					"bg-rejected",
					`Refused: "${params.command}" looks like a watch (it never exits), so bash_background ` +
						`would never wake you. Use monitor({command}) instead — it's built for streaming output.`,
				);
			}

			const timeoutMs = parseDurationMs(params.timeout);
			const id = newId();
			const description = params.description?.trim() || params.command.slice(0, 60);
			let log: ReturnType<typeof createLogFile>;
			try {
				log = createLogFile(id);
			} catch (err) {
				return errorResult(id, `Failed to create logfile: ${String(err)}`);
			}
			const { logpath, logfd } = log;

			const exitPath = `${logpath}.exit.json`;
			const deadlineMs = Date.now() + timeoutMs;
			const sessionId = getSessionId(ctx) ?? currentSessionId;
			if (sessionId) currentSessionId = sessionId;

			let child: ChildProcess;
			try {
				child = spawn(
					process.execPath,
					[
						"-e",
						SUPERVISOR_SOURCE,
						process.env.SHELL || "/bin/sh",
						params.command,
						exitPath,
						String(timeoutMs + SUPERVISOR_TIMEOUT_GRACE_MS),
					],
					{
						cwd: ctx.cwd,
						env: process.env,
						detached: true,
						stdio: ["ignore", logfd, logfd], // stdout+stderr -> logfile
					},
				);
			} catch (err) {
				closeSync(logfd);
				return errorResult(id, `Failed to spawn: ${String(err)}`);
			}
			closeSync(logfd); // child has its own dup'd descriptor now

			const job: Job = {
				id,
				kind: "background",
				description,
				command: params.command,
				logpath,
				pid: child.pid,
				child,
				stopped: false,
				done: false,
				timeout: params.timeout,
				sessionId,
				exitPath,
				deadlineMs,
				persisted: Boolean(sessionId),
			};
			jobs.set(id, job);
			if (job.persisted) syncPersistedState(sessionId);
			publishBackgroundWork();
			job.timeoutHandle = setTimeout(() => {
				if (job.done) return;
				job.timedOut = true;
				killTree(job);
			}, timeoutMs);
			job.timeoutHandle.unref();

			child.on("error", (err) => finish(job, `[bash_background:${description}] (${id}) failed to run: ${String(err)}.`));
			child.on("exit", (code, signal) => {
				const outcome = job.timedOut ? `timed out after ${job.timeout}` : exitClause(code, signal);
				finish(
					job,
					`[bash_background:${description}] (${id}) ${outcome}. ` +
						`Combined output is in ${logpath} — Read it to see the results.`,
				);
			});

			return armedResult(id, child.pid, logpath, description, `exits or reaches its ${params.timeout} timeout`);
		},
	});

	// ---- monitor ------------------------------------------------------------

	const monitor = defineTool({
		name: "monitor",
		label: "Monitor",
		description:
			"Run a shell command detached and get woken on NEW output (batched, not one turn per line). " +
			"While the agent is busy, output stays extension-local and becomes one wake after it settles; stopping " +
			"the monitor discards that undelivered batch. stdout+stderr also go to a logfile for the full stream. For watching a streaming " +
			"source (dev server, tail -F, a growing log). For a one-shot 'tell me when it's done', use " +
			"bash_background instead.",
		promptSnippet: "monitor({command, description}): run a command detached; get woken on new output (batched).",
		promptGuidelines: [
			"For streaming output (dev server, tail -F, logs). Use bash_background for finite jobs (wakes once on exit).",
			"Delivered in batches and capped per batch — Read the logpath for the complete stream.",
			"Stop with background_stop({id}); list with background_list().",
		],
		parameters: Type.Object({
			command: Type.String({ description: "The shell command to run and monitor." }),
			description: Type.Optional(Type.String({ description: "Short human-readable label (shown in notifications)." })),
			silenceWarning: Type.Optional(
				Type.String({
					description:
						'How long of NO output should trigger a one-shot "is your filter wrong?" warning. ' +
						'Unit-bearing, e.g. "5m"; "off" disables it. Default 10m. Set "off" only for a source ' +
						"that is legitimately silent for long stretches.",
				}),
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			const id = newId();
			const description = params.description?.trim() || params.command.slice(0, 60);
			let silenceMs = MONITOR_SILENCE_WARN_MS;
			const rawSilence = params.silenceWarning?.trim();
			if (rawSilence) {
				if (rawSilence.toLowerCase() === "off") {
					silenceMs = 0;
				} else {
					try {
						silenceMs = parseDurationMs(rawSilence, "silenceWarning", MAX_SILENCE_WARN_MS);
					} catch (err) {
						return errorResult(id, `Invalid silenceWarning: ${String(err instanceof Error ? err.message : err)}`);
					}
				}
			}
			let log: ReturnType<typeof createLogFile>;
			try {
				log = createLogFile(id);
			} catch (err) {
				return errorResult(id, `Failed to create logfile: ${String(err)}`);
			}
			const { logpath, logfd } = log;

			const markerPath = `${logpath}.monitor`;
			const sessionId = getSessionId(ctx) ?? currentSessionId;
			if (sessionId) currentSessionId = sessionId;

			let child: ChildProcess;
			try {
				child = spawn(
					process.execPath,
					["-e", SUPERVISOR_SOURCE, process.env.SHELL || "/bin/sh", params.command, "", "0", markerPath],
					{
						cwd: ctx.cwd,
						env: process.env,
						detached: true,
						stdio: ["ignore", "pipe", "pipe"], // capture lines ourselves
					},
				);
			} catch (err) {
				closeSync(logfd);
				return errorResult(id, `Failed to spawn: ${String(err)}`);
			}

			const job: Job = {
				id,
				kind: "monitor",
				description,
				command: params.command,
				logpath,
				pid: child.pid,
				child,
				stopped: false,
				done: false,
				sessionId,
				exitPath: markerPath,
				persisted: Boolean(sessionId),
				logfd,
				pending: [],
				pendingBytes: 0,
				carry: "",
				droppingLine: false,
				truncated: false,
			};
			jobs.set(id, job);
			if (job.persisted) syncPersistedState(sessionId);
			publishBackgroundWork();

			child.stdout?.on("data", (c: Buffer) => ingest(job, c));
			child.stderr?.on("data", (c: Buffer) => ingest(job, c));
			job.flushTimer = setInterval(() => flush(job), MONITOR_FLUSH_MS);
			armSilenceWarning(job, silenceMs);

			child.on("error", (err) => finish(job, `[monitor:${description}] (${id}) failed to run: ${String(err)}.`));
			// `close` (not `exit`) fires after stdout/stderr are fully drained, so the
			// trailing partial line and last buffered lines are captured before the
			// final wake (exit can fire while pipe data is still pending).
			child.on("close", (code, signal) => {
				if (job.carry) queueLine(job, job.carry);
				job.carry = "";
				const body = job.pending!.join("\n");
				const note = job.truncated ? "\n(some output dropped — Read the logfile for the full stream)" : "";
				const tail = body || note ? `\nFinal output:\n${body}${note}` : "";
				job.pending!.length = 0;
				job.pendingBytes = 0;
				finish(
					job,
					`[monitor:${description}] (${id}) ${exitClause(code, signal)}. Full output in ${logpath}.${tail}`,
				);
			});

			return armedResult(
				id,
				child.pid,
				logpath,
				description,
				silenceMs > 0
					? `produces output or exits (and once if it is still silent after ${formatDurationMs(silenceMs)})`
					: "produces output or exits",
			);
		},
	});

	// ---- background_stop ----------------------------------------------------

	const backgroundStop = defineTool({
		name: "background_stop",
		label: "Stop background job",
		description: "Tree-kill a running bash_background or monitor job by id. No notification is sent (the stop is intentional).",
		parameters: Type.Object({
			id: Type.String({ description: "The job id returned by bash_background/monitor (e.g. bg-0)." }),
		}),
		async execute(_id, params, _signal, _onUpdate, _ctx) {
			const job = stopJob(params.id);
			if (!job) {
				return {
					content: [{ type: "text", text: `No live job with id ${params.id}.` }],
					details: { id: params.id, stopped: false },
				};
			}
			return {
				content: [
					{ type: "text", text: `Stopped ${params.id} ("${job.description}"). Output remains in ${job.logpath}.` },
				],
				details: { id: params.id, stopped: true, logpath: job.logpath },
			};
		},
	});

	// ---- background_list ----------------------------------------------------

	const backgroundList = defineTool({
		name: "background_list",
		label: "List background jobs",
		description: "List the currently running bash_background and monitor jobs (id, kind, pid, logfile).",
		parameters: Type.Object({}),
		async execute(_id, _params, _signal, _onUpdate, _ctx) {
			const live = [...jobs.values()];
			if (live.length === 0) {
				return { content: [{ type: "text", text: "No background jobs running." }], details: { jobs: [] } };
			}
			const lines = live.map((j) => `${j.id}  [${j.kind}]  pid ${j.pid}  "${j.description}"  -> ${j.logpath}`);
			return {
				content: [{ type: "text", text: `Running jobs:\n${lines.join("\n")}` }],
				details: {
					jobs: live.map((j) => ({
						id: j.id,
						kind: j.kind,
						pid: j.pid,
						description: j.description,
						logpath: j.logpath,
					})),
				},
			};
		},
	});

	// ---- shared result builders --------------------------------------------

	function errorResult(id: string, message: string) {
		return { content: [{ type: "text" as const, text: message }], details: { id, error: true } };
	}

	function armedResult(id: string, pid: number | undefined, logpath: string, description: string, wakeWhen: string) {
		return {
			content: [
				{
					type: "text" as const,
					text:
						`Job armed: ${id} ("${description}"). PID ${pid}. Output streaming to ${logpath}. ` +
						`You'll be notified when it ${wakeWhen}; Read the logfile anytime to check progress.`,
				},
			],
			details: { id, pid, logpath },
		};
	}

	pi.registerTool(bashBackground);
	pi.registerTool(monitor);
	pi.registerTool(backgroundStop);
	pi.registerTool(backgroundList);

	function reattachPersistedJobs(sessionId: string) {
		const entries = readPersistedState(sessionId);
		if (entries.length === 0) return;

		let queuedOfflineWake = false;
		for (const entry of entries) {
			if (entry.kind === "monitor" || entry.deadlineMs === undefined) continue;
			const match = /^bg-(\d+)$/.exec(entry.id);
			if (match) seq = Math.max(seq, Number(match[1]) + 1);
			if (jobs.has(entry.id) || pendingAckJobs.has(entry.id)) continue;

			const queueOfflineWake = (text: string) => {
				pendingAckJobs.set(entry.id, { sessionId, entry });
				deferredWakes.push({ jobId: entry.id, text });
				queuedOfflineWake = true;
			};

			const existing = readExitRecord(entry.exitPath);
			if (existing) {
				queueOfflineWake(formatBackgroundExit(entry.description, entry.id, entry.logpath, entry.timeout, existing));
				continue;
			}
			if (!isSupervisorAlive(entry.pid, entry.exitPath)) {
				const raced = readExitRecord(entry.exitPath);
				if (raced) {
					queueOfflineWake(formatBackgroundExit(entry.description, entry.id, entry.logpath, entry.timeout, raced));
				} else {
					queueOfflineWake(
						`[bash_background:${entry.description}] (${entry.id}) exited while session was offline ` +
							`(exit status unavailable). Combined output is in ${entry.logpath} — Read it to see the results.`,
					);
				}
				continue;
			}

			const job: Job = {
				id: entry.id,
				kind: "background",
				description: entry.description,
				command: entry.command,
				logpath: entry.logpath,
				pid: entry.pid,
				stopped: false,
				done: false,
				timeout: entry.timeout,
				sessionId,
				exitPath: entry.exitPath,
				deadlineMs: entry.deadlineMs,
				persisted: true,
			};
			jobs.set(entry.id, job);

			const deadlineMs = entry.deadlineMs;
			job.timeoutHandle = setTimeout(() => {
				if (job.done) return;
				job.timedOut = true;
				killTree(job);
			}, Math.max(0, deadlineMs - Date.now()));
			job.timeoutHandle.unref();

			job.pollTimer = setInterval(() => {
				if (job.done || job.stopped) return;
				const rec = readExitRecord(entry.exitPath);
				if (rec) {
					finish(
						job,
						formatBackgroundExit(job.description, job.id, job.logpath, entry.timeout, {
							...rec,
							timedOut: rec.timedOut || job.timedOut,
						}),
					);
					return;
				}
				if (!isSupervisorAlive(entry.pid, entry.exitPath)) {
					const raced = readExitRecord(entry.exitPath);
					if (raced) {
						finish(
							job,
							formatBackgroundExit(job.description, job.id, job.logpath, entry.timeout, {
								...raced,
								timedOut: raced.timedOut || job.timedOut,
							}),
						);
					} else if (job.timedOut) {
						finish(
							job,
							`[bash_background:${job.description}] (${job.id}) timed out after ${entry.timeout}. ` +
								`Combined output is in ${job.logpath} — Read it to see the results.`,
						);
					} else {
						finish(
							job,
							`[bash_background:${job.description}] (${job.id}) exited (exit status unavailable). ` +
								`Combined output is in ${job.logpath} — Read it to see the results.`,
						);
					}
				}
			}, REATTACH_POLL_MS);
			job.pollTimer.unref();
		}

		syncPersistedState(sessionId);
		publishBackgroundWork();
		if (queuedOfflineWake) armPump(50);
	}

	pi.on("session_start", (_event, ctx) => {
		currentSessionId = getSessionId(ctx);
		if (currentSessionId) reattachPersistedJobs(currentSessionId);
	});

	// Clean up monitors and ephemeral jobs; leave persisted finite bash_background
	// supervisors alive so they can re-attach when the session resumes or reloads.
	pi.on("session_shutdown", () => {
		deferredWakes.length = 0;
		pendingAckJobs.clear();
		inFlight = [];
		inFlightId = undefined;
		sawAgentStartSinceSend = false;
		if (pumpTimer !== undefined) {
			clearTimeout(pumpTimer);
			pumpTimer = undefined;
		}
		const prunedMonitorSessions = new Set<string>();
		for (const [id, job] of jobs.entries()) {
			if (job.timeoutHandle) clearTimeout(job.timeoutHandle);
			if (job.killHandle) clearTimeout(job.killHandle);
			if (job.flushTimer) clearInterval(job.flushTimer);
			if (job.silenceHandle) clearTimeout(job.silenceHandle);
			if (job.pollTimer) clearInterval(job.pollTimer);
			if (job.kind === "background" && job.persisted) {
				job.child?.removeAllListeners();
				job.child?.unref();
				continue;
			}
			job.stopped = true;
			if (job.pending) job.pending.length = 0;
			closeLog(job);
			killTree(job, true);
			jobs.delete(id);
			if (job.persisted && job.sessionId) prunedMonitorSessions.add(job.sessionId);
		}
		for (const sid of prunedMonitorSessions) syncPersistedState(sid);
		jobs.clear();
		publishBackgroundWork();
	});
}
