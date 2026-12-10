import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import groovymode from "../index.js";
import { GROOVYMODE_TOOL_NAME } from "../catalog.js";

function sessionHarness(initialActive: string[]) {
	const active = [...initialActive];
	const activations: string[][] = [];
	const handlers = new Map<string, () => void>();
	let definition: any;
	const pi = {
		registerTool: (tool: any) => { definition = tool; },
		getActiveTools: () => [...active],
		setActiveTools: (names: string[]) => {
			activations.push([...names]);
			active.splice(0, active.length, ...names);
		},
		getAllTools: () => [],
		on: (event: string, handler: () => void) => handlers.set(event, handler),
		exec: async () => { throw new Error("Not used by activation tests"); },
	} as unknown as ExtensionAPI;
	groovymode(pi);
	return { definition, activations, handlers, active };
}

test("GroovyMode registers as an inactive deferred tool", () => {
	const harness = sessionHarness([]);
	assert.equal(harness.definition.name, GROOVYMODE_TOOL_NAME);
	assert.equal(harness.definition.exposure, "deferred");
	assert.equal(harness.definition.defaultActive, false);
});

test("model guidance prefers direct invocation over CodeMode", () => {
	const harness = sessionHarness([]);
	const guidance = harness.definition.promptGuidelines.join("\n");
	assert.match(guidance, /Call groovymode directly whenever possible/);
	assert.match(guidance, /only when a direct call cannot be made/);
});

test("session restoration removes stale GroovyMode activation", () => {
	const harness = sessionHarness(["read", GROOVYMODE_TOOL_NAME, "bash"]);
	harness.handlers.get("session_start")?.();
	assert.deepEqual(harness.active, ["read", "bash"]);
	assert.deepEqual(harness.activations, [["read", "bash"]]);
});

test("startup and tree cleanup are idempotent", () => {
	const harness = sessionHarness([GROOVYMODE_TOOL_NAME]);
	harness.handlers.get("session_start")?.();
	harness.handlers.get("session_tree")?.();
	assert.deepEqual(harness.active, []);
	assert.equal(harness.activations.length, 1);
});
