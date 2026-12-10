import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { GroovyToolBridge } from "./bridge.js";
import { discoverConstructLoadPaths } from "./constructs.js";
import { GROOVYMODE_TOOL_NAME, renderGroovyToolSample, toGroovyToolDeclaration } from "./catalog.js";
import {
	DEFAULT_MAX_OUTPUT_TOKENS,
	formatGroovyError,
	formatGroovyOutput,
	prepareGroovyContent,
	sliceTail,
	type GroovyOutputEvent,
	type GroovyRunError,
	type GroovyRunResult,
} from "./output.js";
import { parseGroovyModeSource } from "./source.js";
import {
	planJavaLaunch,
	normalizeProcessRequest,
	resolveGroovyRuntime,
	type GroovyProcessResult,
	type GroovyProcessRunner,
	type GroovyRunnerConfiguration,
} from "./runtime.js";
import type {
	CallableTool,
	GroovyModeContext,
	GroovyModeHost,
	GroovyModeToolDetails,
} from "./types.js";

const RUNNER_PATH = fileURLToPath(new URL("./runtime/GroovyModeRunner.groovy", import.meta.url));
const PROCESS_BUFFER_BYTES = 4 * 1024 * 1024;
const DIAGNOSTIC_CHARS = 8000;
const MAX_EVENT_LOG_BYTES = 64 * 1024 * 1024;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const EVENT_TYPES = new Set(["text", "console", "image"]);

export interface ExecuteGroovyModeOptions {
	processRunner?: GroovyProcessRunner;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.stack ?? error.message : String(error);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isOutputEvent(value: unknown): value is GroovyOutputEvent {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const event = value as Record<string, unknown>;
	if (typeof event.type !== "string" || !EVENT_TYPES.has(event.type)) return false;
	if (event.type === "image") return typeof event.data === "string" && typeof event.mimeType === "string";
	return typeof event.text === "string";
}

function isRunResult(value: unknown): value is GroovyRunResult {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const result = value as Record<string, unknown>;
	if (typeof result.ok !== "boolean") return false;
	if (result.hasReturnValue !== undefined && typeof result.hasReturnValue !== "boolean") return false;
	if (result.error === undefined) return true;
	if (typeof result.error !== "object" || result.error === null || Array.isArray(result.error)) return false;
	const error = result.error as Record<string, unknown>;
	if (typeof error.message !== "string") return false;
	return error.kind === undefined || typeof error.kind === "string";
}

async function readEvents(path: string): Promise<{ events: GroovyOutputEvent[]; warning?: string }> {
	let size: number;
	try {
		size = (await stat(path)).size;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { events: [] };
		return { events: [], warning: `Could not read output events: ${messageOf(error)}` };
	}
	if (size > MAX_EVENT_LOG_BYTES) {
		return { events: [], warning: `The output event log exceeded ${MAX_EVENT_LOG_BYTES} bytes and was not read.` };
	}
	try {
		const source = await readFile(path, "utf8");
		const events: GroovyOutputEvent[] = [];
		const warnings: string[] = [];
		for (const [index, line] of source.split(/\r?\n/).entries()) {
			if (!line.trim()) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch (error) {
				warnings.push(`Could not parse output event ${index + 1}: ${messageOf(error)}`);
				continue;
			}
			if (!isOutputEvent(parsed)) {
				warnings.push(`Ignored malformed output event ${index + 1}.`);
				continue;
			}
			events.push(parsed);
		}
		return { events, ...(warnings.length ? { warning: warnings.join("\n") } : {}) };
	} catch (error) {
		return { events: [], warning: `Could not read output events: ${messageOf(error)}` };
	}
}

async function readResult(path: string): Promise<{ result?: GroovyRunResult; warning?: string }> {
	let size: number;
	try {
		size = (await stat(path)).size;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		return { warning: `Could not read the JVM result: ${messageOf(error)}` };
	}
	if (size > MAX_RESULT_BYTES) {
		return { warning: `The JVM result exceeded ${MAX_RESULT_BYTES} bytes and was not read.` };
	}
	try {
		const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
		if (!isRunResult(parsed)) return { warning: "The JVM result record was malformed." };
		return { result: parsed };
	} catch (error) {
		return { warning: `Could not read the JVM result: ${messageOf(error)}` };
	}
}

function diagnostic(stdout: string, stderr: string): string {
	const text = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
	return text.length > DIAGNOSTIC_CHARS ? `…${sliceTail(text, DIAGNOSTIC_CHARS)}` : text;
}

function failureKind(parentAborted: boolean, timedOut: boolean): GroovyRunError["kind"] {
	if (timedOut) return "timeout";
	if (parentAborted) return "aborted";
	return "sandbox";
}

function abortedResult(wallTime: string): AgentToolResult<GroovyModeToolDetails> {
	const error: GroovyRunError = { kind: "aborted", message: "Execution was cancelled." };
	return {
		content: [
			{ type: "text", text: `Script failed\nWall time ${wallTime} seconds\nOutput:\n` },
			{ type: "text", text: `Script error:\n${formatGroovyError(error, [])}` },
		],
		details: { calls: [] },
		isError: true,
	};
}

/** Execute one script, preserving pi's nested tool semantics and partial output. */
export async function executeGroovyMode(
	_toolCallId: string,
	input: { code: string },
	signal: AbortSignal | undefined,
	onUpdate: ((result: AgentToolResult<GroovyModeToolDetails>) => void) | undefined,
	ctx: GroovyModeContext,
	host: GroovyModeHost,
	options: ExecuteGroovyModeOptions = {},
): Promise<AgentToolResult<GroovyModeToolDetails>> {
	const startedAt = performance.now();
	if (signal?.aborted) return abortedResult(((performance.now() - startedAt) / 1000).toFixed(1));

	const { code, options: sourceOptions } = parseGroovyModeSource(input.code);
	const invocation = new AbortController();
	let timedOut = false;
	const abortFromParent = () => invocation.abort();
	signal?.addEventListener("abort", abortFromParent, { once: true });
	const timeoutTimer = sourceOptions.timeoutMs === undefined
		? undefined
		: setTimeout(() => {
			timedOut = true;
			invocation.abort();
		}, sourceOptions.timeoutMs);
	timeoutTimer?.unref?.();

	const guidelines = host.getToolGuidelines();
	const namespaces = host.getToolNamespaces
		? host.getToolNamespaces()
		: new Map(ctx.tools.map((tool) => [tool.name, host.getToolNamespace(tool.name)]));
	const callable: CallableTool[] = ctx.tools
		.filter((tool) => tool.name !== GROOVYMODE_TOOL_NAME)
		.map((tool) => {
			const declaration = toGroovyToolDeclaration(tool, guidelines.get(tool.name), namespaces.get(tool.name));
			return { tool, declaration: { ...declaration, description: renderGroovyToolSample(declaration) } };
		});
	let details: GroovyModeToolDetails = { calls: [] };
	const publish = (next: GroovyModeToolDetails) => {
		details = next;
		onUpdate?.({ content: [], details: next });
	};
	publish(details);
	let invocationDirectory: string | undefined;
	let eventLogPath = "";
	let resultPath = "";
	let bridge: GroovyToolBridge | undefined;
	let processResult: GroovyProcessResult | undefined;
	let processError: unknown;
	try {
		// Runtime resolution and discovery run behind the invocation deadline too,
		// so a failure here must still release the timer and the abort listener.
		const [runtime, constructs] = await Promise.all([
			resolveGroovyRuntime(),
			discoverConstructLoadPaths(ctx.cwd, ctx.isProjectTrusted()),
		]);
		const temporaryRoot = join(ctx.cwd, "var", "tmp", "groovymode");
		await mkdir(temporaryRoot, { recursive: true });
		invocationDirectory = await mkdtemp(join(temporaryRoot, "run-"));
		const scriptPath = join(invocationDirectory, "script.groovy");
		const configurationPath = join(invocationDirectory, "config.json");
		eventLogPath = join(invocationDirectory, "events.jsonl");
		resultPath = join(invocationDirectory, "result.json");
		await writeFile(scriptPath, code, "utf8");
		bridge = new GroovyToolBridge(callable, ctx, invocation.signal, publish);
		const { port, token } = await bridge.start();
		const configuration: GroovyRunnerConfiguration = {
			port,
			token: String(token),
			workspaceRoot: ctx.cwd,
			eventLogPath,
			resultPath,
			tools: callable.map((entry) => entry.declaration),
		};
		const request = normalizeProcessRequest({
			runtime,
			constructClassPath: constructs.classPath,
			constructModulePath: constructs.modulePath,
			runnerPath: RUNNER_PATH,
			configurationPath,
			scriptPath,
			configuration,
			cwd: ctx.cwd,
			signal: invocation.signal,
			...(sourceOptions.timeoutMs !== undefined ? { timeoutMs: sourceOptions.timeoutMs } : {}),
		});
		await writeFile(configurationPath, JSON.stringify(request.configuration), { encoding: "utf8", mode: 0o600 });
		const run: GroovyProcessRunner = options.processRunner ?? (async (current) => {
			const launch = planJavaLaunch(current, dirname(current.configurationPath));
			if (launch.argumentFile) {
				await writeFile(launch.argumentFile.path, launch.argumentFile.content, { encoding: "utf8", mode: 0o600 });
			}
			return host.exec(current.runtime.javaExecutable, launch.args, {
				cwd: current.cwd,
				maxBuffer: PROCESS_BUFFER_BYTES,
				...(current.signal ? { signal: current.signal } : {}),
				...(current.timeoutMs !== undefined ? { timeout: current.timeoutMs } : {}),
			});
		});
		if (invocation.signal.aborted) {
			processError = undefined;
		} else {
			processResult = await run(request);
		}
	} catch (error) {
		processError = error;
	} finally {
		try {
			if (bridge) details = await bridge.close();
		} catch (error) {
			processError ??= error;
		}
	}

	try {
		const [{ events, warning: eventWarning }, { result: recovered, warning: resultWarning }] = invocationDirectory
			? await Promise.all([readEvents(eventLogPath), readResult(resultPath)])
			: [{ events: [] }, {}];
		const parentAborted = signal?.aborted === true;
		let result: GroovyRunResult;
		if (recovered) {
			result = recovered;
		} else {
			const kind = failureKind(parentAborted, timedOut);
			const message = processError
				? errorText(processError)
				: kind === "timeout"
					? `Execution exceeded ${sourceOptions.timeoutMs} ms.`
					: kind === "aborted"
						? "Execution was cancelled."
						: `The JVM ended without a result (exit code ${processResult?.code ?? "unknown"}).`;
			result = { ok: false, error: { kind, message } };
		}
		if (parentAborted) {
			result = { ok: false, error: { kind: "aborted", message: "Execution was cancelled." } };
		}
		if (!result.ok && !result.error) {
			result = { ok: false, error: { kind: "script", message: "The script failed without an error description." } };
		}
		if (result.ok && (processError || (processResult && processResult.code !== 0))) {
			result = {
				ok: false,
				error: {
					kind: failureKind(parentAborted, timedOut),
					message: processError ? errorText(processError) : `The JVM exited with code ${processResult?.code}.`,
				},
			};
		}
		const diagnostics = [eventWarning, resultWarning].filter((value): value is string => Boolean(value));
		if (processResult?.truncated) diagnostics.push("JVM diagnostics exceeded 4 MiB and were truncated.");
		const processDiagnostics = processResult ? diagnostic(processResult.stdout, processResult.stderr) : "";
		if (processDiagnostics) diagnostics.push(processDiagnostics);
		const eventStream = [...events];
		if (diagnostics.length) eventStream.push({ type: "console", text: diagnostics.join("\n") });
		const output = formatGroovyOutput(eventStream, result);
		if (!result.ok && result.error) {
			output.push({ type: "text", text: `Script error:\n${formatGroovyError(result.error, details.calls)}` });
		}
		const prepared = await prepareGroovyContent(output, ctx.cwd, sourceOptions.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS);
		if (prepared.fullOutputPath) details.fullOutputPath = prepared.fullOutputPath;
		const wallTime = ((performance.now() - startedAt) / 1000).toFixed(1);
		return {
			content: [
				{ type: "text", text: `${result.ok ? "Script completed" : "Script failed"}\nWall time ${wallTime} seconds\nOutput:\n` },
				...prepared.content,
			],
			details,
			...(result.ok ? {} : { isError: true }),
		};
	} finally {
		if (timeoutTimer) clearTimeout(timeoutTimer);
		signal?.removeEventListener("abort", abortFromParent);
		if (invocationDirectory) {
			await rm(invocationDirectory, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}
