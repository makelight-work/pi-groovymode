import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import type { CallableTool, GroovyModeContext, GroovyModeNestedCall, GroovyModeToolDetails } from "./types.js";

const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;
const CLOSE_GRACE_MS = 2_000;

class BridgeRequestError extends Error {
	constructor(
		message: string,
		readonly statusCode: number,
	) {
		super(message);
	}
}

function preview(value: unknown, maxChars: number): string {
	let text: string;
	try {
		text = JSON.stringify(value) ?? String(value);
	} catch {
		return "[unserializable arguments]";
	}
	return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}

function textOf(outcome: AgentToolCallOutcome): string {
	return (outcome.result.content ?? [])
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/** Compare bearer credentials without leaking length or prefix timing. */
function credentialsMatch(provided: string | undefined, token: string): boolean {
	if (!token || typeof provided !== "string") return false;
	const expected = Buffer.from(`Bearer ${token}`, "utf8");
	const actual = Buffer.from(provided, "utf8");
	if (expected.length !== actual.length) return false;
	return timingSafeEqual(expected, actual);
}

/** A short-lived authenticated bridge between one JVM and pi's nested tool runner. */
export class GroovyToolBridge {
	private readonly server: Server;
	private readonly tools = new Map<string, CallableTool>();
	private readonly calls: GroovyModeNestedCall[] = [];
	private readonly pending = new Map<string, AbortController>();
	private readonly active = new Set<Promise<unknown>>();
	private readonly onParentAbort = () => this.abortPending();
	private token = "";
	private port = 0;
	private closing = false;
	private publishSuppressed = false;

	constructor(
		callable: readonly CallableTool[],
		private readonly ctx: GroovyModeContext,
		private readonly invocationSignal: AbortSignal | undefined,
		private readonly publish: (details: GroovyModeToolDetails) => void,
	) {
		for (const entry of callable) this.tools.set(entry.tool.name, entry);
		this.server = createServer((request, response) => {
			void this.handle(request, response).catch((error) => {
				const status = error instanceof BridgeRequestError ? error.statusCode : 500;
				this.sendJson(response, status, {
					ok: false,
					error: { message: error instanceof Error ? error.message : String(error) },
				});
			});
		});
		this.invocationSignal?.addEventListener("abort", this.onParentAbort, { once: true });
	}

	/** Bind to an ephemeral loopback port and return its connection configuration. */
	async start(): Promise<{ port: number; token: string }> {
		if (this.invocationSignal?.aborted) throw new Error("Execution was aborted before the tool bridge started.");
		this.token = randomBytes(32).toString("base64url");
		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => reject(error);
			this.server.once("error", onError);
			this.server.listen(0, "127.0.0.1", () => {
				this.server.off("error", onError);
				resolve();
			});
		});
		const address = this.server.address() as AddressInfo;
		this.port = address.port;
		return { port: this.port, token: this.token };
	}

	private snapshot(): GroovyModeToolDetails {
		return { calls: this.calls.map((call) => ({ ...call })) };
	}

	/** Publish a snapshot unless the invocation already returned to pi. */
	private emit(): void {
		if (this.publishSuppressed) return;
		this.publish(this.snapshot());
	}

	private sendJson(response: ServerResponse, statusCode: number, value: unknown): void {
		if (response.destroyed || response.writableEnded) return;
		const body = JSON.stringify(value);
		if (Buffer.byteLength(body, "utf8") > MAX_RESPONSE_BYTES) {
			const fallback = JSON.stringify({ ok: false, error: { message: "The tool result exceeded the 32 MiB bridge limit." } });
			response.writeHead(200, {
				"content-type": "application/json; charset=utf-8",
				"content-length": Buffer.byteLength(fallback),
				"cache-control": "no-store",
			});
			response.end(fallback);
			return;
		}
		response.writeHead(statusCode, {
			"content-type": "application/json; charset=utf-8",
			"content-length": Buffer.byteLength(body),
			"cache-control": "no-store",
		});
		response.end(body);
	}

	private async readBody(request: IncomingMessage): Promise<unknown> {
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of request) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += buffer.length;
			if (size > MAX_REQUEST_BYTES) throw new BridgeRequestError("The tool request exceeded 4 MiB.", 413);
			chunks.push(buffer);
		}
		try {
			return JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch (error) {
			throw new BridgeRequestError(`Invalid JSON request: ${error instanceof Error ? error.message : String(error)}`, 400);
		}
	}

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (request.method !== "POST" || request.url !== "/v1/tool") {
			throw new BridgeRequestError("Use POST /v1/tool.", 404);
		}
		if (!credentialsMatch(request.headers.authorization, this.token)) {
			throw new BridgeRequestError("Invalid bridge credentials.", 401);
		}
		if (this.closing || this.invocationSignal?.aborted) {
			throw new BridgeRequestError("The Groovy invocation is no longer accepting tool calls.", 410);
		}
		const body = await this.readBody(request);
		if (this.closing || this.invocationSignal?.aborted) {
			throw new BridgeRequestError("The Groovy invocation is no longer accepting tool calls.", 410);
		}
		if (typeof body !== "object" || body === null || Array.isArray(body)) {
			throw new BridgeRequestError("The request body must be an object.", 400);
		}
		const { requestId, name, args } = body as Record<string, unknown>;
		if (typeof requestId !== "string" || !requestId || typeof name !== "string" || !name) {
			throw new BridgeRequestError("requestId and name must be non-empty strings.", 400);
		}
		const callable = this.tools.get(name);
		if (!callable) throw new BridgeRequestError(`Tool ${JSON.stringify(name)} is not callable.`, 404);
		if (this.pending.has(requestId)) throw new BridgeRequestError("The requestId is already in use.", 409);

		const controller = new AbortController();
		const record: GroovyModeNestedCall = {
			id: `${requestId}:pending`,
			requestId,
			name,
			args: preview(args, ARGS_PREVIEW_CHARS),
			status: "running",
		};
		this.calls.push(record);
		this.pending.set(requestId, controller);
		this.emit();
		const startedAt = performance.now();
		const abort = () => controller.abort();
		const onResponseClose = () => {
			if (!response.writableEnded) abort();
		};
		request.once("aborted", abort);
		response.once("close", onResponseClose);
		const execution = this.ctx.executeTool(name, args, { signal: controller.signal });
		this.active.add(execution);
		try {
			const outcome = await execution;
			record.id = outcome.toolCall.id;
			record.durationMs = performance.now() - startedAt;
			if (outcome.isError) {
				record.status = controller.signal.aborted ? "cancelled" : "error";
				record.error = preview(textOf(outcome) || `Tool ${name} failed`, ERROR_PREVIEW_CHARS);
			} else {
				record.status = "ok";
			}
			this.emit();
			const hasStructuredValue = callable.tool.outputSchema && outcome.result.structuredContent !== undefined;
			if (hasStructuredValue) {
				this.sendJson(response, 200, { ok: true, value: outcome.result.structuredContent });
			} else if (outcome.isError) {
				this.sendJson(response, 200, {
					ok: false,
					error: { message: textOf(outcome) || `Tool ${JSON.stringify(name)} failed.` },
				});
			} else {
				this.sendJson(response, 200, { ok: true, value: textOf(outcome) });
			}
		} catch (error) {
			record.durationMs = performance.now() - startedAt;
			record.status = controller.signal.aborted ? "cancelled" : "error";
			record.error = preview(error instanceof Error ? error.message : String(error), ERROR_PREVIEW_CHARS);
			this.emit();
			throw error;
		} finally {
			this.active.delete(execution);
			this.pending.delete(requestId);
			request.off("aborted", abort);
			response.off("close", onResponseClose);
		}
	}

	private abortPending(): void {
		for (const controller of this.pending.values()) controller.abort();
	}

	/** Mark interrupted calls, abort nested work, and release the loopback listener. */
	async close(): Promise<GroovyModeToolDetails> {
		if (this.closing) return this.snapshot();
		this.closing = true;
		this.invocationSignal?.removeEventListener("abort", this.onParentAbort);
		this.abortPending();
		for (const call of this.calls) {
			if (call.status === "running") call.status = "cancelled";
		}
		this.emit();
		this.publishSuppressed = true;
		this.server.closeAllConnections();
		if (this.server.listening) {
			await new Promise<void>((resolve) => this.server.close(() => resolve()));
		}
		if (this.active.size > 0) {
			const settled = Promise.allSettled([...this.active]);
			const grace = new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, CLOSE_GRACE_MS);
				timer.unref?.();
			});
			await Promise.race([settled, grace]);
		}
		this.token = "";
		return this.snapshot();
	}
}
