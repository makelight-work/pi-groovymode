import { readdir, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { GroovyToolDeclaration } from "./types.js";

export interface GroovyRuntime {
	javaExecutable: string;
	groovyHome: string;
}

export interface GroovyRunnerConfiguration {
	port: number;
	token: string;
	workspaceRoot: string;
	eventLogPath: string;
	resultPath: string;
	tools: GroovyToolDeclaration[];
}

export interface GroovyProcessRequest {
	runtime: GroovyRuntime;
	constructClassPath: string[];
	constructModulePath: string[];
	runnerPath: string;
	configurationPath: string;
	scriptPath: string;
	configuration: GroovyRunnerConfiguration;
	cwd: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface GroovyProcessResult {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
	truncated: boolean;
}

export type GroovyProcessRunner = (request: GroovyProcessRequest) => Promise<GroovyProcessResult>;

/** Convert a Cygwin or MSYS path to the native form a Windows JVM can read. */
export function nativePath(path: string): string {
	if (process.platform !== "win32") return path;
	const cygwin = path.match(/^\/cygdrive\/([a-zA-Z])(?:\/(.*))?$/);
	if (cygwin) return `${cygwin[1]?.toUpperCase()}:\\${(cygwin[2] ?? "").replace(/\//g, "\\")}`;
	const unixDrive = path.match(/^\/([a-zA-Z])(?:\/(.*))?$/);
	if (unixDrive) return `${unixDrive[1]?.toUpperCase()}:\\${(unixDrive[2] ?? "").replace(/\//g, "\\")}`;
	return path;
}

/** Read one environment variable, treating empty and whitespace-only values as unset. */
function environmentValue(name: string): string | undefined {
	const value = process.env[name];
	return value === undefined || value.trim() === "" ? undefined : value;
}

async function hasGroovyJar(lib: string): Promise<boolean> {
	try {
		const entries = await readdir(lib);
		return entries.some((entry) => /^groovy-.*\.jar$/i.test(entry));
	} catch {
		return false;
	}
}

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

/** Resolve Java and Groovy from the two variables that name their installations. */
export async function resolveGroovyRuntime(): Promise<GroovyRuntime> {
	const javaHome = environmentValue("JAVA_HOME");
	if (javaHome === undefined) {
		throw new Error("JAVA_HOME is not set. Set it to a JDK directory that contains bin/java.");
	}
	const groovyHome = environmentValue("GROOVY_HOME");
	if (groovyHome === undefined) {
		throw new Error("GROOVY_HOME is not set. Set it to a Groovy directory that contains lib/groovy-*.jar.");
	}
	const javaBinary = process.platform === "win32" ? "java.exe" : "java";
	const javaExecutable = join(nativePath(javaHome), "bin", javaBinary);
	if (!(await isFile(javaExecutable))) {
		throw new Error(`JAVA_HOME contains no bin/${javaBinary}: ${javaHome}`);
	}
	const nativeGroovyHome = nativePath(groovyHome);
	if (!(await hasGroovyJar(join(nativeGroovyHome, "lib")))) {
		throw new Error(`GROOVY_HOME contains no lib/groovy-*.jar: ${groovyHome}`);
	}
	return { javaExecutable, groovyHome: nativeGroovyHome };
}

/** Build a JVM command with Groovy, Construct libraries, and resolved Construct modules. */
export function buildJavaArguments(request: Pick<GroovyProcessRequest, "runtime" | "constructClassPath" | "constructModulePath" | "runnerPath" | "configurationPath" | "scriptPath">): string[] {
	const classPath = [
		join(nativePath(request.runtime.groovyHome), "lib", "*"),
		...request.constructClassPath.map(nativePath),
	].join(delimiter);
	const modulePath = request.constructModulePath.map(nativePath).join(delimiter);
	return [
		"-Xmx256m",
		"-Dfile.encoding=UTF-8",
		"-Dstdout.encoding=UTF-8",
		"-Dstderr.encoding=UTF-8",
		...(modulePath ? ["--module-path", modulePath, "--add-modules", "ALL-MODULE-PATH"] : []),
		"-cp",
		classPath,
		"groovy.ui.GroovyMain",
		nativePath(request.runnerPath),
		nativePath(request.configurationPath),
		nativePath(request.scriptPath),
	];
}

/**
 * Longest inline command line this extension will build. Windows allows 32,767
 * characters for `CreateProcess`, but a shell in the path caps it at 8,191.
 */
export const MAX_INLINE_ARGUMENTS_CHARS = 8_000;

export interface JavaArgumentFile {
	path: string;
	content: string;
}

export interface JavaLaunch {
	args: string[];
	argumentFile?: JavaArgumentFile;
}

/**
 * Render one token for a JDK `@argfile`. Inside an argument file a backslash is
 * an escape character, `#` starts a comment, and single or double quotes group
 * characters, so Windows paths use forward slashes and any empty token or token
 * containing whitespace, `#`, `'`, or `"` is double-quoted with `\` and `"`
 * escaped. Probed against JDK 26 with spaced and apostrophe-bearing paths.
 */
export function renderArgumentFile(args: readonly string[]): string {
	const tokens = args.map((arg) => {
		const value = process.platform === "win32" ? arg.replace(/\\/g, "/") : arg;
		if (value.length === 0 || /[\s#"']/.test(value)) {
			return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
		}
		return value;
	});
	return `${tokens.join("\n")}\n`;
}

/**
 * Choose an inline command line or a JDK argument file. Construct classpaths grow
 * with every installed Construct, and Windows rejects an over-long command line
 * outright, so a long classpath moves into a file next to the invocation config.
 */
export function planJavaLaunch(request: GroovyProcessRequest, argumentDirectory: string): JavaLaunch {
	const args = buildJavaArguments(request);
	const inline = args.reduce((total, arg) => total + arg.length + 1, 0);
	if (process.platform !== "win32" || inline <= MAX_INLINE_ARGUMENTS_CHARS) return { args };
	const path = join(argumentDirectory, "java-arguments.txt");
	return { args: [`@${path}`], argumentFile: { path, content: renderArgumentFile(args) } };
}

/** Convert the runtime's paths for native Windows Java. */
export function normalizeProcessRequest(request: GroovyProcessRequest): GroovyProcessRequest {
	return {
		...request,
		runtime: {
			javaExecutable: nativePath(request.runtime.javaExecutable),
			groovyHome: nativePath(request.runtime.groovyHome),
		},
		constructClassPath: request.constructClassPath.map(nativePath),
		constructModulePath: request.constructModulePath.map(nativePath),
		runnerPath: nativePath(request.runnerPath),
		configurationPath: nativePath(request.configurationPath),
		scriptPath: nativePath(request.scriptPath),
		cwd: nativePath(request.cwd),
		configuration: {
			...request.configuration,
			workspaceRoot: nativePath(request.configuration.workspaceRoot),
			eventLogPath: nativePath(request.configuration.eventLogPath),
			resultPath: nativePath(request.configuration.resultPath),
		},
	};
}

