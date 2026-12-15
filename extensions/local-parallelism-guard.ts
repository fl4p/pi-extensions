/**
 * local-parallelism-guard — block wide local parallel batch runs from pi, as Claude Code does.
 *
 * On 2026-11-24 load reached ~200 on the 11-core Mac: several agents each ran `pytest -n 3/4` or
 * `xargs -P 4 <sim>` locally; one of the sim sweeps came from a pi agent. Claude Code blocks such
 * commands with the PreToolUse hook ~/.claude/hooks/local-parallelism-guard.py. pi reads no Claude
 * Code hooks, so this extension hands every shell command to that same script (one copy of the
 * rule): exit 2 blocks the call with the script's stderr as the reason, anything else allows it.
 *
 * Covered tools: `bash`, `bash_background` (input.command), and context-mode `ctx_execute` with a
 * shell language (input.code).
 *
 * Fails open: a missing script, spawn error, timeout (3 s) or other exit code allows the call,
 * because a broken guard must not stop every shell command. Nothing throws out of the handler
 * (a throwing `tool_call` handler would block the tool).
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SCRIPT = join(homedir(), ".claude", "hooks", "local-parallelism-guard.py");
const TIMEOUT_MS = 3_000;
const SHELL_LANGS = new Set(["shell", "bash", "sh", "zsh"]);

function commandOf(toolName: string, input: Record<string, unknown>): string | undefined {
	if (toolName === "bash" || toolName === "bash_background") {
		return typeof input.command === "string" ? input.command : undefined;
	}
	if (toolName === "ctx_execute" && typeof input.code === "string") {
		const lang = typeof input.language === "string" ? input.language.toLowerCase() : "";
		return SHELL_LANGS.has(lang) ? input.code : undefined;
	}
	return undefined;
}

export function runGuard(command: string, cwd: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		let done = false;
		const err: Buffer[] = [];
		const finish = (v: string | undefined) => {
			if (!done) {
				done = true;
				clearTimeout(timer);
				resolve(v);
			}
		};
		let child;
		try {
			child = spawn(SCRIPT, [], { shell: false, stdio: ["pipe", "ignore", "pipe"] });
		} catch {
			return resolve(undefined);
		}
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {}
			finish(undefined);
		}, TIMEOUT_MS);
		timer.unref();
		child.once("error", () => finish(undefined));
		child.stdin?.on("error", () => {});
		child.stderr?.on("data", (c: Buffer) => err.push(c));
		child.once("close", (code) => {
			finish(code === 2 ? Buffer.concat(err).toString("utf8").trim() || "blocked by local-parallelism-guard" : undefined);
		});
		child.stdin?.end(JSON.stringify({ tool_name: "Bash", cwd, tool_input: { command } }));
	});
}

export default function localParallelismGuard(pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		try {
			const command = commandOf(event.toolName, event.input as Record<string, unknown>);
			if (!command || command.trim() === "") return undefined;
			const reason = await runGuard(command, (ctx as { cwd?: string }).cwd ?? process.cwd());
			if (reason) return { block: true, reason };
		} catch {
			// allow
		}
		return undefined;
	});
}
