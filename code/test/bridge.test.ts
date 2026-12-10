import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { GroovyToolBridge } from "../bridge.js";
import { toGroovyToolDeclaration } from "../catalog.js";
import type { CallableTool } from "../types.js";
import { cleanup, fakeContext, fakeTool, outcome, temporaryDirectory } from "./helpers.js";

function callable(tool = fakeTool("read")): CallableTool[] {
	return [{ tool, declaration: toGroovyToolDeclaration(tool) }];
}

async function post(port: number, token: string | number, body: unknown, authorized = true): Promise<Response> {
	return fetch(`http://127.0.0.1:${port}/v1/tool`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(authorized ? { authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(body),
	});
}

test("the bridge validates credentials and returns text tool values", async () => {
	const cwd = await temporaryDirectory();
	let received: any;
	const ctx = fakeContext(cwd, [fakeTool("read")], async (name, args, options) => {
		received = { name, args, signal: options?.signal };
		return outcome("parent/1", "file contents");
	});
	const bridge = new GroovyToolBridge(callable(), ctx, undefined, () => undefined);
	try {
		const { port, token } = await bridge.start();
		const unauthorized = await post(port, token, {}, false);
		assert.equal(unauthorized.status, 401);
		const response = await post(port, token, { requestId: "r1", name: "read", args: { path: "a.txt" } });
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { ok: true, value: "file contents" });
		assert.equal(received.name, "read");
		assert.deepEqual(received.args, { path: "a.txt" });
		assert.ok(received.signal instanceof AbortSignal);
	} finally {
		const details = await bridge.close();
		assert.equal(details.calls[0]?.status, "ok");
		await cleanup(cwd);
	}
});

test("structured content survives an error result like CodeMode", async () => {
	const cwd = await temporaryDirectory();
	const tool = fakeTool("mcp__docs__search", { outputSchema: { type: "object" } });
	const ctx = fakeContext(cwd, [tool], async () => outcome("parent/2", "failed", {
		isError: true,
		structuredContent: { results: [], error: "failed" },
	}));
	const bridge = new GroovyToolBridge(callable(tool), ctx, undefined, () => undefined);
	try {
		const { port, token } = await bridge.start();
		const response = await post(port, token, { requestId: "r2", name: tool.name, args: {} });
		assert.deepEqual(await response.json(), { ok: true, value: { results: [], error: "failed" } });
	} finally {
		const details = await bridge.close();
		assert.equal(details.calls[0]?.status, "error");
		await cleanup(cwd);
	}
});

test("unknown tools and text failures reject through the protocol", async () => {
	const cwd = await temporaryDirectory();
	const ctx = fakeContext(cwd, [fakeTool("read")], async () => outcome("parent/3", "permission denied", { isError: true }));
	const bridge = new GroovyToolBridge(callable(), ctx, undefined, () => undefined);
	try {
		const { port, token } = await bridge.start();
		const unknown = await post(port, token, { requestId: "r3", name: "missing", args: {} });
		assert.equal(unknown.status, 404);
		const failed = await post(port, token, { requestId: "r4", name: "read", args: {} });
		assert.deepEqual(await failed.json(), { ok: false, error: { message: "permission denied" } });
	} finally {
		await bridge.close();
		await cleanup(cwd);
	}
});

test("independent HTTP exchanges execute tools concurrently", async () => {
	const cwd = await temporaryDirectory();
	let active = 0;
	let maximum = 0;
	const ctx = fakeContext(cwd, [fakeTool("read")], async (_name, args: any) => {
		active++;
		maximum = Math.max(maximum, active);
		await new Promise((resolve) => setTimeout(resolve, 25));
		active--;
		return outcome(`parent/${args.id}`, `value-${args.id}`);
	});
	const bridge = new GroovyToolBridge(callable(), ctx, undefined, () => undefined);
	try {
		const { port, token } = await bridge.start();
		const responses = await Promise.all(Array.from({ length: 6 }, (_, id) =>
			post(port, token, { requestId: `r-${id}`, name: "read", args: { id } }).then((response) => response.json()),
		));
		assert.deepEqual(responses.map((value: any) => value.value).sort(), ["value-0", "value-1", "value-2", "value-3", "value-4", "value-5"]);
		assert.ok(maximum > 1);
	} finally {
		await bridge.close();
		await cleanup(cwd);
	}
});

test("closing the bridge aborts pending nested calls", async () => {
	const cwd = await temporaryDirectory();
	let nestedSignal: AbortSignal | undefined;
	let started: (() => void) | undefined;
	const startedPromise = new Promise<void>((resolve) => { started = resolve; });
	const ctx = fakeContext(cwd, [fakeTool("read")], async (_name, _args, options) => {
		nestedSignal = options?.signal;
		started?.();
		return new Promise((resolve) => {
		options?.signal?.addEventListener("abort", () => resolve(outcome("parent/abort", "cancelled", { isError: true })), { once: true });
		});
	});
	const bridge = new GroovyToolBridge(callable(), ctx, undefined, () => undefined);
	const { port, token } = await bridge.start();
	const request = post(port, token, { requestId: "slow", name: "read", args: {} });
	await startedPromise;
	await bridge.close();
	await Promise.allSettled([request]);
	assert.equal(nestedSignal?.aborted, true);
	await cleanup(cwd);
});

test("missing, empty, and wrong bearer credentials are rejected", async () => {
	const cwd = await temporaryDirectory();
	const ctx = fakeContext(cwd, [fakeTool("read")], async () => outcome("parent/auth", "value"));
	const bridge = new GroovyToolBridge(callable(), ctx, undefined, () => undefined);
	try {
		const { port, token } = await bridge.start();
		const body = { requestId: "auth", name: "read", args: {} };
		assert.equal((await post(port, token, body, false)).status, 401);
		assert.equal((await post(port, "", body)).status, 401);
		assert.equal((await post(port, `${token}x`, body)).status, 401);
		assert.equal((await post(port, token.slice(0, -1), body)).status, 401);
		assert.equal((await post(port, token, body)).status, 200);
	} finally {
		await bridge.close();
		await cleanup(cwd);
	}
});

test("an empty tool name returns 400 instead of 404", async () => {
	const cwd = await temporaryDirectory();
	const ctx = fakeContext(cwd, [fakeTool("read")], async () => outcome("parent/empty", "value"));
	const bridge = new GroovyToolBridge(callable(), ctx, undefined, () => undefined);
	try {
		const { port, token } = await bridge.start();
		const response = await post(port, token, { requestId: "r-empty", name: "", args: {} });
		assert.equal(response.status, 400);
		assert.match((await response.json()).error.message, /non-empty strings/);
	} finally {
		await bridge.close();
		await cleanup(cwd);
	}
});

test("a multibyte response over 32 MiB returns the bridge fallback", async () => {
	const cwd = await temporaryDirectory();
	const payload = "\u20ac".repeat(11_500_000);
	const ctx = fakeContext(cwd, [fakeTool("read")], async () => outcome("parent/big", payload));
	const bridge = new GroovyToolBridge(callable(), ctx, undefined, () => undefined);
	try {
		const { port, token } = await bridge.start();
		const response = await post(port, token, { requestId: "big", name: "read", args: {} });
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.equal(body.ok, false);
		assert.match(body.error.message, /exceeded the 32 MiB bridge limit/);
		assert.equal(response.headers.get("cache-control"), "no-store");
	} finally {
		await bridge.close();
		await cleanup(cwd);
	}
});

test("late publishes are suppressed after the bridge closes", async () => {
	const cwd = await temporaryDirectory();
	const published: number[] = [];
	let started: (() => void) | undefined;
	const startedPromise = new Promise<void>((resolve) => { started = resolve; });
	const ctx = fakeContext(cwd, [fakeTool("read")], async () => {
		started?.();
		await new Promise((resolve) => setTimeout(resolve, 60));
		return outcome("parent/late", "late value");
	});
	const bridge = new GroovyToolBridge(callable(), ctx, undefined, (details) => published.push(details.calls.length));
	const { port, token } = await bridge.start();
	const request = post(port, token, { requestId: "late", name: "read", args: {} }).catch(() => undefined);
	await startedPromise;
	const beforeClose = published.length;
	const details = await bridge.close();
	const afterClose = published.length;
	await Promise.allSettled([request]);
	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.ok(beforeClose >= 1);
	assert.equal(afterClose, beforeClose + 1);
	assert.equal(published.length, afterClose);
	assert.equal(details.calls.length, 1);
	await cleanup(cwd);
});

test("a request that is mid-body during close starts no nested tool", async () => {
	const cwd = await temporaryDirectory();
	let started = false;
	const ctx = fakeContext(cwd, [fakeTool("read")], async () => {
		started = true;
		return outcome("parent/mid", "value");
	});
	const bridge = new GroovyToolBridge(callable(), ctx, undefined, () => undefined);
	const { port, token } = await bridge.start();
	const pending = httpRequest({
		host: "127.0.0.1",
		port,
		path: "/v1/tool",
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
	});
	const settled = new Promise<void>((resolve) => {
		pending.on("error", () => resolve());
		pending.on("response", (response) => {
			response.resume();
			response.on("end", () => resolve());
		});
	});
	pending.write('{"requestId":"mid","name":"read",');
	await new Promise((resolve) => setTimeout(resolve, 20));
	await bridge.close();
	pending.end('"args":{}}');
	await settled;
	assert.equal(started, false);
	await cleanup(cwd);
});
