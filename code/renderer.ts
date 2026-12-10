import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { highlightCode } from "@earendil-works/pi-coding-agent";
import type { GroovyModeNestedCall, GroovyModeToolDetails } from "./types.js";

const CODE_PREVIEW_LINES = 10;
const CALL_PREVIEW_COUNT = 8;
const OUTPUT_PREVIEW_LINES = 8;
const ARGS_PREVIEW_CHARS = 100;
const HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

/** Truncate without splitting a UTF-16 surrogate pair. */
function truncate(text: string, maxUnits: number): string {
	if (text.length <= maxUnits) return text;
	const kept = text.slice(0, Math.max(0, maxUnits - 3));
	const safe = /[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept;
	return `${safe}...`;
}

/** Indent every line so multi-line errors do not lose their shape. */
function indentLines(text: string, indent: string): string {
	return text.split("\n").map((line) => `${indent}${line}`).join("\n");
}

function normalizeTabs(text: string): string {
	return text.replace(/\t/g, "    ");
}

function callLine(call: GroovyModeNestedCall, theme: any, expanded: boolean): string {
	const icon = call.status === "ok" ? theme.fg("success", "✓")
		: call.status === "error" ? theme.fg("error", "✗")
			: call.status === "cancelled" ? theme.fg("muted", "⊘") : theme.fg("warning", "…");
	const args = normalizeTabs(expanded ? call.args : truncate(call.args, ARGS_PREVIEW_CHARS));
	const duration = call.durationMs === undefined ? "" : ` ${call.durationMs.toFixed(0)}ms`;
	let line = `${icon} ${theme.fg("toolTitle", call.name)} ${theme.fg("muted", args)}${theme.fg("dim", duration)}`;
	if (expanded && call.error) line += `\n${theme.fg("error", indentLines(normalizeTabs(call.error), "  "))}`;
	return line;
}

/** Compact source, nested-call, and output rendering for the pi TUI. */
export const groovymodeRenderers = {
	renderCall(args: { code?: string } | undefined, theme: any, context: any) {
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		component.addChild(new Text(theme.fg("toolTitle", theme.bold("groovymode")), 0, 0));
		const code = (args as { code?: unknown } | undefined)?.code;
		if (typeof code === "string") {
			if (code.length > 0) {
				const highlighted = highlightCode(code.replace(/\r/g, "").trimEnd(), "groovy");
				const shown = context.expanded ? highlighted : highlighted.slice(0, CODE_PREVIEW_LINES);
				component.addChild(new Text(shown.join("\n"), 0, 0));
				if (!context.expanded && highlighted.length > shown.length) {
					component.addChild(new Text(theme.fg("muted", `… ${highlighted.length - shown.length} more lines`), 0, 0));
				}
			}
		} else {
			component.addChild(new Text(theme.fg("muted", "[invalid groovymode arguments]"), 0, 0));
		}
		return component;
	},

	renderResult(
		result: { content?: { type: string; text?: string }[]; details?: GroovyModeToolDetails },
		options: { expanded: boolean; isPartial: boolean },
		theme: any,
		context: any,
	) {
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		const calls = result.details?.calls ?? [];
		if (calls.length) {
			const shown = options.expanded ? calls : calls.slice(-CALL_PREVIEW_COUNT);
			const lines = shown.map((call) => callLine(call, theme, options.expanded));
			if (shown.length < calls.length) lines.unshift(theme.fg("muted", `… ${calls.length - shown.length} earlier calls`));
			component.addChild(new Spacer(1));
			component.addChild(new Text(lines.join("\n"), 0, 0));
		}
		if (options.isPartial) {
			component.addChild(new Spacer(1));
			component.addChild(new Text(theme.fg("muted", "Running Groovy…"), 0, 0));
			return component;
		}
		const blocks = Array.isArray(result.content) ? result.content : [];
		const [first, ...rest] = blocks;
		const content = first?.type === "text" && HEADER.test(first.text ?? "") ? rest : blocks;
		const output = content
			.flatMap((item) => item.type === "text" ? [normalizeTabs(item.text ?? "")] : [])
			.join("\n")
			.trim();
		if (output) {
			const lines = output.split("\n");
			const shown = options.expanded ? lines : lines.slice(0, OUTPUT_PREVIEW_LINES);
			component.addChild(new Spacer(1));
			component.addChild(new Text(shown.join("\n"), 0, 0));
			if (!options.expanded && lines.length > shown.length) {
				component.addChild(new Text(theme.fg("muted", `… ${lines.length - shown.length} more lines`), 0, 0));
			}
		}
		if (!options.expanded && result.details?.fullOutputPath) {
			component.addChild(new Text(theme.fg("muted", `Full output: ${result.details.fullOutputPath}`), 0, 0));
		}
		return component;
	},
};
