import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { formatGroovyError, formatGroovyOutput, prepareGroovyContent } from "../output.js";
import { cleanup, temporaryDirectory } from "./helpers.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("text, return values, and console output have stable sections", () => {
	const items = formatGroovyOutput(
		[{ type: "text", text: "first" }, { type: "console", text: "diagnostic" }],
		{ ok: true, hasReturnValue: true, value: { count: 2 } },
	);
	assert.equal(items[0]?.text, '==> text 1/2 <==\nfirst');
	assert.equal(items[1]?.text, '==> text 2/2 <==\n{"count":2}');
	assert.equal(items[2]?.text, "<console_output>\ndiagnostic\n</console_output>");
});

test("failure output names tool side effects", () => {
	const message = formatGroovyError({ kind: "script", message: "boom" }, [
		{ id: "1/1", requestId: "r1", name: "write", args: "{}", status: "ok" },
	]);
	assert.match(message, /boom/);
	assert.match(message, /write \(ok\)/);
	assert.match(message, /not undone/);
});

test("images are saved beside their model-facing image blocks", async () => {
	const cwd = await temporaryDirectory();
	try {
		const prepared = await prepareGroovyContent([{ type: "image", data: PNG, mimeType: "image/png" }], cwd, 100);
		assert.equal(prepared.content[0]?.type, "text");
		assert.match(prepared.content[0]?.text ?? "", /Image saved to/);
		assert.equal(prepared.content[1]?.type, "image");
		assert.equal(prepared.content[1]?.data, PNG);
	} finally {
		await cleanup(cwd);
	}
});

test("truncation retains both ends and saves the complete UTF-8 text", async () => {
	const cwd = await temporaryDirectory();
	try {
		const source = `begin-${"x".repeat(100)}-end`;
		const prepared = await prepareGroovyContent([{ type: "text", text: source }], cwd, 3);
		assert.ok(prepared.fullOutputPath);
		assert.equal(await readFile(prepared.fullOutputPath, "utf8"), source);
		const first = prepared.content[0];
		const text = first?.type === "text" ? first.text : "";
		assert.match(text, /begin-/);
		assert.match(text, /-end/);
		assert.match(text, /truncated output/);
	} finally {
		await cleanup(cwd);
	}
});

test("adjacent text blocks join with newlines and images stay separate", async () => {
	const cwd = await temporaryDirectory();
	try {
		const joined = await prepareGroovyContent([
			{ type: "text", text: "first" },
			{ type: "text", text: "second" },
		], cwd, 1000);
		assert.equal(joined.content.length, 1);
		assert.equal(joined.content[0]?.type === "text" ? joined.content[0].text : "", "first\nsecond");

		const split = await prepareGroovyContent([
			{ type: "text", text: "before" },
			{ type: "image", data: PNG, mimeType: "image/png" },
			{ type: "text", text: "after" },
		], cwd, 1000);
		assert.equal(split.content.length, 3);
		assert.equal(split.content[0]?.type, "text");
		assert.match(split.content[0]?.type === "text" ? split.content[0].text : "", /^before\n\[Image saved to/);
		assert.equal(split.content[1]?.type, "image");
		assert.equal(split.content[2]?.type === "text" ? split.content[2].text : "", "after");
	} finally {
		await cleanup(cwd);
	}
});

test("images deduplicate by mime type and unsupported types become notes", async () => {
	const cwd = await temporaryDirectory();
	try {
		const prepared = await prepareGroovyContent([
			{ type: "image", data: PNG, mimeType: "image/png" },
			{ type: "image", data: PNG, mimeType: "image/gif" },
			{ type: "image", data: PNG, mimeType: "image/svg+xml" },
		], cwd, 1000);
		const texts = prepared.content.filter((item) => item.type === "text").map((item) => item.type === "text" ? item.text : "");
		const images = prepared.content.filter((item) => item.type === "image");
		assert.equal(images.length, 2);
		assert.equal(texts.filter((text) => /Image saved to/.test(text)).length, 2);
		assert.equal(new Set(texts.filter((text) => /Image saved to/.test(text))).size, 2);
		assert.match(texts.join("\n"), /unsupported output image type image\/svg\+xml/);
	} finally {
		await cleanup(cwd);
	}
});
