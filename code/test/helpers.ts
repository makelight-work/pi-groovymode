import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { GroovyModeContext } from "../types.js";

/** The repository root, two levels above code/test. */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The Groovy release the fake installations stand in for. */
export const GROOVY_VERSION = "5.0.3";

const RUNTIME_KEYS = ["JAVA_HOME", "GROOVY_HOME"] as const;

export type RuntimeKey = (typeof RUNTIME_KEYS)[number];

export async function temporaryDirectory(): Promise<string> {
	const root = join(PACKAGE_ROOT, "var", "tmp", "groovymode-tests");
	await mkdir(root, { recursive: true });
	return mkdtemp(join(root, "case-"));
}

export async function cleanup(path: string): Promise<void> {
	await rm(path, { recursive: true, force: true });
}

export interface FakeRuntime {
	javaHome: string;
	groovyHome: string;
}

/** Seed a JDK layout and a Groovy layout below one scratch directory. */
export async function fakeRuntime(root: string): Promise<FakeRuntime> {
	const javaHome = join(root, "jdk");
	await mkdir(join(javaHome, "bin"), { recursive: true });
	await writeFile(join(javaHome, "bin", process.platform === "win32" ? "java.exe" : "java"), "binary", "utf8");
	const groovyHome = join(root, "groovy");
	await mkdir(join(groovyHome, "lib"), { recursive: true });
	await writeFile(join(groovyHome, "lib", `groovy-${GROOVY_VERSION}.jar`), "jar", "utf8");
	return { javaHome, groovyHome };
}

/** Run one body with only the named runtime variables set. */
export async function withEnvironment(
	values: Partial<Record<RuntimeKey, string | undefined>>,
	body: () => Promise<void>,
): Promise<void> {
	const saved = new Map<RuntimeKey, string | undefined>();
	for (const key of RUNTIME_KEYS) saved.set(key, process.env[key]);
	try {
		for (const key of RUNTIME_KEYS) delete process.env[key];
		for (const [key, value] of Object.entries(values)) {
			if (value !== undefined) process.env[key] = value;
		}
		await body();
	} finally {
		for (const key of RUNTIME_KEYS) {
			const value = saved.get(key);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/** Run one body with both runtime variables set to a fake installation. */
export async function withRuntime(runtime: FakeRuntime, body: () => Promise<void>): Promise<void> {
	await withEnvironment({ JAVA_HOME: runtime.javaHome, GROOVY_HOME: runtime.groovyHome }, body);
}

export function fakeTool(name: string, overrides: Record<string, unknown> = {}): AgentTool {
	return {
		name,
		label: name,
		description: `Description of ${name}.`,
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		...overrides,
	} as AgentTool;
}

export function fakeContext(
	cwd: string,
	tools: AgentTool[],
	executeTool: GroovyModeContext["executeTool"],
): GroovyModeContext {
	return {
		cwd,
		tools,
		executeTool,
		isProjectTrusted: () => false,
	};
}

export function outcome(
	id: string,
	text: string,
	options: { isError?: boolean; structuredContent?: unknown } = {},
): any {
	return {
		toolCall: { id, name: "fake", arguments: {}, type: "toolCall" },
		result: {
			content: [{ type: "text", text }],
			details: {},
			...(options.structuredContent !== undefined ? { structuredContent: options.structuredContent } : {}),
		},
		isError: options.isError ?? false,
	};
}
