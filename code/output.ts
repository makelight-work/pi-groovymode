import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { formatSize } from "@earendil-works/pi-coding-agent";
import type { GroovyModeNestedCall } from "./types.js";

export const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
const CHARS_PER_TOKEN = 4;

export type GroovyContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Truncate from the start without splitting a UTF-16 surrogate pair. */
export function sliceHead(text: string, maxUnits: number): string {
	if (maxUnits <= 0) return "";
	const result = text.slice(0, maxUnits);
	return /[\uD800-\uDBFF]$/.test(result) ? result.slice(0, -1) : result;
}

/** Truncate from the end without splitting a UTF-16 surrogate pair. */
export function sliceTail(text: string, maxUnits: number): string {
	if (maxUnits <= 0) return "";
	const result = text.slice(-maxUnits);
	return /^[\uDC00-\uDFFF]/.test(result) ? result.slice(1) : result;
}

export interface GroovyOutputEvent {
	type: "text" | "console" | "image";
	text?: string;
	data?: string;
	mimeType?: string;
}

export interface GroovyRunError {
	kind: "script" | "timeout" | "aborted" | "sandbox";
	name?: string;
	message: string;
	stack?: string;
}

export interface GroovyRunResult {
	ok: boolean;
	hasReturnValue?: boolean;
	value?: unknown;
	error?: GroovyRunError;
}

function valueText(value: unknown): string {
	if (typeof value === "string") return value;
	return JSON.stringify(value) ?? String(value);
}

/** Convert runner events into model-facing content while separating console output. */
export function formatGroovyOutput(events: readonly GroovyOutputEvent[], result: GroovyRunResult): GroovyOutputEvent[] {
	const output = [...events];
	if (result.ok && result.hasReturnValue) output.push({ type: "text", text: valueText(result.value) });
	const textCount = output.filter((item) => item.type === "text").length;
	let textIndex = 0;
	const formatted: GroovyOutputEvent[] = [];
	const consoleLines: string[] = [];
	for (const item of output) {
		if (item.type === "console") {
			consoleLines.push(item.text ?? "");
		} else if (item.type === "text") {
			textIndex++;
			formatted.push({
				type: "text",
				text: textCount > 1 ? `==> text ${textIndex}/${textCount} <==\n${item.text ?? ""}` : (item.text ?? ""),
			});
		} else {
			formatted.push(item);
		}
	}
	if (consoleLines.length) {
		formatted.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	}
	return formatted;
}

/** Format a script failure without hiding side effects that already happened. */
export function formatGroovyError(error: GroovyRunError, calls: readonly GroovyModeNestedCall[]): string {
	let message: string;
	if (error.kind === "script") {
		message = error.stack ?? `${error.name ?? "Error"}: ${error.message}`;
	} else if (error.kind === "timeout") {
		message = `Script timed out: ${error.message}`;
	} else if (error.kind === "aborted") {
		message = `Script aborted: ${error.message}`;
	} else {
		message = `Script sandbox failed: ${error.message}`;
	}
	const summary = calls.length
		? `Tool calls made before the failure (they are not undone): ${calls.map((call) => `${call.name} (${call.status})`).join(", ")}`
		: "No tool calls were made.";
	return `${message}\n\n${summary}`;
}

async function writeOutputArtifact(cwd: string, directory: string, extension: string, value: string | Buffer): Promise<string> {
	const targetDirectory = join(cwd, "var", "tmp", "groovymode", directory);
	await mkdir(targetDirectory, { recursive: true });
	const path = join(targetDirectory, `${randomUUID()}${extension}`);
	await writeFile(path, value);
	return path;
}

const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

/** Save image output once and place its path immediately before the image. */
async function saveImages(items: readonly GroovyOutputEvent[], cwd: string): Promise<GroovyOutputEvent[]> {
	const saved = new Map<string, Promise<string>>();
	const result: GroovyOutputEvent[] = [];
	for (const item of items) {
		if (item.type !== "image") {
			result.push(item);
			continue;
		}
		const data = item.data ?? "";
		const mimeType = item.mimeType ?? "";
		const extension = IMAGE_EXTENSIONS[mimeType];
		if (!extension) {
			result.push({ type: "text", text: `[Image could not be saved: unsupported output image type ${mimeType}.]` });
			continue;
		}
		const key = `${mimeType}:${data}`;
		let label = saved.get(key);
		if (!label) {
			label = (async () => {
				const bytes = Buffer.from(data, "base64");
				try {
					const path = await writeOutputArtifact(cwd, "images", extension, bytes);
					return `[Image saved to ${path} (${mimeType}, ${formatSize(bytes.length)})]`;
				} catch (error) {
					return `[Image could not be saved: ${error instanceof Error ? error.message : String(error)}]`;
				}
			})();
			saved.set(key, label);
		}
		result.push({ type: "text", text: await label }, item);
	}
	return result;
}

/** Join adjacent text blocks so providers that concatenate blocks keep their line breaks. */
function joinAdjacentText(blocks: readonly GroovyContentBlock[]): GroovyContentBlock[] {
	const joined: GroovyContentBlock[] = [];
	for (const block of blocks) {
		const previous = joined[joined.length - 1];
		if (block.type === "text" && previous?.type === "text") {
			joined[joined.length - 1] = { type: "text", text: `${previous.text}\n${block.text}` };
			continue;
		}
		joined.push(block);
	}
	return joined;
}

/** Apply the token budget and save an untruncated text artifact when necessary. */
export async function prepareGroovyContent(
	events: readonly GroovyOutputEvent[],
	cwd: string,
	maxOutputTokens: number,
): Promise<{ content: GroovyContentBlock[]; fullOutputPath?: string }> {
	const texts = events.filter((item) => item.type !== "image").map((item) => item.text ?? "");
	const combined = texts.join("\n");
	const budget = maxOutputTokens * CHARS_PER_TOKEN;
	let processed = [...events];
	let fullOutputPath: string | undefined;
	if (texts.length && combined.length > budget) {
		const headChars = Math.floor(budget / 2);
		const tailChars = budget - headChars;
		const removed = combined.length - headChars - tailChars;
		let text = `Warning: truncated output (original token count: ${Math.ceil(combined.length / CHARS_PER_TOKEN)})\nTotal output lines: ${combined.split("\n").length}\n\n${sliceHead(combined, headChars)}…${Math.ceil(removed / CHARS_PER_TOKEN)} tokens truncated…${sliceTail(combined, tailChars)}`;
		try {
			fullOutputPath = await writeOutputArtifact(cwd, "output", ".txt", combined);
			text += `\n\n[Full output: ${fullOutputPath}]`;
		} catch (error) {
			text += `\n\n[Could not save full output: ${error instanceof Error ? error.message : String(error)}]`;
		}
		processed = [{ type: "text", text }, ...events.filter((item) => item.type === "image")];
	}
	const saved = await saveImages(processed, cwd);
	const blocks = saved.flatMap<GroovyContentBlock>((item) => {
		if (item.type === "image") return [{ type: "image" as const, data: item.data ?? "", mimeType: item.mimeType ?? "" }];
		return [{ type: "text" as const, text: item.text ?? "" }];
	});
	return {
		content: joinAdjacentText(blocks),
		...(fullOutputPath ? { fullOutputPath } : {}),
	};
}
