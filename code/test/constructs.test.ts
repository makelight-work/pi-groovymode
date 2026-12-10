import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { discoverConstructLoadPaths } from "../constructs.js";
import { cleanup, temporaryDirectory } from "./helpers.js";

test("missing Constructs and untrusted workspaces contribute no JVM paths", async () => {
	const cwd = await temporaryDirectory();
	try {
		assert.deepEqual(await discoverConstructLoadPaths(cwd, true), { classPath: [], modulePath: [] });
		const libs = join(cwd, "constructs", "example", "libs");
		await mkdir(libs, { recursive: true });
		await writeFile(join(libs, "library.jar"), "fixture");
		assert.deepEqual(await discoverConstructLoadPaths(cwd, false), { classPath: [], modulePath: [] });
	} finally {
		await cleanup(cwd);
	}
});

test("Construct JAR discovery is immediate, separate, and deterministic", async () => {
	const cwd = await temporaryDirectory();
	try {
		const alphaLibs = join(cwd, "constructs", "alpha", "libs");
		const alphaMods = join(cwd, "constructs", "alpha", "mods");
		const betaLibs = join(cwd, "constructs", "beta", "libs");
		const nested = join(alphaLibs, "nested");
		await mkdir(alphaMods, { recursive: true });
		await mkdir(betaLibs, { recursive: true });
		await mkdir(nested, { recursive: true });
		await Promise.all([
			writeFile(join(alphaLibs, "z.jar"), "z"),
			writeFile(join(alphaLibs, "a.jar"), "a"),
			writeFile(join(alphaLibs, "notes.txt"), "ignored"),
			writeFile(join(nested, "ignored.jar"), "ignored"),
			writeFile(join(alphaMods, "module.jar"), "module"),
			writeFile(join(betaLibs, "beta.jar"), "beta"),
			writeFile(join(cwd, "constructs", "not-a-construct"), "ignored"),
		]);
		assert.deepEqual(await discoverConstructLoadPaths(cwd, true), {
			classPath: [join(alphaLibs, "a.jar"), join(alphaLibs, "z.jar"), join(betaLibs, "beta.jar")],
			modulePath: [join(alphaMods, "module.jar")],
		});
	} finally {
		await cleanup(cwd);
	}
});

test("a file where a directory belongs is treated as absent", async () => {
	const cwd = await temporaryDirectory();
	try {
		await mkdir(join(cwd, "constructs", "demo"), { recursive: true });
		await writeFile(join(cwd, "constructs", "demo", "libs"), "not a directory");
		await writeFile(join(cwd, "constructs", "demo", "mods"), "not a directory");
		assert.deepEqual(await discoverConstructLoadPaths(cwd, true), { classPath: [], modulePath: [] });
	} finally {
		await cleanup(cwd);
	}
});

test("a file named constructs is treated as absent", async () => {
	const cwd = await temporaryDirectory();
	try {
		await writeFile(join(cwd, "constructs"), "not a directory");
		assert.deepEqual(await discoverConstructLoadPaths(cwd, true), { classPath: [], modulePath: [] });
	} finally {
		await cleanup(cwd);
	}
});

test("hidden and invalidly named directories are not Constructs", async () => {
	const cwd = await temporaryDirectory();
	try {
		const valid = join(cwd, "constructs", "real", "libs");
		const hidden = join(cwd, "constructs", ".staging", "libs");
		const underscore = join(cwd, "constructs", "_scratch", "libs");
		const spaced = join(cwd, "constructs", "with space", "libs");
		for (const directory of [valid, hidden, underscore, spaced]) {
			await mkdir(directory, { recursive: true });
			await writeFile(join(directory, "payload.jar"), "jar");
		}
		assert.deepEqual(await discoverConstructLoadPaths(cwd, true), {
			classPath: [join(valid, "payload.jar")],
			modulePath: [],
		});
	} finally {
		await cleanup(cwd);
	}
});

test("a JAR path containing the classpath delimiter is rejected", async () => {
	const cwd = await temporaryDirectory();
	try {
		const libs = join(cwd, "constructs", "demo", "libs");
		await mkdir(libs, { recursive: true });
		const jar = join(libs, "a;b.jar");
		await writeFile(jar, "jar");
		await assert.rejects(discoverConstructLoadPaths(cwd, true), /classpath delimiter.*a;b\.jar/);
	} finally {
		await cleanup(cwd);
	}
});

test("a symlinked Construct directory is skipped", async () => {
	const cwd = await temporaryDirectory();
	try {
		const outside = await temporaryDirectory();
		try {
			const target = join(outside, "libs");
			await mkdir(target, { recursive: true });
			await writeFile(join(target, "linked.jar"), "jar");
			await mkdir(join(cwd, "constructs"), { recursive: true });
			symlinkSync(outside, join(cwd, "constructs", "linked"), "junction");
			assert.deepEqual(await discoverConstructLoadPaths(cwd, true), { classPath: [], modulePath: [] });
		} finally {
			await cleanup(outside);
		}
	} finally {
		await cleanup(cwd);
	}
});

test("a Cygwin cwd resolves on Windows", { skip: process.platform !== "win32" }, async () => {
	const cwd = await temporaryDirectory();
	try {
		const libs = join(cwd, "constructs", "demo", "libs");
		await mkdir(libs, { recursive: true });
		await writeFile(join(libs, "payload.jar"), "jar");
		const cygwin = cwd.replace(/^([A-Za-z]):/, (_match, drive: string) => `/cygdrive/${drive.toLowerCase()}`).replace(/\\/g, "/");
		assert.deepEqual(await discoverConstructLoadPaths(cygwin, true), {
			classPath: [join(libs, "payload.jar")],
			modulePath: [],
		});
	} finally {
		await cleanup(cwd);
	}
});
