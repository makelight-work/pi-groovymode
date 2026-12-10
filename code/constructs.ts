import { readdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { nativePath } from "./runtime.js";

export interface ConstructLoadPaths {
	classPath: string[];
	modulePath: string[];
}

/** A Construct directory must look like an installed Construct payload. */
const CONSTRUCT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function byName(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/** A path that cannot survive one command-line or environment entry. */
function unsafePath(path: string): string | undefined {
	if (path.includes(delimiter)) return "the classpath delimiter";
	if (/[\r\n]/.test(path)) return "a line break";
	if (path.endsWith("\u0000") || path.includes("\u0000")) return "a null byte";
	return undefined;
}

function discoverError(what: string, path: string, error: unknown): Error {
	return new Error(`Could not ${what} at ${path}: ${error instanceof Error ? error.message : String(error)}`);
}

function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

async function immediateDirectories(path: string): Promise<string[]> {
	try {
		const entries = await readdir(path, { withFileTypes: true });
		return entries
			.filter((entry) => entry.isDirectory() && CONSTRUCT_NAME.test(entry.name))
			.map((entry) => entry.name)
			.sort(byName);
	} catch (error) {
		if (isMissing(error)) return [];
		throw discoverError("discover Constructs", path, error);
	}
}

async function immediateJars(path: string): Promise<string[]> {
	let entries;
	try {
		entries = await readdir(path, { withFileTypes: true });
	} catch (error) {
		if (isMissing(error)) return [];
		throw discoverError("inspect Construct JARs", path, error);
	}
	const jars: string[] = [];
	for (const entry of entries) {
		// A symlinked JAR is ignored: the link target can live anywhere.
		if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jar")) continue;
		const jar = join(path, entry.name);
		const problem = unsafePath(jar);
		if (problem) {
			throw new Error(`Construct JAR path contains ${problem}: ${jar}`);
		}
		jars.push(jar);
	}
	return jars.sort(byName);
}

/** Discover trusted Construct JARs without loading or initializing their classes. */
export async function discoverConstructLoadPaths(cwd: string, projectTrusted: boolean): Promise<ConstructLoadPaths> {
	if (!projectTrusted) return { classPath: [], modulePath: [] };
	const root = join(nativePath(cwd), "constructs");
	const classPath: string[] = [];
	const modulePath: string[] = [];
	for (const name of await immediateDirectories(root)) {
		const construct = join(root, name);
		classPath.push(...await immediateJars(join(construct, "libs")));
		modulePath.push(...await immediateJars(join(construct, "mods")));
	}
	return { classPath, modulePath };
}
