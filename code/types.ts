import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionToolContext, ToolNamespace } from "@earendil-works/pi-coding-agent";

/** Options accepted by the optional first-line source directive. */
export interface GroovyModeSourceOptions {
	timeoutMs?: number;
	maxOutputTokens?: number;
}

/** A nested tool call shown in the UI and persisted on the tool result. */
export interface GroovyModeNestedCall {
	id: string;
	requestId: string;
	name: string;
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	error?: string;
}

/** Rendering and diagnostics retained with a GroovyMode result. */
export interface GroovyModeToolDetails {
	calls: GroovyModeNestedCall[];
	fullOutputPath?: string;
}

/** The serializable tool declaration sent to the Groovy process. */
export interface GroovyToolDeclaration {
	name: string;
	scriptName: string;
	description: string;
	inputSchema: unknown;
	outputSchema: unknown;
	namespace?: ToolNamespace;
}

/** Host functions required by the invocation runner. */
export interface GroovyModeHost {
	exec(
		command: string,
		args: string[],
		options?: { signal?: AbortSignal; timeout?: number; cwd?: string; maxBuffer?: number },
	): Promise<{ stdout: string; stderr: string; code: number; killed: boolean; truncated: boolean }>;
	getToolNamespace(toolName: string): ToolNamespace | undefined;
	getToolGuidelines(): ReadonlyMap<string, readonly string[]>;
	/** One pass over the tool registry, used instead of repeated single lookups. */
	getToolNamespaces?(): ReadonlyMap<string, ToolNamespace | undefined>;
}

/** The subset of pi's execution context used by the bridge and runner. */
export type GroovyModeContext = Pick<
	ExtensionToolContext,
	"cwd" | "tools" | "executeTool" | "isProjectTrusted"
>;

/** A tool declaration paired with its executable implementation. */
export interface CallableTool {
	tool: AgentTool;
	declaration: GroovyToolDeclaration;
}
