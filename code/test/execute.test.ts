import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { executeGroovyMode } from "../execute.js";
import type { GroovyProcessRequest } from "../runtime.js";
import type { GroovyModeHost } from "../types.js";
import { cleanup, fakeContext, fakeRuntime, fakeTool, outcome, temporaryDirectory } from "./helpers.js";

/** Point the resolver at a JDK and a Groovy layout inside the test scratch directory. */
async function prepareRuntime(cwd: string): Promise<void> {
	const runtime = await fakeRuntime(cwd);
	process.env.JAVA_HOME = runtime.javaHome;
	process.env.GROOVY_HOME = runtime.groovyHome;
}

const host: GroovyModeHost = {
	exec: async () => { throw new Error("Unexpected real process launch"); },
	getToolNamespace: () => undefined,
	getToolGuidelines: () => new Map(),
};

async function callBridge(request: GroovyProcessRequest, name = "read", args: unknown = { path: "a.txt" }): Promise<any> {
	const response = await fetch(`http://127.0.0.1:${request.configuration.port}/v1/tool`, {
		method: "POST",
		headers: { authorization: `Bearer ${request.configuration.token}`, "content-type": "application/json" },
		body: JSON.stringify({ requestId: "test-request", name, args }),
	});
	return response.json();
}

function textOf(result: any): string {
	return result.content.filter((item: any) => item.type === "text").map((item: any) => item.text).join("\n");
}

test("an invocation connects script output to real nested bridge calls", async () => {
	const cwd = await temporaryDirectory();
	await prepareRuntime(cwd);
	const tool = fakeTool("read");
	const ctx = fakeContext(cwd, [tool], async () => outcome("parent/1", "hello from pi"));
	const updates: number[] = [];
	try {
		const result = await executeGroovyMode("parent", { code: '// @options: {"max_output_tokens": 100}\ntools.read(path: "a.txt")' }, undefined, (update) => {
			updates.push(update.details?.calls.length ?? 0);
		}, ctx, host, {
			processRunner: async (request) => {
				assert.equal(request.configuration.workspaceRoot, cwd);
				const bridgeResult = await callBridge(request);
				await writeFile(request.configuration.eventLogPath, `${JSON.stringify({ type: "text", text: bridgeResult.value })}\n`, "utf8");
				await writeFile(request.configuration.resultPath, JSON.stringify({ ok: true, hasReturnValue: true, value: { done: true } }), "utf8");
				return { code: 0, killed: false, truncated: false, stdout: "", stderr: "" };
			},
		});
		assert.equal(result.isError, undefined);
		assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /Script completed/);
		const output = textOf(result);
		assert.match(output, /hello from pi/);
		assert.match(output, /\{"done":true\}/);
		assert.equal(result.details?.calls[0]?.status, "ok");
		assert.ok(updates.length >= 3);
		assert.deepEqual(await readdir(join(cwd, "var", "tmp", "groovymode")), []);
	} finally {
		await cleanup(cwd);
	}
});

test("script failures retain earlier output and failed tool records", async () => {
	const cwd = await temporaryDirectory();
	await prepareRuntime(cwd);
	const tool = fakeTool("read");
	const ctx = fakeContext(cwd, [tool], async () => outcome("parent/2", "read blocked", { isError: true }));
	try {
		const result = await executeGroovyMode("parent", { code: "tools.read(path: 'secret')" }, undefined, undefined, ctx, host, {
			processRunner: async (request) => {
				const bridgeResult = await callBridge(request);
				assert.equal(bridgeResult.ok, false);
				await writeFile(request.configuration.eventLogPath, `${JSON.stringify({ type: "text", text: "before failure" })}\n`, "utf8");
				await writeFile(request.configuration.resultPath, JSON.stringify({
					ok: false,
					error: { kind: "script", name: "GroovyModeToolException", message: bridgeResult.error.message },
				}), "utf8");
				return { code: 0, killed: false, truncated: false, stdout: "", stderr: "" };
			},
		});
		assert.equal(result.isError, true);
		const output = textOf(result);
		assert.match(output, /before failure/);
		assert.match(output, /read blocked/);
		assert.match(output, /not undone/);
		assert.equal(result.details?.calls[0]?.status, "error");
	} finally {
		await cleanup(cwd);
	}
});

test("a deadline that elapses aborts the invocation and reports a timeout", async () => {
	const cwd = await temporaryDirectory();
	await prepareRuntime(cwd);
	const ctx = fakeContext(cwd, [], async () => { throw new Error("No tools expected"); });
	try {
		const result = await executeGroovyMode("parent", { code: '// @options: {"timeout_ms": 25}\nwhile (true) { }' }, undefined, undefined, ctx, host, {
			processRunner: async (request) => {
				await writeFile(request.configuration.eventLogPath, `${JSON.stringify({ type: "console", text: "started" })}\n`, "utf8");
				await new Promise<void>((resolve) => {
					if (request.signal?.aborted) resolve();
					else request.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				assert.equal(request.signal?.aborted, true);
				return { code: 143, killed: true, truncated: false, stdout: "", stderr: "" };
			},
		});
		assert.equal(result.isError, true);
		const output = textOf(result);
		assert.match(output, /started/);
		assert.match(output, /Script timed out: Execution exceeded 25 ms/);
	} finally {
		await cleanup(cwd);
	}
});

test("an external JVM kill is not reported as a timeout", async () => {
	const cwd = await temporaryDirectory();
	await prepareRuntime(cwd);
	const ctx = fakeContext(cwd, [], async () => { throw new Error("No tools expected"); });
	try {
		const result = await executeGroovyMode("parent", { code: '// @options: {"timeout_ms": 60000}\ntext "x"' }, undefined, undefined, ctx, host, {
			processRunner: async () => ({ code: 137, killed: true, truncated: false, stdout: "", stderr: "Killed externally" }),
		});
		assert.equal(result.isError, true);
		const output = textOf(result);
		assert.doesNotMatch(output, /Script timed out/);
		assert.match(output, /Script sandbox failed: The JVM ended without a result \(exit code 137\)/);
		assert.match(output, /Killed externally/);
	} finally {
		await cleanup(cwd);
	}
});

test("an abort before launch does not start the JVM", async () => {
	const cwd = await temporaryDirectory();
	await prepareRuntime(cwd);
	const ctx = fakeContext(cwd, [], async () => { throw new Error("No tools expected"); });
	const controller = new AbortController();
	controller.abort();
	let launched = false;
	try {
		const result = await executeGroovyMode("parent", { code: "text 'never'" }, controller.signal, undefined, ctx, host, {
			processRunner: async () => {
				launched = true;
				return { code: 0, killed: false, truncated: false, stdout: "", stderr: "" };
			},
		});
		assert.equal(launched, false);
		assert.equal(result.isError, true);
		assert.match(textOf(result), /Script aborted/);
	} finally {
		await cleanup(cwd);
	}
});

test("a pre-aborted signal performs no invocation filesystem work", async () => {
	const cwd = await temporaryDirectory();
	await prepareRuntime(cwd);
	const ctx = fakeContext(cwd, [], async () => { throw new Error("No tools expected"); });
	const controller = new AbortController();
	controller.abort();
	try {
		const result = await executeGroovyMode("parent", { code: "text 'never'" }, controller.signal, undefined, ctx, host);
		assert.equal(result.isError, true);
		assert.equal(existsSync(join(cwd, "var", "tmp", "groovymode")), false);
		assert.match(textOf(result), /Script aborted/);
	} finally {
		await cleanup(cwd);
	}
});

test("the configuration written to disk equals the normalized request configuration", async () => {
	const cwd = await temporaryDirectory();
	await prepareRuntime(cwd);
	const ctx = fakeContext(cwd, [fakeTool("read")], async () => outcome("parent/3", "ok"));
	try {
		await executeGroovyMode("parent", { code: "text 'x'" }, undefined, undefined, ctx, host, {
			processRunner: async (request) => {
				const onDisk = JSON.parse(await readFile(request.configurationPath, "utf8"));
				assert.deepEqual(onDisk, request.configuration);
				assert.equal(onDisk.workspaceRoot, request.configuration.workspaceRoot);
				assert.equal(onDisk.eventLogPath, request.configuration.eventLogPath);
				assert.equal(onDisk.resultPath, request.configuration.resultPath);
				await writeFile(request.configuration.resultPath, JSON.stringify({ ok: true }), "utf8");
				return { code: 0, killed: false, truncated: false, stdout: "", stderr: "" };
			},
		});
	} finally {
		await cleanup(cwd);
	}
});

test("malformed output events are skipped instead of discarding the run", async () => {
	const cwd = await temporaryDirectory();
	await prepareRuntime(cwd);
	const ctx = fakeContext(cwd, [], async () => { throw new Error("No tools expected"); });
	try {
		const result = await executeGroovyMode("parent", { code: "text 'x'" }, undefined, undefined, ctx, host, {
			processRunner: async (request) => {
				await writeFile(request.configuration.eventLogPath, [
					JSON.stringify({ type: "text", text: "kept output" }),
					"{not json",
					JSON.stringify({ type: "unknown", text: "bad shape" }),
					JSON.stringify({ type: "text" }),
					JSON.stringify({ type: "text", text: "second kept" }),
				].join("\n"), "utf8");
				await writeFile(request.configuration.resultPath, JSON.stringify({ ok: true }), "utf8");
				return { code: 0, killed: false, truncated: false, stdout: "", stderr: "" };
			},
		});
		assert.equal(result.isError, undefined);
		const output = textOf(result);
		assert.match(output, /kept output/);
		assert.match(output, /second kept/);
		assert.match(output, /Could not parse output event 2/);
		assert.match(output, /Ignored malformed output event 3/);
		assert.match(output, /Ignored malformed output event 4/);
		assert.doesNotMatch(output, /at Object|node:internal/);
	} finally {
		await cleanup(cwd);
	}
});

test("a discovery failure releases the watchdog timer and abort listener", async () => {
	const cwd = await temporaryDirectory();
	await prepareRuntime(cwd);
	const libs = join(cwd, "constructs", "demo", "libs");
	await mkdir(libs, { recursive: true });
	await writeFile(join(libs, "a;b.jar"), "jar", "utf8");
	const ctx = { ...fakeContext(cwd, [], async () => { throw new Error("No tools expected"); }), isProjectTrusted: () => true };
	const listeners = new Map<string, unknown>();
	const signal = {
		aborted: false,
		addEventListener: (type: string, listener: unknown) => { listeners.set(type, listener); },
		removeEventListener: (type: string) => { listeners.delete(type); },
	} as unknown as AbortSignal;
	const created = new Set<unknown>();
	const cleared = new Set<unknown>();
	const originalSetTimeout = globalThis.setTimeout;
	const originalClearTimeout = globalThis.clearTimeout;
	globalThis.setTimeout = ((callback: never, ms?: number, ...rest: never[]) => {
		const handle = originalSetTimeout(callback, ms, ...rest);
		created.add(handle);
		return handle;
	}) as typeof globalThis.setTimeout;
	globalThis.clearTimeout = ((handle: never) => {
		cleared.add(handle);
		return originalClearTimeout(handle);
	}) as typeof globalThis.clearTimeout;
	let launched = false;
	try {
		const result = await executeGroovyMode("parent", { code: '// @options: {"timeout_ms": 60000}\ntext "x"' }, signal, undefined, ctx, host, {
			processRunner: async () => {
				launched = true;
				return { code: 0, killed: false, truncated: false, stdout: "", stderr: "" };
			},
		});
		assert.equal(result.isError, true);
		assert.match(textOf(result), /classpath delimiter/);
		assert.equal(launched, false);
		assert.equal(listeners.size, 0, "the abort listener must be removed");
		assert.ok(created.size >= 1, "the watchdog timer must have been created");
		assert.deepEqual([...created].filter((handle) => !cleared.has(handle)), [], "no timer may outlive the call");
		assert.equal(existsSync(join(cwd, "var", "tmp", "groovymode")), false,
			"a discovery failure must create no invocation directory");
	} finally {
		globalThis.setTimeout = originalSetTimeout;
		globalThis.clearTimeout = originalClearTimeout;
		await cleanup(cwd);
	}
});

test("a malformed JVM result record is rejected with a warning", async () => {
	const cwd = await temporaryDirectory();
	await prepareRuntime(cwd);
	const ctx = fakeContext(cwd, [], async () => { throw new Error("No tools expected"); });
	try {
		const result = await executeGroovyMode("parent", { code: "text 'x'" }, undefined, undefined, ctx, host, {
			processRunner: async (request) => {
				await writeFile(request.configuration.resultPath, JSON.stringify({ ok: "yes" }), "utf8");
				return { code: 1, killed: false, truncated: false, stdout: "", stderr: "" };
			},
		});
		assert.equal(result.isError, true);
		assert.match(textOf(result), /The JVM result record was malformed/);
	} finally {
		await cleanup(cwd);
	}
});
