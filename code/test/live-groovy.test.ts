import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createBashTool, createFindTool, createReadTool } from "@earendil-works/pi-coding-agent";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { executeGroovyMode } from "../execute.js";
import type { GroovyModeHost } from "../types.js";
import { PACKAGE_ROOT, fakeTool } from "./helpers.js";

const LIVE = process.env.GROOVYMODE_LIVE_TEST === "1";
const tools = [createReadTool(PACKAGE_ROOT), createFindTool(PACKAGE_ROOT), createBashTool(PACKAGE_ROOT)] as unknown as AgentTool[];

const host: GroovyModeHost = {
	exec: (command, args, options) => new Promise((resolve) => {
		execFile(command, args, {
			cwd: options?.cwd,
			signal: options?.signal,
			timeout: options?.timeout,
			maxBuffer: options?.maxBuffer,
			windowsHide: true,
		}, (error, stdout, stderr) => {
			resolve({
				stdout,
				stderr,
				code: typeof error?.code === "number" ? error.code : error ? 1 : 0,
				killed: Boolean(error?.killed || error?.signal),
				truncated: Boolean(error && /maxBuffer/i.test(error.message)),
			});
		});
	}),
	getToolNamespace: () => undefined,
	getToolGuidelines: () => new Map(),
};

function context(toolList: AgentTool[] = tools, cwd = PACKAGE_ROOT) {
	return {
		cwd,
		tools: toolList,
		isProjectTrusted: () => true,
		executeTool: async (name: string, args: unknown, options?: { signal?: AbortSignal }): Promise<any> => {
			const tool = toolList.find((candidate) => candidate.name === name);
			if (!tool) throw new Error(`Unknown tool ${name}`);
			const toolCall = { id: `live/${name}`, name, arguments: args, type: "toolCall" };
			try {
				const result = await tool.execute(toolCall.id, args as never, options?.signal);
				return { toolCall, result, isError: result.isError ?? false };
			} catch (error) {
				return {
					toolCall,
					result: { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: {} },
					isError: true,
				};
			}
		},
	};
}

function outputOf(result: any): string {
	return result.content.filter((item: any) => item.type === "text").map((item: any) => item.text).join("\n");
}

test("real JVM chains read, find, bash, and parallel Groovy tool calls", { skip: !LIVE, timeout: 60_000 }, async () => {
	const fixture = join(PACKAGE_ROOT, "var", "tmp", "live-basic");
	await mkdir(join(fixture, "problem"), { recursive: true });
	await writeFile(join(fixture, "problem", "index.xhtml"), "<p>fixture</p>\n", "utf8");
	await writeFile(join(fixture, "problem", "other.xhtml"), "<p>other</p>\n", "utf8");
	try {
		const result = await executeGroovyMode("live-basic", { code: `
import java.util.concurrent.Callable
import java.util.concurrent.Executors

def source = tools.read(path: 'var/tmp/live-basic/problem/index.xhtml')
def files = tools.find(path: 'var/tmp/live-basic/problem', pattern: '**/*.xhtml')
def shell = tools.bash(command: 'printf groovy-bridge')
def pool = Executors.newFixedThreadPool(4)
try {
    def futures = (1..4).collect { pool.submit({ tools.read(path: 'var/tmp/live-basic/problem/index.xhtml').size() } as Callable<Integer>) }
    def sizes = futures*.get()
    text([sourceLength: source.size(), foundSomething: files.size() > 0, shell: shell.output.trim(), sizes: sizes])
} finally {
    pool.shutdown()
}
` }, undefined, undefined, context(), host);
		assert.equal(result.isError, undefined, outputOf(result));
		const output = outputOf(result);
		assert.match(output, /"sourceLength":\d+/);
		assert.match(output, /"foundSomething":true/);
		assert.match(output, /"shell":"groovy-bridge"/);
		assert.match(output, /"sizes":\[\d+,\d+,\d+,\d+\]/);
		assert.equal(result.details?.calls.length, 7);
		assert.ok(result.details?.calls.every((call) => call.status === "ok"));
	} finally {
		await rm(fixture, { recursive: true, force: true });
	}
});

test("real JVM reports tool failures with partial console output", { skip: !LIVE, timeout: 60_000 }, async () => {
	const result = await executeGroovyMode("live-failure", { code: `
println 'before missing read'
tools.read(path: 'var/tmp/definitely-not-a-groovymode-file')
` }, undefined, undefined, context(), host);
	assert.equal(result.isError, true);
	const output = outputOf(result);
	assert.match(output, /before missing read/);
	assert.match(output, /GroovyModeToolException|No such file|not found/i);
	assert.equal(result.details?.calls[0]?.status, "error");
});

test("real JVM emits image blocks and honors exit", { skip: !LIVE, timeout: 60_000 }, async () => {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
	const result = await executeGroovyMode("live-image", { code: `
assert describeTool('read').contains('tools.read')
assert ALL_TOOLS.any { it.name == 'read' }
assert new File(workspace.root()).canonicalFile == new File('.').canonicalFile
text 'Unicode: héllo 世界 😀'
image([type: 'image', data: '${png}', mimeType: 'image/png'])
exit()
text 'unreachable'
` }, undefined, undefined, context(), host);
	assert.equal(result.isError, undefined, outputOf(result));
	assert.ok(result.content.some((item) => item.type === "image"));
	assert.match(outputOf(result), /Unicode: héllo 世界 😀/);
	assert.doesNotMatch(outputOf(result), /unreachable/);
});

test("real JVM timeout retains output and stops the process", { skip: !LIVE, timeout: 30_000 }, async () => {
	const result = await executeGroovyMode("live-timeout", { code: `// @options: {"timeout_ms": 8000}
println 'timeout started'
Thread.sleep(60_000)
` }, undefined, undefined, context(), host);
	assert.equal(result.isError, true);
	const output = outputOf(result);
	assert.match(output, /timeout started/);
	assert.match(output, /Script timed out/);
});

test("real JVM reports Groovy compilation errors", { skip: !LIVE, timeout: 60_000 }, async () => {
	const result = await executeGroovyMode("live-compile-error", { code: `
text 'not run'
def =
` }, undefined, undefined, context(), host);
	assert.equal(result.isError, true);
	const output = outputOf(result);
	assert.doesNotMatch(output, /not run/);
	assert.match(output, /Script error:/);
	assert.match(output, /MultipleCompilationErrorsException|compilation|Unexpected/i);
});

test("real JVM supports MCP-style names and namespace discovery", { skip: !LIVE, timeout: 60_000 }, async () => {
	const tool = fakeTool("mcp__dev-radius__search", {
		outputSchema: { type: "object" },
		execute: async (_id: string, args: any) => ({
			content: [{ type: "text", text: "search complete" }],
			structuredContent: { query: args.query, items: [1, 2] },
			details: {},
		}),
	});
	const namespacedHost: GroovyModeHost = {
		...host,
		getToolNamespace: (name) => name === tool.name ? { name: "mcp__dev-radius", aliases: ["docs"], instructions: "Search instructions" } : undefined,
	};
	const result = await executeGroovyMode("live-mcp", { code: `
def direct = tools.call('mcp__dev-radius__search', [query: 'raw'])
def normalized = tools.mcp__dev_radius__search(query: 'normalized')
def namespace = describeNamespace('docs')
text([direct: direct, normalized: normalized, namespace: namespace])
` }, undefined, undefined, context([tool]), namespacedHost);
	assert.equal(result.isError, undefined, outputOf(result));
	const output = outputOf(result);
	assert.match(output, /"query":"raw"/);
	assert.match(output, /"query":"normalized"/);
	assert.match(output, /"instructions":"Search instructions"/);
	assert.equal(result.details?.calls.length, 2);
});

test("real JVM returns non-JSON and cyclic values without crashing", { skip: !LIVE, timeout: 60_000 }, async () => {
	const path = await executeGroovyMode("live-return-path", { code: "java.nio.file.Path.of('.')" }, undefined, undefined, context(), host);
	assert.equal(path.isError, undefined, outputOf(path));
	assert.match(outputOf(path), /Script completed/);

	const cyclic = await executeGroovyMode("live-return-cyclic", { code: "def m = [:]\nm.self = m\nm" }, undefined, undefined, context(), host);
	assert.equal(cyclic.isError, undefined, outputOf(cyclic));
	assert.match(outputOf(cyclic), /Script completed/);
	assert.match(outputOf(cyclic), /self/);
});

test("real JVM charges oversized return values against the output limit", { skip: !LIVE, timeout: 60_000 }, async () => {
	const result = await executeGroovyMode("live-oversized-return", { code: `
text 'before the oversized return'
'a' * (17 * 1024 * 1024)
` }, undefined, undefined, context(), host);
	assert.equal(result.isError, true);
	const output = outputOf(result);
	assert.match(output, /before the oversized return/);
	assert.match(output, /GroovyModeOutputLimit/);
	assert.match(output, /16 MiB or 100,000 items/);
});

test("real JVM dispatches zero-argument built-in tool names to pi", { skip: !LIVE, timeout: 60_000 }, async () => {
	const result = await executeGroovyMode("live-zero-arg-find", { code: "tools.find()" }, undefined, undefined, context(), host);
	assert.equal(result.details?.calls.length, 1);
	assert.equal(result.details?.calls[0]?.name, "find");
	assert.doesNotMatch(outputOf(result), /GroovyModeTools@/);
});

test("real JVM resolves colliding hyphenated and underscored tool names", { skip: !LIVE, timeout: 60_000 }, async () => {
	const hyphen = fakeTool("foo-bar", {
		execute: async () => ({ content: [{ type: "text", text: "hyphen tool" }], details: {} }),
	});
	const underscore = fakeTool("foo_bar", {
		execute: async () => ({ content: [{ type: "text", text: "underscore tool" }], details: {} }),
	});
	const result = await executeGroovyMode("live-collision", { code: `
def hyphen = tools.call('foo-bar', [:])
def underscore = tools.call('foo_bar', [:])
text([hyphen: hyphen, underscore: underscore])
` }, undefined, undefined, context([hyphen, underscore]), host);
	assert.equal(result.isError, undefined, outputOf(result));
	const output = outputOf(result);
	assert.match(output, /hyphen tool/);
	assert.match(output, /underscore tool/);
	assert.equal(result.details?.calls.length, 2);
});

test("real JVM accepts a one-argument tools.call", { skip: !LIVE, timeout: 60_000 }, async () => {
	const tool = fakeTool("ping", {
		execute: async () => ({ content: [{ type: "text", text: "pong" }], details: {} }),
	});
	const result = await executeGroovyMode("live-one-arg-call", { code: "text(tools.call('ping'))" }, undefined, undefined, context([tool]), host);
	assert.equal(result.isError, undefined, outputOf(result));
	assert.match(outputOf(result), /pong/);
	assert.equal(result.details?.calls[0]?.name, "ping");
});

test("real JVM exits after a script leaves a non-daemon pool open", { skip: !LIVE, timeout: 60_000 }, async () => {
	const result = await executeGroovyMode("live-nondaemon", { code: `// @options: {"timeout_ms": 20000}
def pool = java.util.concurrent.Executors.newFixedThreadPool(1)
pool.submit { }
println 'pool-done'
'returned'
` }, undefined, undefined, context(), host);
	assert.equal(result.isError, undefined, outputOf(result));
	const output = outputOf(result);
	assert.match(output, /pool-done/);
	assert.match(output, /returned/);
	assert.doesNotMatch(output, /Script timed out/);
});

test("real JVM keeps the original script error when cleanup hits the output limit", { skip: !LIVE, timeout: 120_000 }, async () => {
	const result = await executeGroovyMode("live-flush-limit", { code: `// @options: {"max_output_tokens": 100}
100_000.times { text('x') }
print('partial-without-newline')
throw new IllegalStateException('ORIGINAL_ERROR_MSG')
` }, undefined, undefined, context(), host);
	assert.equal(result.isError, true);
	assert.ok(result.details?.fullOutputPath);
	const full = await readFile(result.details?.fullOutputPath ?? "", "utf8");
	assert.match(full, /ORIGINAL_ERROR_MSG/);
	assert.match(full, /IllegalStateException/);
	assert.match(full, /script\.groovy/);
});

test("real JVM rejects an empty image payload", { skip: !LIVE, timeout: 60_000 }, async () => {
	const result = await executeGroovyMode("live-empty-image", { code: "image([type: 'image', data: '', mimeType: 'image/png'])" }, undefined, undefined, context(), host);
	assert.equal(result.isError, true);
	assert.match(outputOf(result), /empty image payload/);
});

test("real JVM keeps ALL_TOOLS entries immutable", { skip: !LIVE, timeout: 60_000 }, async () => {
	const result = await executeGroovyMode("live-all-tools-immutable", { code: `
def entry = ALL_TOOLS[0]
text([name: entry.name, listSize: ALL_TOOLS.size()])
try {
	entry.name = 'mutated'
	text 'entry mutation succeeded'
} catch (UnsupportedOperationException expected) {
	text 'entry mutation refused'
}
try {
	ALL_TOOLS.add([:])
	text 'list mutation succeeded'
} catch (UnsupportedOperationException expected) {
	text 'list mutation refused'
}
` }, undefined, undefined, context(), host);
	assert.equal(result.isError, undefined, outputOf(result));
	const output = outputOf(result);
	assert.match(output, /entry mutation refused/);
	assert.match(output, /list mutation refused/);
	assert.doesNotMatch(output, /mutation succeeded/);
});
