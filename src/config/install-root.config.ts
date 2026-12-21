// blocks: ok-file — reads package.json manifests while resolving the install root
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { isRecord } from "@/utils/types/type.utils";

import { env } from "./env.config";

/**
 * Explicit installation root for layouts whose module directory says nothing
 * about the installation on disk. The release launcher exports it; a compiled
 * executable launched directly falls back to the working directory.
 */
export const INSTALL_ROOT_ENV_KEY = "REELVAULT_INSTALL_ROOT";

/** Name of the server's own package manifest, the marker a source layout is found by. */
const SERVER_PACKAGE_NAME = "reelvault-server";

/** Bun's virtual root on Windows is `B:\~BUN\root` (any drive letter). */
const WINDOWS_VIRTUAL_ROOT = /^[A-Za-z]:\\~BUN\\/i;

export interface InstallRootInputs {
	/** Directory of the module resolving the root; Bun's virtual root inside a compiled executable. */
	moduleDirectory?: string;
	/** Working directory used when no installation root can be derived otherwise. */
	cwd?: string;
	/** Environment holding the explicit override; the validated server environment by default. */
	env?: Record<string, string | undefined>;
}

/**
 * Whether `directory` is Bun's virtual filesystem root, which a `bun compile`
 * executable runs from instead of a real directory: `/$bunfs/root` on POSIX,
 * `B:\~BUN\root` on Windows.
 */
export function isCompiledExecutable(directory: string): boolean {
	return directory.startsWith("/$bunfs/") || WINDOWS_VIRTUAL_ROOT.test(directory);
}

function readPackageName(manifestPath: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));

		return isRecord(parsed) && typeof parsed.name === "string" ? parsed.name : undefined;
	} catch {
		return undefined;
	}
}

/** Nearest ancestor carrying the server's own manifest, walking up from `from`. */
function findServerPackageRoot(from: string): string | undefined {
	let directory = from;
	for (;;) {
		if (readPackageName(join(directory, "package.json")) === SERVER_PACKAGE_NAME) return directory;

		// `join("C:\\", "..")` stays `C:\` on Windows; comparing against the
		// filesystem root stops the walk instead of spinning forever.
		const parent = dirname(directory);
		if (parent === directory) return undefined;

		directory = parent;
	}
}

/** A release layout keeps the server tree one level below the install root, beside the bundled runtime. */
function isReleaseLayout(directory: string): boolean {
	return existsSync(join(directory, "bun")) && existsSync(join(directory, "server", "package.json"));
}

/**
 * Root of the installation: the release directory that holds `server/`,
 * `web/`, `bun/` and `start.sh`, or the repository root in a checkout.
 *
 * A compiled executable runs from Bun's virtual filesystem, so its module
 * directory cannot answer this: {@link INSTALL_ROOT_ENV_KEY} wins when set,
 * and a direct launch falls back to the working directory. Source runs keep
 * the walk up to the server's own manifest, and a checkout resolves to the
 * directory holding it while a release resolves to that directory's parent.
 */
export function resolveInstallRoot(inputs: InstallRootInputs = {}): string {
	const moduleDirectory = inputs.moduleDirectory ?? import.meta.dir;
	const cwd = inputs.cwd ?? process.cwd();
	const environment = inputs.env ?? { [INSTALL_ROOT_ENV_KEY]: env.REELVAULT_INSTALL_ROOT };
	const configured = environment[INSTALL_ROOT_ENV_KEY]?.trim();
	if (configured) return resolve(cwd, configured);
	if (isCompiledExecutable(moduleDirectory)) return resolve(cwd);

	const serverRoot = findServerPackageRoot(moduleDirectory) ?? cwd;
	const parent = dirname(serverRoot);

	return isReleaseLayout(parent) ? parent : serverRoot;
}
