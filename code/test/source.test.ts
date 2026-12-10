import assert from "node:assert/strict";
import test from "node:test";
import { parseGroovyModeSource, GroovyModeSourceError } from "../source.js";

test("plain source remains unchanged", () => {
	assert.deepEqual(parseGroovyModeSource("text 'hello'\n"), { code: "text 'hello'\n", options: {} });
});

test("the options line configures execution and preserves a source newline", () => {
	const parsed = parseGroovyModeSource('// @options: {"timeout_ms": 1234, "max_output_tokens": 0}\ntext "x"');
	assert.equal(parsed.code, "\ntext \"x\"");
	assert.deepEqual(parsed.options, { timeoutMs: 1234, maxOutputTokens: 0 });
});

test("invalid and misplaced options fail loudly", () => {
	assert.throws(() => parseGroovyModeSource("  "), GroovyModeSourceError);
	assert.throws(() => parseGroovyModeSource("text 'x'\n// @options: {}"), /must be first/);
	assert.throws(() => parseGroovyModeSource("// @options: {}"), /followed by Groovy/);
	assert.throws(() => parseGroovyModeSource('// @options: {"timeout_ms": 0}\ntext 1'), /timeout_ms/);
	assert.throws(() => parseGroovyModeSource('// @options: {"other": 1}\ntext 1'), /Unknown/);
});
