/**
 * grep-r-guard — warn when a shell tool call runs recursive `grep -r`/`-R` or `find ... grep`.
 *
 * Across 10,503 local agent sessions (Claude Code, Pi, OpenCode, Codex), 100% of explicit grep
 * timeouts (53/53) were shell `grep -r`/`-R` (51) or `find -exec grep` (2) in Pi — zero timeouts
 * occurred on `rg`, `git grep`, or dedicated grep tools. Recursive `grep` ignores `.gitignore`
 * and scans untracked data dumps, `node_modules/`, and build outputs until the 2m timeout kills it.
 *
 * Non-blocking: appends a short warning to `tool_result` content so the model sees it on both
 * successful and timed-out runs. Pure in-memory shell tokenization (no subprocesses).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SHELL_LANGS = new Set(["shell", "bash", "sh", "zsh"]);
const GREP_VERBS = new Set(["grep", "egrep", "fgrep", "ggrep"]);
const WRAPPER_VERBS = new Set(["command", "env", "nohup", "sudo", "time", "nice", "builtin"]);
const GREP_OPTS_WITH_ARG = new Set(["e", "f", "m", "A", "B", "C", "D", "d"]);
const XARGS_OPTS_WITH_ARG = new Set(["I", "J", "L", "n", "P", "R", "S", "s", "d", "E", "a"]);

export interface RecursiveGrepMatch {
	kind: "grep-r" | "find-exec-grep" | "find-xargs-grep";
	verb: string;
}

export const WARNING_PREFIX = "[grep-r-guard] Warning:";

export function warningMessage(match: RecursiveGrepMatch): string {
	const what =
		match.kind === "grep-r"
			? `recursive shell \`${match.verb} -r/-R\``
			: match.kind === "find-exec-grep"
				? "`find ... -exec grep`"
				: "`find ... | xargs grep`";
	return (
		`${WARNING_PREFIX} ${what} ignores \`.gitignore\` and can time out on untracked data, ` +
		`\`node_modules/\`, or build artifacts. Prefer the \`grep\` tool, \`rg\`, or \`git grep\`.`
	);
}

interface Token {
	text: string;
	quoted: boolean;
	op: boolean;
}

function tokenizeShell(command: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	const n = command.length;

	while (i < n) {
		const ch = command[i];
		if (ch === " " || ch === "\t" || ch === "\r") {
			i++;
			continue;
		}
		if (ch === "#") {
			while (i < n && command[i] !== "\n") i++;
			continue;
		}
		if (ch === "\n" || ch === ";" || ch === "(" || ch === ")" || ch === "`") {
			tokens.push({ text: ch, quoted: false, op: true });
			i++;
			continue;
		}
		if (ch === "|" || ch === "&") {
			if (command[i + 1] === ch) {
				tokens.push({ text: ch + ch, quoted: false, op: true });
				i += 2;
			} else {
				tokens.push({ text: ch, quoted: false, op: true });
				i++;
			}
			continue;
		}

		let text = "";
		let quoted = false;
		while (i < n) {
			const c = command[i];
			if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === "`") {
				break;
			}
			if (c === "\\" && i + 1 < n) {
				text += command[i + 1];
				i += 2;
				continue;
			}
			if (c === "'") {
				quoted = true;
				i++;
				while (i < n && command[i] !== "'") {
					text += command[i++];
				}
				if (i < n) i++;
				continue;
			}
			if (c === '"') {
				quoted = true;
				i++;
				while (i < n && command[i] !== '"') {
					if (command[i] === "\\" && i + 1 < n) {
						text += command[i + 1];
						i += 2;
					} else {
						text += command[i++];
					}
				}
				if (i < n) i++;
				continue;
			}
			text += c;
			i++;
		}
		if (text.length > 0) {
			tokens.push({ text, quoted, op: false });
		}
	}
	return tokens;
}

function basename(cmd: string): string {
	const slash = cmd.lastIndexOf("/");
	return slash >= 0 ? cmd.slice(slash + 1) : cmd;
}

function isEnvAssignment(token: Token): boolean {
	return !token.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(token.text);
}

function unwrapCommand(tokens: Token[]): Token[] {
	let idx = 0;
	while (idx < tokens.length) {
		const t = tokens[idx];
		if (isEnvAssignment(t)) {
			idx++;
			continue;
		}
		const base = basename(t.text);
		if (WRAPPER_VERBS.has(base)) {
			idx++;
			// Skip wrapper flags (e.g. `env -i`, `nice -n 10`, `sudo -u user`)
			while (idx < tokens.length && !tokens[idx].quoted && tokens[idx].text.startsWith("-")) {
				const flag = tokens[idx].text;
				idx++;
				if ((flag === "-n" || flag === "-u") && idx < tokens.length) idx++;
			}
			continue;
		}
		if (base === "timeout" || base === "gtimeout") {
			idx++;
			while (idx < tokens.length && !tokens[idx].quoted && tokens[idx].text.startsWith("-")) {
				const flag = tokens[idx].text;
				idx++;
				if ((flag === "-s" || flag === "-k") && idx < tokens.length) idx++;
			}
			// Skip duration argument
			if (idx < tokens.length) idx++;
			continue;
		}
		break;
	}
	return tokens.slice(idx);
}

function hasRecursiveGrepFlag(args: Token[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const t = args[i];
		if (t.text === "--") break;
		if (!t.text.startsWith("-") || t.text === "-") continue;

		if (t.text.startsWith("--")) {
			if (
				t.text === "--recursive" ||
				t.text === "--dereference-recursive" ||
				t.text === "--directories=recurse"
			) {
				return true;
			}
			if (t.text === "--directories" && args[i + 1]?.text === "recurse") {
				return true;
			}
			if (
				t.text === "--regexp" ||
				t.text === "--file" ||
				t.text === "--max-count" ||
				t.text === "--after-context" ||
				t.text === "--before-context" ||
				t.text === "--context" ||
				t.text === "--devices" ||
				t.text === "--directories"
			) {
				i++;
			}
			continue;
		}

		// Short option cluster, e.g. -rn, -Irl, -efoo-r, -drecurse
		const cluster = t.text.slice(1);
		for (let j = 0; j < cluster.length; j++) {
			const c = cluster[j];
			if (c === "r" || c === "R") return true;
			if (GREP_OPTS_WITH_ARG.has(c)) {
				const inlineArg = cluster.slice(j + 1);
				if (c === "d") {
					const val = inlineArg || args[i + 1]?.text;
					if (val === "recurse") return true;
				}
				if (inlineArg.length === 0) i++;
				break;
			}
		}
	}
	return false;
}

function isFindExecGrep(args: Token[]): boolean {
	for (let i = 0; i < args.length; i++) {
		if (args[i].text === "-exec" || args[i].text === "-execdir") {
			const cmd = args[i + 1];
			if (cmd && GREP_VERBS.has(basename(cmd.text))) return true;
		}
	}
	return false;
}

function isXargsGrep(args: Token[]): boolean {
	let i = 0;
	while (i < args.length) {
		const t = args[i];
		if (t.text === "--") {
			i++;
			break;
		}
		if (!t.text.startsWith("-") || t.text === "-") break;
		if (t.text.startsWith("--")) {
			if (
				t.text === "--max-args" ||
				t.text === "--max-procs" ||
				t.text === "--replace" ||
				t.text === "--delimiter" ||
				t.text === "--eof" ||
				t.text === "--arg-file"
			) {
				i++;
			}
			i++;
			continue;
		}
		const cluster = t.text.slice(1);
		let consumedNext = false;
		for (let j = 0; j < cluster.length; j++) {
			if (XARGS_OPTS_WITH_ARG.has(cluster[j])) {
				if (j === cluster.length - 1) consumedNext = true;
				break;
			}
		}
		i += consumedNext ? 2 : 1;
	}
	const target = args[i];
	return Boolean(target && GREP_VERBS.has(basename(target.text)));
}

export function detectRecursiveGrep(command: string): RecursiveGrepMatch | undefined {
	if (!command || command.trim() === "") return undefined;
	const tokens = tokenizeShell(command);

	// Split into command-list segments (`;`, `&&`, `||`, `\n`, `(`, `)`, `` ` ``), preserving `|` pipelines.
	const pipelines: Token[][][] = [];
	let currentPipeline: Token[][] = [];
	let currentCmd: Token[] = [];

	const flushCmd = () => {
		if (currentCmd.length > 0) {
			currentPipeline.push(currentCmd);
			currentCmd = [];
		}
	};
	const flushPipeline = () => {
		flushCmd();
		if (currentPipeline.length > 0) {
			pipelines.push(currentPipeline);
			currentPipeline = [];
		}
	};

	for (const tok of tokens) {
		if (tok.op) {
			if (tok.text === "|") {
				flushCmd();
			} else {
				flushPipeline();
			}
		} else {
			currentCmd.push(tok);
		}
	}
	flushPipeline();

	for (const pipeline of pipelines) {
		let sawFind = false;
		for (const rawCmd of pipeline) {
			const cmd = unwrapCommand(rawCmd);
			if (cmd.length === 0) continue;
			const verb = basename(cmd[0].text);
			const args = cmd.slice(1);

			if (verb === "git") continue;
			if (GREP_VERBS.has(verb) && hasRecursiveGrepFlag(args)) {
				return { kind: "grep-r", verb };
			}
			if (verb === "find") {
				if (isFindExecGrep(args)) {
					return { kind: "find-exec-grep", verb: "find" };
				}
				sawFind = true;
				continue;
			}
			if (sawFind && verb === "xargs" && isXargsGrep(args)) {
				return { kind: "find-xargs-grep", verb: "xargs" };
			}
		}
	}

	return undefined;
}

function commandOf(toolName: string, input: Record<string, unknown> | undefined): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	if (toolName === "bash" || toolName === "bash_background") {
		return typeof input.command === "string" ? input.command : undefined;
	}
	if (toolName === "ctx_execute" && typeof input.code === "string") {
		const lang = typeof input.language === "string" ? input.language.toLowerCase() : "";
		return SHELL_LANGS.has(lang) ? input.code : undefined;
	}
	return undefined;
}

export default function grepRGuard(pi: ExtensionAPI) {
	pi.on("tool_result", (event) => {
		try {
			const command = commandOf(event.toolName, event.input as Record<string, unknown> | undefined);
			if (!command) return undefined;
			const match = detectRecursiveGrep(command);
			if (!match) return undefined;
			return {
				content: [...event.content, { type: "text" as const, text: warningMessage(match) }],
			};
		} catch {
			return undefined;
		}
	});
}
