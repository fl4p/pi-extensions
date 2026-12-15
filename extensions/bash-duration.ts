import { Text } from "@earendil-works/pi-tui";
import { createBashToolDefinition, defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const FOREGROUND_MAX_SECONDS = 2 * 60;
const DURATION_PATTERN = "^[0-9]+(?:\\.[0-9]+)?(?:ms|s|m|h)$";
const DURATION_RE = /^([0-9]+(?:\.[0-9]+)?)(ms|s|m|h)$/;
const SECONDS_PER_UNIT = {
	ms: 1 / 1000,
	s: 1,
	m: 60,
	h: 60 * 60,
} as const;

export function parseDurationSeconds(duration: string): number {
	const match = DURATION_RE.exec(duration);
	if (!match) {
		throw new Error('Invalid timeout: use an explicit duration such as "90s", "2m", or "500ms"');
	}

	const seconds = Number(match[1]) * SECONDS_PER_UNIT[match[2] as keyof typeof SECONDS_PER_UNIT];
	if (!Number.isFinite(seconds) || seconds <= 0) {
		throw new Error("Invalid timeout: duration must be greater than zero");
	}
	return seconds;
}

function backgroundGuidance(timeout: string | undefined): string {
	const suggested = timeout ?? "2h";
	return (
		`Foreground bash is limited to 2 minutes. Run commands expected to take longer with ` +
		`bash_background({ command, timeout: "${suggested}" }) — it runs detached and wakes you ` +
		`when the job exits (or use monitor for streaming commands).`
	);
}

export function foregroundTimeout(duration: string | undefined): number {
	const timeout = duration === undefined ? FOREGROUND_MAX_SECONDS : parseDurationSeconds(duration);
	if (timeout > FOREGROUND_MAX_SECONDS) {
		throw new Error(
			`Requested foreground timeout "${duration}" exceeds the 2-minute foreground limit. ` +
				backgroundGuidance(duration),
		);
	}
	return timeout;
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to execute" }),
	timeout: Type.Optional(
		Type.String({
			pattern: DURATION_PATTERN,
			description:
				'Unit-bearing timeout such as "90s", "2m", or "500ms" (optional, maximum 2m; defaults to 2m)',
		}),
	),
});

export default function (pi: ExtensionAPI) {
	const bash = defineTool({
		name: "bash",
		label: "bash",
		description:
			"Execute a bash command in the current working directory. Returns stdout and stderr. " +
			"Output is truncated to the last 2000 lines or 50KB. Foreground calls are limited to 2 minutes " +
			'(default 2m); use bash_background for anything expected to take longer. Use an optional ' +
			'unit-bearing timeout such as "90s" or "2m"; bare numeric timeouts are invalid.',
		promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
		promptGuidelines: [
			'For bash timeouts, use a unit-bearing string such as "90s", "2m", or "500ms"; never use a bare number.',
			"Foreground bash is capped at 2m. Use bash_background for commands expected to run longer (it notifies you on exit); use monitor for streaming commands.",
		],
		parameters: bashSchema,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const timeout = foregroundTimeout(params.timeout);
			const tool = createBashToolDefinition(ctx.cwd);
			try {
				return await tool.execute(toolCallId, { command: params.command, timeout }, signal, onUpdate, ctx);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				if (/Command timed out after [\d.]+ seconds[^\n]*$/m.test(message)) {
					throw new Error(`${message}\n\n${backgroundGuidance("2h")}`);
				}
				throw err;
			}
		},

		renderCall(args, theme, context) {
			const state = context.state as { startedAt?: number; endedAt?: number };
			if (context.executionStarted && state.startedAt === undefined) {
				state.startedAt = Date.now();
				state.endedAt = undefined;
			}

			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const timeout = args.timeout ? theme.fg("muted", ` (timeout ${args.timeout})`) : "";
			text.setText(theme.fg("toolTitle", theme.bold(`$ ${args.command || "..."}`)) + timeout);
			return text;
		},
	});
	pi.registerTool(bash);
}
