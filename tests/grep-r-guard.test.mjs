import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import grepRGuard, {
	detectRecursiveGrep,
	detectShellAntipatterns,
	WARNING_PREFIX,
} from "../extensions/grep-r-guard.ts";

function registerHandler() {
	let handler;
	grepRGuard({
		on(event, fn) {
			if (event === "tool_result") handler = fn;
		},
	});
	return handler;
}

test("detects real timed-out grep -r/-R and find-grep commands from transcripts", () => {
	const cases = [
		['grep -rn "from_api_record" lib/tax | head -20', "grep-r"],
		['grep -rln "source_egress\\|api_keys_probe" docs lib apps test', "grep-r"],
		['grep -R "class StripLinePort" -n /Users/fab/dev', "grep-r"],
		['grep -rls "tag:devices" ~/dev ~/.config | grep -vE "node_modules|\\.git/"', "grep-r"],
		["cd /Users/fab/dev/crypto/jnb && LC_ALL=C /usr/bin/grep -Irl foo .", "grep-r"],
		["timeout 30 grep --recursive foo /tmp/kcode", "grep-r"],
		["egrep --dereference-recursive 'foo|bar' src/", "grep-r"],
		["grep -d recurse foo .", "grep-r"],
		["grep --directories=recurse foo .", "grep-r"],
		['find /Users/fab/dev -name "*.py" -exec grep -n "foo" {} +', "find-exec-grep"],
		["find src -type f -print0 | xargs -0 -P 4 grep -n foo", "find-xargs-grep"],
	];
	for (const [cmd, expectedKind] of cases) {
		const match = detectRecursiveGrep(cmd);
		assert.ok(match, `expected match for: ${cmd}`);
		assert.equal(match.kind, expectedKind, cmd);
	}
});

test("detects unbounded find and ignores bounded find (-maxdepth <= 4 or -prune)", () => {
	const bad = [
		'find / -name panelize_ui.py -path "*kikit*" 2>/dev/null',
		'find /Users/fab/dev /Users/fab/Documents -name "*.kicad_pcb" -size +100k',
		"find . -name '*.ts' | head -20",
		"find /Users/fab/dev -maxdepth 10 -name '*.py'",
	];
	for (const cmd of bad) {
		const kinds = detectShellAntipatterns(cmd).map((m) => m.kind);
		assert.deepEqual(kinds, ["unbounded-find"], cmd);
	}

	const ok = [
		"find /Users/fab/dev -maxdepth 3 -name '.git'",
		"find . -maxdepth 4 -type f",
		"find . -name node_modules -prune -o -name '*.ts' -print",
		"fd -e ts",
	];
	for (const cmd of ok) {
		assert.deepEqual(detectShellAntipatterns(cmd), [], `unexpected match for: ${cmd}`);
	}
});

test("detects sleep polling (>= 5s) and ignores short settle sleeps (< 5s)", () => {
	const bad = [
		["sleep 5", 5],
		["sleep 45; cat /tmp/job.log", 45],
		["while true; do sleep 10; ps aux; done", 10],
		["sleep 1m", 60],
		["sleep 2 4", 6],
	];
	for (const [cmd, expectedSeconds] of bad) {
		const matches = detectShellAntipatterns(cmd);
		assert.equal(matches.length, 1, cmd);
		assert.equal(matches[0].kind, "sleep-poll", cmd);
		assert.equal(matches[0].seconds, expectedSeconds, cmd);
	}

	const ok = [
		"sleep 0.2",
		"sleep 1 && curl http://localhost:3000/health",
		"sleep 4",
		'echo "sleep 60"',
	];
	for (const cmd of ok) {
		assert.deepEqual(detectShellAntipatterns(cmd), [], `unexpected match for: ${cmd}`);
	}
});

test("reports multiple distinct antipatterns in a single command", () => {
	const kinds = detectShellAntipatterns("sleep 15 && find . -name '*.py' && grep -rn foo src/").map((m) => m.kind);
	assert.deepEqual(kinds, ["sleep-poll", "unbounded-find", "grep-r"]);
});

test("ignores safe commands, rg, git grep, non-recursive grep, and quoted mentions", () => {
	const safe = [
		'rg -n "from_api_record" lib/tax',
		'rg -r "replacement" "pattern" src/',
		'git grep -n "registerTool"',
		'grep -n "foo" file.txt',
		'grep -e "-r" file.txt',
		'grep -f patterns-r.txt file.txt',
		'cat app.log | grep -i error | head -20',
		'echo "never run grep -r on ~/dev"',
		'rg "grep -r" ~/.pi/agent/AGENTS.md',
		"# grep -rn foo .",
		"",
	];
	for (const cmd of safe) {
		assert.deepEqual(detectShellAntipatterns(cmd), [], `unexpected match for: ${cmd}`);
	}
});

test("monotonicity: adding exclusions, wrappers, or pipes never suppresses the warning", () => {
	const variants = [
		"grep -r foo .",
		"grep -r --exclude-dir=.git foo .",
		"grep -rn --exclude-dir=.git --exclude-dir=node_modules foo . | head -50",
		"env LC_ALL=C timeout 120 nice -n 5 /usr/bin/grep -rn foo .",
		"cd /tmp && (grep -R foo /Users/fab/dev || true)",
	];
	for (const cmd of variants) {
		assert.equal(detectRecursiveGrep(cmd)?.kind, "grep-r", cmd);
	}
});

test("tool_result appends a non-blocking warning for bash, bash_background, and shell ctx_execute", () => {
	const handler = registerHandler();
	assert.equal(typeof handler, "function");

	const okRes = handler({
		toolName: "bash",
		input: { command: 'grep -rn "foo" src/' },
		content: [{ type: "text", text: "src/a.ts:1:foo" }],
		isError: false,
	});
	assert.equal(okRes.content.length, 2);
	assert.equal(okRes.content[0].text, "src/a.ts:1:foo");
	assert.match(okRes.content[1].text, new RegExp(WARNING_PREFIX.replace(/[[\]]/g, "\\$&")));
	assert.match(okRes.content[1].text, /rg/);

	// Also warns on timed-out / errored runs
	const errRes = handler({
		toolName: "bash",
		input: { command: 'grep -rn "foo" lib/tax' },
		content: [{ type: "text", text: "Command timed out after 120 seconds" }],
		isError: true,
	});
	assert.equal(errRes.content.length, 2);
	assert.match(errRes.content[1].text, /grep-r-guard/);

	// Covers unbounded find and sleep polling
	const findRes = handler({
		toolName: "bash",
		input: { command: "find ~/dev -name '*.ts'" },
		content: [],
		isError: false,
	});
	assert.match(findRes.content[0].text, /unbounded `find`/);

	const sleepRes = handler({
		toolName: "bash",
		input: { command: "sleep 30; cat /tmp/out.log" },
		content: [],
		isError: false,
	});
	assert.match(sleepRes.content[0].text, /bash_background/);

	// Covers bash_background and shell ctx_execute, ignores python ctx_execute and non-bash tools
	assert.ok(
		handler({
			toolName: "bash_background",
			input: { command: "grep -R foo ~/dev" },
			content: [],
			isError: false,
		}),
	);
	assert.ok(
		handler({
			toolName: "ctx_execute",
			input: { language: "bash", code: "grep -rn foo ." },
			content: [],
			isError: false,
		}),
	);
	assert.equal(
		handler({
			toolName: "ctx_execute",
			input: { language: "python", code: 'os.system("grep -rn foo .")' },
			content: [],
			isError: false,
		}),
		undefined,
	);
	assert.equal(
		handler({
			toolName: "grep",
			input: { pattern: "grep -r" },
			content: [],
			isError: false,
		}),
		undefined,
	);
	assert.equal(handler({ toolName: "bash", input: undefined, content: [], isError: false }), undefined);
});

test("loads cleanly through an external symlink (pi install path)", async () => {
	const { loadExtensions } = await import(
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js"
	);
	const dir = await mkdtemp(join(tmpdir(), "pi-grep-r-guard-"));
	try {
		const installed = join(dir, "grep-r-guard.ts");
		await symlink(fileURLToPath(new URL("../extensions/grep-r-guard.ts", import.meta.url)), installed);
		const result = await loadExtensions([installed], dir);
		assert.deepEqual(result.errors, []);
		assert.equal(result.extensions.length, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
