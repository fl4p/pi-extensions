/**
 * grep-r-guard — warn on slow/wasteful shell patterns in pi tool calls:
 *   1. Recursive `grep -r`/`-R` (`egrep`/`fgrep`/`ggrep`, `--recursive`, `-d recurse`)
 *      and `find ... -exec grep` / `find ... | xargs grep`
 *   2. Unbounded `find` (no `-maxdepth` / `-prune`) — ignores `.gitignore`
 *   3. `sleep` polling (`>= 5s`) — wastes wall-clock time and turns
 *
 * Non-blocking: appends a short warning to `tool_result` content so the model sees it on both
 * successful and timed-out runs. Pure in-memory shell tokenization (no subprocesses).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SHELL_LANGS = new Set(["shell", "bash", "sh", "zsh"]);
const GREP_VERBS = new Set(["grep", "egrep", "fgrep", "ggrep"]);
const WRAPPER_VERBS = new Set(["command", "env", "nohup", "sudo", "time", "nice", "builtin"]);
const SHELL_PREFIX_KEYWORDS = new Set(["!", "if", "then", "else", "elif", "do", "while", "until"]);
const GREP_OPTS_WITH_ARG = new Set(["e", "f", "m", "A", "B", "C", "D", "d"]);
const XARGS_OPTS_WITH_ARG = new Set(["I", "J", "L", "n", "P", "R", "S", "s", "d", "E", "a"]);

export const SLEEP_WARN_SECONDS = 5;
export const FIND_BOUNDED_MAXDEPTH = 4;

export type ShellAntipatternKind =
	| "grep-r"
	| "find-exec-grep"
	| "find-xargs-grep"
	| "unbounded-find"
	| "sleep-poll";

export interface ShellAntipatternMatch {
	kind: ShellAntipatternKind;
	verb: string;
	seconds?: number;
}

export type RecursiveGrepMatch = ShellAntipatternMatch;

export const WARNING_PREFIX = "[grep-r-guard] Warning:";

export function warningMessage(match: ShellAntipatternMatch): string {
	switch (match.kind) {
		case "grep-r":
			return (
				`${WARNING_PREFIX} recursive shell \`${match.verb} -r/-R\` ignores \`.gitignore\` and can time out on untracked data, ` +
				`\`node_modules/\`, or build artifacts. Prefer the \`grep\` tool, \`rg\`, or \`git grep\`.`
			);
		case "find-exec-grep":
			return (
				`${WARNING_PREFIX} \`find ... -exec grep\` ignores \`.gitignore\` and can time out on untracked data, ` +
				`\`node_modules/\`, or build artifacts. Prefer the \`grep\` tool, \`rg\`, or \`git grep\`.`
			);
		case "find-xargs-grep":
			return (
				`${WARNING_PREFIX} \`find ... | xargs grep\` ignores \`.gitignore\` and can time out on untracked data, ` +
				`\`node_modules/\`, or build artifacts. Prefer the \`grep\` tool, \`rg\`, or \`git grep\`.`
			);
		case "unbounded-find":
			return (
				`${WARNING_PREFIX} unbounded \`find\` (without \`-maxdepth <= ${FIND_BOUNDED_MAXDEPTH}\` or \`-prune\`) ignores \`.gitignore\` ` +
				`and can walk \`node_modules/\`, \`.git/\`, or large data dirs. Prefer \`fd\`, the \`find\` tool, or add \`-maxdepth\`/\`-prune\`.`
			);
		case "sleep-poll":
			return (
				`${WARNING_PREFIX} shell \`sleep\` polling (${match.seconds}s) wastes wall-clock time and turns. ` +
				`For long-running jobs, use \`bash_background\` (wakes on exit) or \`monitor\` (wakes on output).`
			);
	}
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
			if (
				c === " " ||
				c === "\t" ||
				c === "\r" ||
				c === "\n" ||
				c === ";" ||
				c === "|" ||
				c === "&" ||
				c === "(" ||
				c === ")" ||
				c === "`"
			) {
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
		if (!t.quoted && SHELL_PREFIX_KEYWORDS.has(t.text)) {
			idx++;
			continue;
		}
		if (isEnvAssignment(t)) {
			idx++;
			continue;
		}
		const base = basename(t.text);
		if (WRAPPER_VERBS.has(base)) {
			idx++;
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

function isBoundedFind(args: Token[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const text = args[i].text;
		if (text === "-prune") return true;
		if (text === "-maxdepth") {
			const raw = args[i + 1]?.text;
			if (raw !== undefined && /^[0-9]+$/.test(raw)) {
				const depth = Number(raw);
				if (depth <= FIND_BOUNDED_MAXDEPTH) return true;
			}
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

const SLEEP_UNIT_SECONDS: Record<string, number> = {
	"": 1,
	s: 1,
	m: 60,
	h: 3600,
	d: 86400,
};

function parseSleepSeconds(args: Token[]): number | undefined {
	let total = 0;
	let parsedAny = false;
	for (const t of args) {
		if (t.text.startsWith("-")) continue;
		const m = /^([0-9]+(?:\.[0-9]+)?|\.[0-9]+)([smhd])?$/.exec(t.text);
		if (!m) continue;
		const val = Number(m[1]) * SLEEP_UNIT_SECONDS[m[2] ?? ""];
		if (Number.isFinite(val) && val > 0) {
			total += val;
			parsedAny = true;
		}
	}
	return parsedAny ? total : undefined;
}

export function detectShellAntipatterns(command: string): ShellAntipatternMatch[] {
	if (!command || command.trim() === "") return [];
	const tokens = tokenizeShell(command);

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

	const matches: ShellAntipatternMatch[] = [];
	const seenKinds = new Set<ShellAntipatternKind>();
	const record = (match: ShellAntipatternMatch) => {
		if (!seenKinds.has(match.kind)) {
			seenKinds.add(match.kind);
			matches.push(match);
		}
	};

	for (const pipeline of pipelines) {
		let pendingUnboundedFind = false;
		let sawFind = false;
		for (const rawCmd of pipeline) {
			const cmd = unwrapCommand(rawCmd);
			if (cmd.length === 0) continue;
			const verb = basename(cmd[0].text);
			const args = cmd.slice(1);

			if (verb === "git") continue;
			if (GREP_VERBS.has(verb) && hasRecursiveGrepFlag(args)) {
				record({ kind: "grep-r", verb });
				continue;
			}
			if (verb === "find") {
				if (isFindExecGrep(args)) {
					record({ kind: "find-exec-grep", verb: "find" });
				} else {
					sawFind = true;
					if (!isBoundedFind(args)) pendingUnboundedFind = true;
				}
				continue;
			}
			if (sawFind && verb === "xargs" && isXargsGrep(args)) {
				record({ kind: "find-xargs-grep", verb: "xargs" });
				pendingUnboundedFind = false;
				continue;
			}
			if (verb === "sleep") {
				const seconds = parseSleepSeconds(args);
				if (seconds !== undefined && seconds >= SLEEP_WARN_SECONDS) {
					record({ kind: "sleep-poll", verb: "sleep", seconds });
				}
			}
		}
		if (pendingUnboundedFind) {
			record({ kind: "unbounded-find", verb: "find" });
		}
	}

	return matches;
}

export function detectRecursiveGrep(command: string): RecursiveGrepMatch | undefined {
	return detectShellAntipatterns(command).find(
		(m) => m.kind === "grep-r" || m.kind === "find-exec-grep" || m.kind === "find-xargs-grep",
	);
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
			const matches = detectShellAntipatterns(command);
			if (matches.length === 0) return undefined;
			return {
				content: [...event.content, { type: "text" as const, text: matches.map(warningMessage).join("\n") }],
			};
		} catch {
			return undefined;
		}
	});
}
