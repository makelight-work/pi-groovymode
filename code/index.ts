import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GROOVYMODE_TOOL_NAME } from "./catalog.js";
import { createGroovyModeToolDefinition } from "./tool.js";
import type { GroovyModeHost } from "./types.js";

/** Project-local GroovyMode extension entry point. */
export default function groovymode(pi: ExtensionAPI): void {
	const host: GroovyModeHost = {
		exec: (command, args, options) => pi.exec(command, args, options),
		getToolNamespace: (name) => pi.getAllTools().find((tool) => tool.name === name)?.namespace,
		getToolGuidelines: () => new Map(pi.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []])),
		getToolNamespaces: () => new Map(pi.getAllTools().map((tool) => [tool.name, tool.namespace])),
	};
	pi.registerTool(createGroovyModeToolDefinition(host));

	const enableDiscovery = () => {
		const active = pi.getActiveTools();
		if (!active.includes(GROOVYMODE_TOOL_NAME)) return;
		pi.setActiveTools(active.filter((name) => name !== GROOVYMODE_TOOL_NAME));
	};
	pi.on("session_start", enableDiscovery);
	pi.on("session_tree", enableDiscovery);
}
