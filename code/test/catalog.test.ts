import assert from "node:assert/strict";
import test from "node:test";
import {
	createGroovyModeDescription,
	getGroovyScriptReach,
	prepareGroovyModeLoadout,
	renderGroovyToolSample,
	schemaToDeclaration,
	toGroovyIdentifier,
	toGroovyToolDeclaration,
} from "../catalog.js";
import { fakeTool } from "./helpers.js";

test("tool names and schemas become useful Groovy declarations", () => {
	assert.equal(toGroovyIdentifier("mcp__dev-radius__search"), "mcp__dev_radius__search");
	assert.equal(toGroovyIdentifier("9lives"), "_9lives");
	const tool = fakeTool("read", {
		parameters: {
			type: "object",
			properties: { path: { type: "string" }, limit: { type: "integer" } },
			required: ["path"],
		},
		outputSchema: { type: "object", properties: { data: { type: "string" } }, required: ["data"] },
	});
	const sample = renderGroovyToolSample(toGroovyToolDeclaration(tool));
	assert.match(sample, /path: String/);
	assert.match(sample, /limit\?: Number/);
	assert.match(sample, /data: String/);
	assert.match(schemaToDeclaration({ type: "array", items: { type: "string" } }), /List<String>/);
});

test("deferred tools stay callable through discovery but out of the inline catalog", () => {
	const description = createGroovyModeDescription([fakeTool("read"), fakeTool("mcp__hidden__search")], {
		deferred: new Set(["mcp__hidden__search"]),
	});
	assert.match(description, /tools\.read/);
	assert.doesNotMatch(description, /### `mcp__hidden__search`/);
	assert.match(description, /ALL_TOOLS/);
});

test("the inline budget leaves declarations out instead of overflowing", () => {
	const description = createGroovyModeDescription([fakeTool("one"), fakeTool("two")], { inlineBudget: 0 });
	assert.doesNotMatch(description, /### `one`/);
	assert.doesNotMatch(description, /### `two`/);
	assert.doesNotMatch(description, /Nested tools:/);
});

test("loadout preparation describes direct calls and lists indirect tools", () => {
	const read = fakeTool("read");
	const mcp = fakeTool("mcp__docs__search");
	const loadout: any = {
		declared: [read],
		callable: [read, mcp],
		registered: [read, mcp],
		getExposure: (name: string) => name === "read" ? "direct" : "codemode",
		getNamespace: () => undefined,
		getPromptGuidelines: () => ["Use the tool guideline."],
	};
	const changes = prepareGroovyModeLoadout(loadout);
	assert.match(changes.descriptions?.read ?? "", /GroovyMode: tools\.read/);
	assert.match(changes.descriptions?.groovymode ?? "", /### `mcp__docs__search`/);
});

test("discovery globals make every late tool reachable", () => {
	assert.equal(getGroovyScriptReach("return ALL_TOOLS"), "all");
	assert.equal(getGroovyScriptReach("describeTool('x')"), "all");
	assert.deepEqual(getGroovyScriptReach("tools.read(path: 'x')"), ["tools", "read", "path", "x"]);
});

test("normalized identifiers reach lazy MCP servers", () => {
	assert.deepEqual(
		getGroovyScriptReach("tools.call('mcp__dev-radius__search', [:])"),
		["tools", "call", "mcp__dev-radius__search", "mcp__dev_radius__search"],
	);
});

test("cyclic schema references terminate instead of overflowing", () => {
	const direct = {
		$defs: { node: { type: "object", properties: { child: { $ref: "#/$defs/node" } } } },
		$ref: "#/$defs/node",
	};
	assert.equal(schemaToDeclaration(direct), "{ child?: Object }");

	const mutual = {
		$defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } },
		$ref: "#/$defs/a",
	};
	assert.equal(schemaToDeclaration(mutual), "Object");

	const union = {
		$defs: { node: { anyOf: [{ type: "string" }, { $ref: "#/$defs/node" }] } },
		$ref: "#/$defs/node",
	};
	assert.equal(schemaToDeclaration(union), "String | Object");

	const array = {
		$defs: { node: { type: "array", items: { $ref: "#/$defs/node" } } },
		$ref: "#/$defs/node",
	};
	assert.equal(schemaToDeclaration(array), "List<Object>");

	const selfUnion: Record<string, unknown> = { type: "object" };
	selfUnion.anyOf = [selfUnion];
	assert.equal(schemaToDeclaration(selfUnion), "Object");
});

test("chained references, array types, and untyped properties resolve", () => {
	const chained = {
		$defs: { first: { $ref: "#/$defs/second" }, second: { type: "string" } },
		$ref: "#/$defs/first",
	};
	assert.equal(schemaToDeclaration(chained), "String");
	assert.equal(schemaToDeclaration({ type: ["string", "null"] }), "String | null");
	assert.equal(schemaToDeclaration({ properties: { a: { type: "string" } }, required: ["a"] }), "{ a: String }");
});

test("prototype keys are not followed by reference resolution", () => {
	assert.equal(schemaToDeclaration({ $ref: "#/toString" }), "Object");
	assert.equal(schemaToDeclaration({ $ref: "#/constructor" }), "Object");
	assert.equal(schemaToDeclaration({ $ref: "#/__proto__/polluted" }), "Object");
});

test("namespace listings distinguish empty from partial budgets", () => {
	const namespace = { name: "docs" };
	const first = fakeTool("mcp__docs__alpha");
	const second = fakeTool("mcp__docs__beta", { description: `Long description. ${"padding ".repeat(40)}` });
	const namespaces = new Map([
		["mcp__docs__alpha", namespace],
		["mcp__docs__beta", namespace],
	]);
	const sectionCost = (tool: typeof first): number => {
		const declaration = toGroovyToolDeclaration(tool, [], namespace);
		return Math.ceil(`### \`${declaration.scriptName}\`\n${renderGroovyToolSample(declaration)}`.length / 4);
	};
	const empty = createGroovyModeDescription([first, second], { namespaces, inlineBudget: 0 });
	assert.doesNotMatch(empty, /Nested tools:/);
	assert.match(empty, /## docs \(tools not listed\)/);

	const partial = createGroovyModeDescription([first, second], { namespaces, inlineBudget: sectionCost(first) });
	assert.match(partial, /Nested tools:/);
	assert.match(partial, /## docs \(some tools not listed\)/);
	assert.match(partial, /### `mcp__docs__alpha`/);
	assert.doesNotMatch(partial, /### `mcp__docs__beta`/);
});
