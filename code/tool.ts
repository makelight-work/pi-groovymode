import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { executeGroovyMode, type ExecuteGroovyModeOptions } from "./execute.js";
import {
	GROOVYMODE_TOOL_NAME,
	getGroovyScriptReach,
	prepareGroovyModeLoadout,
} from "./catalog.js";
import { groovymodeRenderers } from "./renderer.js";
import type { GroovyModeHost, GroovyModeToolDetails } from "./types.js";

export const groovymodeSchema = Type.Object({
	code: Type.String({ description: "Raw Groovy source, optionally preceded by an @options line." }),
});

/** Create the deferred orchestration tool. Scripts cannot recursively invoke it. */
export function createGroovyModeToolDefinition(host: GroovyModeHost, options: ExecuteGroovyModeOptions = {}) {
	return {
		name: GROOVYMODE_TOOL_NAME,
		label: "GroovyMode",
		description: "Run Groovy scripts that call pi tools.",
		promptSnippet: "Run Groovy that calls other tools",
		promptGuidelines: [
			"Call groovymode directly whenever possible. Use tool_search to load it if its direct declaration is unavailable.",
			"Use CodeMode to invoke groovymode only when a direct call cannot be made. Do not wrap ordinary GroovyMode calls in CodeMode by default.",
			"Use groovymode to chain tool calls, aggregate results, and filter large output in Groovy instead of making many separate calls.",
			"Groovymode scripts use synchronous calls such as tools.read(path: 'file.txt'). Tool failures throw Groovy exceptions.",
			"Use workspace.root() to pass the current invocation's absolute workspace root explicitly to Construct APIs.",
			"Groovymode is not a security sandbox. Ordinary JDK file, network, and process APIs are available.",
		],
		parameters: groovymodeSchema,
		exposure: "deferred" as const,
		defaultActive: false,
		prepareLoadout: prepareGroovyModeLoadout,
		reachesTools: (input: { code?: unknown }) => getGroovyScriptReach(input.code),
		execute: async (
			toolCallId: string,
			params: { code: string },
			signal: AbortSignal | undefined,
			onUpdate: ((result: AgentToolResult<GroovyModeToolDetails>) => void) | undefined,
			ctx: Parameters<typeof executeGroovyMode>[4],
		) => executeGroovyMode(toolCallId, params, signal, onUpdate, ctx, host, options),
		...groovymodeRenderers,
	};
}
