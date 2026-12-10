import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import test from "node:test";
import {
	MAX_INLINE_ARGUMENTS_CHARS,
	buildJavaArguments,
	normalizeProcessRequest,
	planJavaLaunch,
	renderArgumentFile,
	resolveGroovyRuntime,
	type GroovyProcessRequest,
} from "../runtime.js";
import { cleanup, fakeRuntime, temporaryDirectory, withEnvironment } from "./helpers.js";

const JAVA = process.platform === "win32" ? "java.exe" : "java";
const REAL_JAVA = process.env.JAVA_HOME === undefined ? undefined : join(process.env.JAVA_HOME, "bin", JAVA);
const REAL_JAVA_SKIP = process.platform !== "win32" || REAL_JAVA === undefined;

function toCygwin(windowsPath: string): string {
	return windowsPath
		.replace(/^([A-Za-z]):/, (_match, drive: string) => `/cygdrive/${drive.toLowerCase()}`)
		.replace(/\\/g, "/");
}

test("Java arguments use the Groovy classpath and runner paths", () => {
	const args = buildJavaArguments({
		runtime: { javaExecutable: "java.exe", groovyHome: "C:\\tools\\groovy" },
		constructClassPath: [],
		constructModulePath: [],
		runnerPath: "G:\\workspace\\runner.groovy",
		configurationPath: "G:\\workspace\\config.json",
		scriptPath: "G:\\workspace\\script.groovy",
	});
	assert.ok(args.includes("-Xmx256m"));
	assert.ok(args.includes("groovy.ui.GroovyMain"));
	assert.ok(args.some((arg) => arg.includes("groovy") && arg.includes("lib")));
	assert.equal(args.at(-1), "G:\\workspace\\script.groovy");
	assert.ok(!args.includes("--module-path"));
	assert.ok(!args.includes("--add-modules"));
});

test("Construct libraries and modules occupy separate JVM paths", () => {
	const args = buildJavaArguments({
		runtime: { javaExecutable: "java.exe", groovyHome: "C:\\tools\\groovy" },
		constructClassPath: ["G:\\constructs\\plain\\libs\\plain jar.jar"],
		constructModulePath: ["G:\\constructs\\modular\\mods\\one.jar", "G:\\constructs\\modular\\mods\\two.jar"],
		runnerPath: "G:\\workspace\\runner.groovy",
		configurationPath: "G:\\workspace\\config.json",
		scriptPath: "G:\\workspace\\script.groovy",
	});
	assert.equal(args[args.indexOf("-cp") + 1], [
		"C:\\tools\\groovy\\lib\\*",
		"G:\\constructs\\plain\\libs\\plain jar.jar",
	].join(delimiter));
	assert.equal(args[args.indexOf("--module-path") + 1], [
		"G:\\constructs\\modular\\mods\\one.jar",
		"G:\\constructs\\modular\\mods\\two.jar",
	].join(delimiter));
	assert.equal(args[args.indexOf("--add-modules") + 1], "ALL-MODULE-PATH");
});

test("JAVA_HOME and GROOVY_HOME resolve the runtime", async () => {
	const root = await temporaryDirectory();
	try {
		const runtime = await fakeRuntime(root);
		await withEnvironment({ JAVA_HOME: runtime.javaHome, GROOVY_HOME: runtime.groovyHome }, async () => {
			const resolved = await resolveGroovyRuntime();
			assert.equal(resolved.javaExecutable, join(runtime.javaHome, "bin", JAVA));
			assert.equal(resolved.groovyHome, runtime.groovyHome);
		});
	} finally {
		await cleanup(root);
	}
});

test("a missing JAVA_HOME fails before GROOVY_HOME is read", async () => {
	await withEnvironment({ GROOVY_HOME: "C:/anywhere" }, async () => {
		await assert.rejects(resolveGroovyRuntime(), {
			message: "JAVA_HOME is not set. Set it to a JDK directory that contains bin/java.",
		});
	});
});

test("a missing GROOVY_HOME fails once JAVA_HOME resolves", async () => {
	const root = await temporaryDirectory();
	try {
		const runtime = await fakeRuntime(root);
		await withEnvironment({ JAVA_HOME: runtime.javaHome }, async () => {
			await assert.rejects(resolveGroovyRuntime(), {
				message: "GROOVY_HOME is not set. Set it to a Groovy directory that contains lib/groovy-*.jar.",
			});
		});
	} finally {
		await cleanup(root);
	}
});

test("empty and whitespace-only variables count as unset", async () => {
	await withEnvironment({ JAVA_HOME: "   ", GROOVY_HOME: "" }, async () => {
		await assert.rejects(resolveGroovyRuntime(), {
			message: "JAVA_HOME is not set. Set it to a JDK directory that contains bin/java.",
		});
	});
});

test("a JAVA_HOME without bin/java is rejected", async () => {
	const root = await temporaryDirectory();
	try {
		const runtime = await fakeRuntime(root);
		const javaHome = join(root, "empty-jdk");
		await mkdir(javaHome, { recursive: true });
		await withEnvironment({ JAVA_HOME: javaHome, GROOVY_HOME: runtime.groovyHome }, async () => {
			await assert.rejects(resolveGroovyRuntime(), {
				message: `JAVA_HOME contains no bin/${JAVA}: ${javaHome}`,
			});
		});
	} finally {
		await cleanup(root);
	}
});

test("a GROOVY_HOME without lib/groovy-*.jar is rejected", async () => {
	const root = await temporaryDirectory();
	try {
		const runtime = await fakeRuntime(root);
		const groovyHome = join(root, "unrelated-lib");
		await mkdir(join(groovyHome, "lib"), { recursive: true });
		await writeFile(join(groovyHome, "lib", "something-else.jar"), "jar", "utf8");
		await withEnvironment({ JAVA_HOME: runtime.javaHome, GROOVY_HOME: groovyHome }, async () => {
			await assert.rejects(resolveGroovyRuntime(), {
				message: `GROOVY_HOME contains no lib/groovy-*.jar: ${groovyHome}`,
			});
		});
	} finally {
		await cleanup(root);
	}
});

test("a Cygwin JAVA_HOME and GROOVY_HOME resolve to native paths", { skip: process.platform !== "win32" }, async () => {
	const root = await temporaryDirectory();
	try {
		const runtime = await fakeRuntime(root);
		await withEnvironment({
			JAVA_HOME: toCygwin(runtime.javaHome),
			GROOVY_HOME: toCygwin(runtime.groovyHome),
		}, async () => {
			const resolved = await resolveGroovyRuntime();
			assert.equal(resolved.javaExecutable, join(runtime.javaHome, "bin", "java.exe"));
			assert.equal(resolved.groovyHome, runtime.groovyHome);
		});
	} finally {
		await cleanup(root);
	}
});

test("process requests normalize every path the JVM reads", { skip: process.platform !== "win32" }, () => {
	const request = normalizeProcessRequest({
		runtime: { javaExecutable: "/cygdrive/c/java/bin/java.exe", groovyHome: "/cygdrive/g/groovy" },
		constructClassPath: ["/cygdrive/g/plain.jar"],
		constructModulePath: ["/cygdrive/g/modular.jar"],
		runnerPath: "/cygdrive/g/runner.groovy",
		configurationPath: "/cygdrive/g/config.json",
		scriptPath: "/cygdrive/g/script.groovy",
		configuration: {
			port: 1234,
			token: "token",
			workspaceRoot: "/cygdrive/g/work",
			eventLogPath: "/cygdrive/g/work/events.jsonl",
			resultPath: "/cygdrive/g/work/result.json",
			tools: [],
		},
		cwd: "/cygdrive/g/work",
	});
	assert.equal(request.cwd, "G:\\work");
	assert.equal(request.runtime.javaExecutable, "C:\\java\\bin\\java.exe");
	assert.equal(request.runtime.groovyHome, "G:\\groovy");
	assert.equal(request.constructClassPath[0], "G:\\plain.jar");
	assert.equal(request.constructModulePath[0], "G:\\modular.jar");
	assert.equal(request.runnerPath, "G:\\runner.groovy");
	assert.equal(request.configurationPath, "G:\\config.json");
	assert.equal(request.scriptPath, "G:\\script.groovy");
	assert.equal(request.configuration.workspaceRoot, "G:\\work");
	assert.equal(request.configuration.eventLogPath, "G:\\work\\events.jsonl");
	assert.equal(request.configuration.resultPath, "G:\\work\\result.json");
});

function launchRequest(overrides: Partial<GroovyProcessRequest> = {}): GroovyProcessRequest {
	return {
		runtime: { javaExecutable: "java.exe", groovyHome: "C:\\tools\\my groovy" },
		constructClassPath: [],
		constructModulePath: [],
		runnerPath: "C:\\work\\runner.groovy",
		configurationPath: "C:\\work\\run-1\\config.json",
		scriptPath: "C:\\work\\run-1\\script.groovy",
		configuration: {
			port: 1,
			token: "token",
			workspaceRoot: "C:\\work",
			eventLogPath: "C:\\work\\run-1\\events.jsonl",
			resultPath: "C:\\work\\run-1\\result.json",
			tools: [],
		},
		cwd: "C:\\work",
		...overrides,
	};
}

test("a short command line stays inline", { skip: process.platform !== "win32" }, () => {
	const launch = planJavaLaunch(launchRequest(), "C:\\work\\run-1");
	assert.equal(launch.argumentFile, undefined);
	assert.ok(launch.args.includes("-cp"));
});

test("a long command line moves into a JDK argument file", { skip: process.platform !== "win32" }, () => {
	const jars = Array.from({ length: 200 }, (_value, index) => `C:\\work\\constructs\\c${index}\\libs\\dependency-${index}.jar`);
	const launch = planJavaLaunch(launchRequest({ constructClassPath: jars }), "C:\\work\\run-1");
	assert.ok(launch.argumentFile);
	assert.equal(launch.args.length, 1);
	assert.equal(launch.args[0], `@${launch.argumentFile.path}`);
	assert.equal(launch.argumentFile.path, join("C:\\work\\run-1", "java-arguments.txt"));
	const inline = buildJavaArguments(launchRequest({ constructClassPath: jars }));
	assert.ok(inline.reduce((total, arg) => total + arg.length + 1, 0) > MAX_INLINE_ARGUMENTS_CHARS);
	assert.equal(launch.argumentFile.content, renderArgumentFile(inline));
	assert.match(launch.argumentFile.content, /dependency-0\.jar/);
	assert.match(launch.argumentFile.content, /dependency-199\.jar/);
	assert.doesNotMatch(launch.argumentFile.content, /\\/);
});

test("argument-file tokens quote spaces, quotes, and hashes and use forward slashes", { skip: process.platform !== "win32" }, () => {
	const content = renderArgumentFile([
		"-cp",
		"C:\\a dir\\one.jar;D:\\O'Brien\\two.jar",
		"-Xmx256m",
		"#literal",
		'a"b',
		"",
	]);
	const tokens = content.trimEnd().split("\n");
	assert.deepEqual(tokens, [
		"-cp",
		'"C:/a dir/one.jar;D:/O\'Brien/two.jar"',
		"-Xmx256m",
		'"#literal"',
		'"a\\"b"',
		'""',
	]);
});

test("an argument file preserves apostrophes in classpath entries when launching a JVM", { skip: REAL_JAVA_SKIP }, async () => {
	const java = REAL_JAVA;
	assert.ok(java);
	const directory = await temporaryDirectory();
	try {
		const classPath = `${directory}\\O'Brien\\one.jar;${directory}\\O'Brien\\two.jar`;
		const content = renderArgumentFile(["-cp", classPath, "-XshowSettings:properties", "-version"]);
		const argumentFile = join(directory, "java-arguments-apostrophe.txt");
		await writeFile(argumentFile, content, { encoding: "utf8", mode: 0o600 });
		const { execFile } = await import("node:child_process");
		const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
			execFile(java, [`@${argumentFile}`],
				{ windowsHide: true },
				(error, stdout, stderr) => resolve({
					code: typeof error?.code === "number" ? error.code : error ? 1 : 0,
					stdout,
					stderr,
				}));
		});
		const output = `${result.stdout}\n${result.stderr}`;
		assert.equal(result.code, 0, output);
		assert.match(output, /java\.class\.path = /);
		assert.match(output, /O'Brien\/one\.jar/);
		assert.match(output, /O'Brien\/two\.jar/);
	} finally {
		await cleanup(directory);
	}
});

test("an argument file really launches a JVM", { skip: REAL_JAVA_SKIP }, async () => {
	const java = REAL_JAVA;
	assert.ok(java);
	const directory = await temporaryDirectory();
	try {
		const classPath = Array.from({ length: 200 }, (_value, index) => `${directory}\\constructs\\c${index}\\libs\\dependency-${index}.jar`).join(";");
		const content = renderArgumentFile(["-cp", classPath, "-XshowSettings:properties", "-version"]);
		assert.ok(content.length > MAX_INLINE_ARGUMENTS_CHARS);
		const argumentFile = join(directory, "java-arguments.txt");
		await writeFile(argumentFile, content, { encoding: "utf8", mode: 0o600 });
		const { execFile } = await import("node:child_process");
		const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
			execFile(java, [`@${argumentFile}`],
				{ windowsHide: true },
				(error, stdout, stderr) => resolve({
					code: typeof error?.code === "number" ? error.code : error ? 1 : 0,
					stdout,
					stderr,
				}));
		});
		const output = `${result.stdout}\n${result.stderr}`;
		assert.equal(result.code, 0, output);
		assert.match(output, /java\.class\.path = /);
		assert.match(output, /dependency-0\.jar/);
		assert.match(output, /dependency-199\.jar/);
	} finally {
		await cleanup(directory);
	}
});
