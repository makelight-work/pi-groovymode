import assert from "node:assert/strict";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { groovymodeRenderers } from "../renderer.js";
import type { GroovyModeNestedCall } from "../types.js";

initTheme("dark", false);

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

function render(component: { render(width: number): readonly string[] }, width = 120): string {
	return stripAnsi(component.render(width).join("\n"));
}

/** Remove theme colour codes so assertions read the visible text. */
function stripAnsi(text: string): string {
	return text.replace(/\u001B\[[0-9;]*m/g, "");
}

function nestedCall(overrides: Partial<GroovyModeNestedCall> = {}): GroovyModeNestedCall {
	return { id: "1/1", requestId: "r1", name: "read", args: "{}", status: "ok", ...overrides };
}

test("a collapsed call renders its source and nested calls", () => {
	const call = groovymodeRenderers.renderCall({ code: "text 'hello'" }, theme, { expanded: false });
	const rendered = render(call);
	assert.match(rendered, /groovymode/);
	assert.match(rendered, /text 'hello'/);

	const result = groovymodeRenderers.renderResult(
		{ content: [{ type: "text", text: "Script completed\nWall time 1.0 seconds\nOutput:\n" }, { type: "text", text: "done" }], details: { calls: [nestedCall()] } },
		{ expanded: false, isPartial: false },
		theme,
		{},
	);
	const output = render(result);
	assert.match(output, /read/);
	assert.match(output, /done/);
	assert.doesNotMatch(output, /Wall time/);
});

test("an expanded call shows every source line", () => {
	const code = Array.from({ length: 20 }, (_value, index) => `line ${index}`).join("\n");
	const collapsed = render(groovymodeRenderers.renderCall({ code }, theme, { expanded: false }));
	const expanded = render(groovymodeRenderers.renderCall({ code }, theme, { expanded: true }));
	assert.match(collapsed, /more lines/);
	assert.doesNotMatch(expanded, /more lines/);
	assert.match(expanded, /line 19/);
});

test("malformed arguments render a placeholder instead of crashing", () => {
	for (const args of [undefined, { code: 123 }, { code: null }, {}] as unknown[]) {
		const rendered = render(groovymodeRenderers.renderCall(args as { code?: string }, theme, { expanded: false }));
		assert.match(rendered, /\[invalid groovymode arguments\]/);
	}
});

test("a missing content array renders without crashing", () => {
	const rendered = render(groovymodeRenderers.renderResult({} as never, { expanded: false, isPartial: false }, theme, {}));
	assert.equal(typeof rendered, "string");
});

test("a partial result renders the running marker", () => {
	const rendered = render(groovymodeRenderers.renderResult(
		{ content: [], details: { calls: [nestedCall({ status: "running" })] } },
		{ expanded: false, isPartial: true },
		theme,
		{},
	));
	assert.match(rendered, /Running Groovy/);
});

test("expanded multi-line errors indent every line", () => {
	const rendered = render(groovymodeRenderers.renderResult(
		{ content: [], details: { calls: [nestedCall({ status: "error", error: "first line\nsecond line" })] } },
		{ expanded: true, isPartial: false },
		theme,
		{},
	));
	assert.match(rendered, /\n {2}first line/);
	assert.match(rendered, /\n {2}second line/);
});

test("long arguments truncate without splitting a surrogate pair", () => {
	const rendered = render(groovymodeRenderers.renderResult(
		{ content: [], details: { calls: [nestedCall({ args: "\u{1F600}".repeat(80) })] } },
		{ expanded: false, isPartial: false },
		theme,
		{},
	));
	assert.match(rendered, /\.\.\./);
	assert.doesNotMatch(rendered, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	assert.doesNotMatch(rendered, /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
});

test("tabs are normalized before display", () => {
	const rendered = render(groovymodeRenderers.renderResult(
		{ content: [{ type: "text", text: "column\tvalue" }] },
		{ expanded: false, isPartial: false },
		theme,
		{},
	));
	assert.match(rendered, /column {4}value/);
	assert.doesNotMatch(rendered, /\t/);
});

test("a full output path renders only while collapsed", () => {
	const details = { calls: [], fullOutputPath: "var/tmp/groovymode/output/full.txt" };
	const collapsed = render(groovymodeRenderers.renderResult({ content: [], details }, { expanded: false, isPartial: false }, theme, {}));
	const expanded = render(groovymodeRenderers.renderResult({ content: [], details }, { expanded: true, isPartial: false }, theme, {}));
	assert.match(collapsed, /Full output: var\/tmp\/groovymode\/output\/full\.txt/);
	assert.doesNotMatch(expanded, /Full output:/);
});
