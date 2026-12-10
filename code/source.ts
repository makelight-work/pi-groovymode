import type { GroovyModeSourceOptions } from "./types.js";

export const GROOVYMODE_OPTIONS_PREFIX = "// @options:";
const MAX_TIMEOUT_MS = 2_147_483_647;

export class GroovyModeSourceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GroovyModeSourceError";
	}
}

function parseOptions(source: string): GroovyModeSourceOptions {
	let value: unknown;
	try {
		value = JSON.parse(source);
	} catch (error) {
		throw new GroovyModeSourceError(
			`The @options value must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new GroovyModeSourceError("The @options value must be a JSON object.");
	}
	const fields = value as Record<string, unknown>;
	for (const key of Object.keys(fields)) {
		if (key !== "timeout_ms" && key !== "max_output_tokens") {
			throw new GroovyModeSourceError(`Unknown @options field \`${key}\`.`);
		}
	}
	const result: GroovyModeSourceOptions = {};
	if (fields.timeout_ms !== undefined) {
		if (
			typeof fields.timeout_ms !== "number" ||
			!Number.isSafeInteger(fields.timeout_ms) ||
			fields.timeout_ms <= 0 ||
			fields.timeout_ms > MAX_TIMEOUT_MS
		) {
			throw new GroovyModeSourceError(`timeout_ms must be an integer from 1 through ${MAX_TIMEOUT_MS}.`);
		}
		result.timeoutMs = fields.timeout_ms;
	}
	if (fields.max_output_tokens !== undefined) {
		if (
			typeof fields.max_output_tokens !== "number" ||
			!Number.isSafeInteger(fields.max_output_tokens) ||
			fields.max_output_tokens < 0
		) {
			throw new GroovyModeSourceError("max_output_tokens must be a non-negative integer.");
		}
		result.maxOutputTokens = fields.max_output_tokens;
	}
	return result;
}

/** Split Groovy source from its optional first-line options directive. */
export function parseGroovyModeSource(input: string): {
	code: string;
	options: GroovyModeSourceOptions;
} {
	if (input.trim() === "") {
		throw new GroovyModeSourceError("Expected non-empty Groovy source.");
	}
	const lines = input.split("\n");
	const misplaced = lines.findIndex(
		(line, index) => index > 0 && line.trimStart().startsWith(GROOVYMODE_OPTIONS_PREFIX),
	);
	if (misplaced >= 0) {
		throw new GroovyModeSourceError(`The @options line must be first. Found it on line ${misplaced + 1}.`);
	}
	const firstLine = (lines[0] ?? "").replace(/\r$/, "").trimStart();
	if (!firstLine.startsWith(GROOVYMODE_OPTIONS_PREFIX)) {
		return { code: input, options: {} };
	}
	const newline = input.indexOf("\n");
	if (newline === -1 || input.slice(newline + 1).trim() === "") {
		throw new GroovyModeSourceError("The @options line must be followed by Groovy source.");
	}
	return {
		code: input.slice(newline),
		options: parseOptions(firstLine.slice(GROOVYMODE_OPTIONS_PREFIX.length).trim()),
	};
}
