import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolLoadout, ToolLoadoutChanges, ToolNamespace } from "@earendil-works/pi-coding-agent";
import type { GroovyToolDeclaration } from "./types.js";

export const GROOVYMODE_TOOL_NAME = "groovymode";
export const DEFAULT_INLINE_BUDGET = 3000;
const TEXT_OUTPUT_SCHEMA = { type: "string" };
const CHARS_PER_TOKEN = 4;
const OBJECT_DEPTH = 3;
const MAX_SCHEMA_DEPTH = 12;

/** Convert a tool name to the dynamic method name used by Groovy scripts. */
export function toGroovyIdentifier(name: string): string {
	const normalized = name.replace(/[^A-Za-z0-9_$]/g, "_");
	return /^[A-Za-z_$]/.test(normalized) ? normalized : `_${normalized}`;
}

function resolveRef(schema: unknown, root: unknown): unknown {
	let current = schema;
	const seen = new Set<unknown>();
	while (typeof current === "object" && current !== null) {
		const ref = (current as Record<string, unknown>).$ref;
		if (typeof ref !== "string" || !ref.startsWith("#/")) return current;
		if (seen.has(current)) return undefined;
		seen.add(current);
		let target: unknown = root;
		for (const rawSegment of ref.slice(2).split("/")) {
			if (typeof target !== "object" || target === null) return undefined;
			const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
			if (!Object.hasOwn(target as Record<string, unknown>, segment)) return undefined;
			target = (target as Record<string, unknown>)[segment];
		}
		current = target;
	}
	return current;
}

function objectDeclaration(
	schema: Record<string, unknown>,
	root: unknown,
	depth: number,
	active: Set<unknown>,
): string {
	if (depth >= OBJECT_DEPTH || typeof schema.properties !== "object" || schema.properties === null) return "Map";
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);
	const entries = Object.entries(schema.properties as Record<string, unknown>);
	if (entries.length === 0) return "Map";
	const fields = entries.map(
		([name, value]) =>
			`${name}${required.has(name) ? "" : "?"}: ${schemaToDeclaration(value, root, depth + 1, active)}`,
	);
	return `{ ${fields.join(", ")} }`;
}

/** Render the useful subset of JSON Schema as a compact declaration. */
export function schemaToDeclaration(
	input: unknown,
	root: unknown = input,
	depth = 0,
	active: Set<unknown> = new Set(),
): string {
	const resolved = resolveRef(input, root);
	if (typeof resolved !== "object" || resolved === null) return "Object";
	if (active.has(resolved) || depth >= MAX_SCHEMA_DEPTH) return "Object";
	const schema = resolved as Record<string, unknown>;
	const next = new Set(active);
	next.add(resolved);
	if (schema.const !== undefined) return JSON.stringify(schema.const);
	if (Array.isArray(schema.enum)) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
	const union = (schema.anyOf ?? schema.oneOf) as unknown[] | undefined;
	if (Array.isArray(union)) {
		return union.map((entry) => schemaToDeclaration(entry, root, depth + 1, next)).join(" | ");
	}
	const type = schema.type;
	if (Array.isArray(type)) {
		const variants = type.filter((entry): entry is string => typeof entry === "string");
		if (variants.length === 0) return "Object";
		return variants
			.map((entry) => schemaToDeclaration({ ...schema, type: entry }, root, depth + 1, next))
			.join(" | ");
	}
	switch (type) {
		case "string":
			return "String";
		case "integer":
		case "number":
			return "Number";
		case "boolean":
			return "Boolean";
		case "null":
			return "null";
		case "array":
			return `List<${schemaToDeclaration(schema.items ?? {}, root, depth + 1, next)}>`;
		case "object":
			return objectDeclaration(schema, root, depth, next);
		default:
			if (typeof schema.properties === "object" && schema.properties !== null) {
				return objectDeclaration(schema, root, depth, next);
			}
			return "Object";
	}
}

function descriptionWithGuidelines(tool: AgentTool, guidelines: readonly string[]): string {
	const bullets = guidelines.filter((line) => line.trim()).map((line) => `- ${line.trim()}`);
	return bullets.length ? `${tool.description.trim()}\n\n${bullets.join("\n")}` : tool.description.trim();
}

/** Build the runtime and model-facing declaration for one callable tool. */
export function toGroovyToolDeclaration(
	tool: AgentTool,
	guidelines: readonly string[] = [],
	namespace?: ToolNamespace,
): GroovyToolDeclaration {
	const declaration: GroovyToolDeclaration = {
		name: tool.name,
		scriptName: toGroovyIdentifier(tool.name),
		description: descriptionWithGuidelines(tool, guidelines),
		inputSchema: tool.parameters,
		outputSchema: tool.outputSchema ?? TEXT_OUTPUT_SCHEMA,
	};
	if (namespace) declaration.namespace = namespace;
	return declaration;
}

/** A declaration followed by compact input and output types. */
export function renderGroovyToolSample(declaration: GroovyToolDeclaration): string {
	const input = schemaToDeclaration(declaration.inputSchema);
	const output = schemaToDeclaration(declaration.outputSchema);
	const call = `tools.${declaration.scriptName}(${input === "Map" ? "Map args" : `args: ${input}`}): ${output}`;
	const alias = declaration.scriptName === declaration.name ? "" : `\nRaw tool name: ${declaration.name}`;
	return `${declaration.description}${alias}\n\n${call}\nUse tools.call(${JSON.stringify(declaration.name)}, args) for arbitrary names.`;
}

interface CatalogOptions {
	namespaces?: ReadonlyMap<string, ToolNamespace>;
	guidelines?: ReadonlyMap<string, readonly string[]>;
	deferred?: ReadonlySet<string>;
	inlineBudget?: number | undefined;
}

function selectCatalog(groups: { entries: { name: string; cost: number }[] }[], budget?: number): Set<string> {
	if (budget === undefined) return new Set(groups.flatMap((group) => group.entries.map((entry) => entry.name)));
	const queues = groups.map((group) => [...group.entries].sort((a, b) => a.cost - b.cost));
	const selected = new Set<string>();
	let remaining = budget;
	let active = queues.filter((queue) => queue.length > 0);
	while (active.length > 0) {
		active = active.filter((queue) => {
			const next = queue[0];
			if (!next || next.cost > remaining) return false;
			selected.add(next.name);
			remaining -= next.cost;
			queue.shift();
			return queue.length > 0;
		});
	}
	return selected;
}

/** Create the tool reference embedded in the GroovyMode description. */
export function createGroovyModeDescription(tools: readonly AgentTool[], options: CatalogOptions = {}): string {
	const intro = `Run Groovy source that calls other tools. The input is raw Groovy, without a code fence.
- Call tools synchronously: tools.read(path: 'file.txt'). Use tools.call('raw-name', args) when needed.
- Calls reject with Groovy exceptions on failure. Concurrent Groovy threads may call tools in parallel.
- Optional first line: // @options: {"max_output_tokens": 10000, "timeout_ms": 60000}
- text(value), image(block), console.log(...), println(...), and return values produce output. exit() ends successfully.
- ALL_TOOLS, describeTool(name), and describeNamespace(name) discover unlisted tools.
- workspace.root() returns this invocation's absolute workspace root. Pass it to Construct APIs.
- Each invocation uses a fresh JVM. Ordinary JDK file, network, and process APIs remain available; this is not a security sandbox.`;
	const declarations = tools
		.filter((tool) => tool.name !== GROOVYMODE_TOOL_NAME)
		.filter((tool) => !options.deferred?.has(tool.name))
		.map((tool) =>
			toGroovyToolDeclaration(
				tool,
				options.guidelines?.get(tool.name),
				options.namespaces?.get(tool.name),
			),
		);
	if (declarations.length === 0) return intro;
	const groups = new Map<string, { namespace?: ToolNamespace; entries: { name: string; section: string; cost: number }[] }>();
	groups.set("", { entries: [] });
	for (const declaration of declarations) {
		const key = declaration.namespace ? `ns:${declaration.namespace.name}` : "";
		const group = groups.get(key) ?? { ...(declaration.namespace ? { namespace: declaration.namespace } : {}), entries: [] };
		groups.set(key, group);
		const section = `### \`${declaration.scriptName}\`\n${renderGroovyToolSample(declaration)}`;
		group.entries.push({ name: declaration.name, section, cost: Math.ceil(section.length / CHARS_PER_TOKEN) });
	}
	const ordered = [...groups.values()].sort((a, b) =>
		a.namespace === undefined ? -1 : b.namespace === undefined ? 1 : a.namespace.name.localeCompare(b.namespace.name),
	);
	const selected = selectCatalog(ordered, options.inlineBudget ?? DEFAULT_INLINE_BUDGET);
	const sections = [intro];
	let listed = 0;
	for (const group of ordered) {
		const visible = group.entries.filter((entry) => selected.has(entry.name));
		listed += visible.length;
		if (group.namespace) {
			const listing = visible.length === group.entries.length
				? ""
				: visible.length === 0
					? " (tools not listed)"
					: " (some tools not listed)";
			sections.push(`## ${group.namespace.name}${listing}${group.namespace.description ? `\n${group.namespace.description}` : ""}`);
		}
		sections.push(...visible.map((entry) => entry.section));
	}
	if (listed > 0) sections.splice(1, 0, "Nested tools:");
	return sections.join("\n\n");
}

/** Add Groovy call guidance and the generated catalog to pi's tool loadout. */
export function prepareGroovyModeLoadout(
	loadout: ToolLoadout,
	getInlineBudget: () => number | undefined = () => DEFAULT_INLINE_BUDGET,
): ToolLoadoutChanges {
	const callable = loadout.callable.filter((tool) => tool.name !== GROOVYMODE_TOOL_NAME);
	const callableNames = new Set(callable.map((tool) => tool.name));
	const descriptions: Record<string, string> = {};
	for (const tool of loadout.declared) {
		if (callableNames.has(tool.name)) {
			const declaration = toGroovyToolDeclaration(tool);
			descriptions[tool.name] = `${tool.description.trim()}\n\nGroovyMode: tools.${declaration.scriptName}(args) resolves to ${schemaToDeclaration(declaration.outputSchema)}.`;
		}
	}
	const listed = callable.filter((tool) => loadout.getExposure(tool.name) !== "direct");
	descriptions[GROOVYMODE_TOOL_NAME] = createGroovyModeDescription(listed, {
		namespaces: new Map(listed.flatMap((tool) => {
			const namespace = loadout.getNamespace(tool.name);
			return namespace ? [[tool.name, namespace]] : [];
		})),
		guidelines: new Map(listed.map((tool) => [tool.name, loadout.getPromptGuidelines(tool.name)])),
		deferred: new Set(listed.filter((tool) => loadout.getExposure(tool.name) === "deferred").map((tool) => tool.name)),
		inlineBudget: getInlineBudget(),
	});
	return { descriptions };
}

/** Tell pi which registered tools a script may need before execution starts. */
export function getGroovyScriptReach(code: unknown): "all" | string[] {
	if (typeof code !== "string") return [];
	if (/\b(ALL_TOOLS|describeTool|describeNamespace)\b/.test(code)) return "all";
	const tokens = code.match(/[\w$-]+/g) ?? [];
	return [...new Set([...tokens, ...tokens.map((token) => toGroovyIdentifier(token))])];
}
