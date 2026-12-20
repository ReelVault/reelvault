// blocks: ok-file — reads package.json manifests while plugins load
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { errorMessage } from "@/utils/errors/domain.errors";
import { writeFileIfChanged } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isRecord } from "@/utils/types/type.utils";

/**
 * Makes the host's own SDK importable from plugin code. Plugins import
 * `@reelvault/sdk/plugin` (and the other package subpaths) — those specifiers
 * must resolve to THIS server, not to whatever `node_modules` happens to sit
 * next to a plugin directory (catalog-installed plugins ship without one). The
 * shim is materialised inside the plugins directory before any entry is
 * imported; all other specifiers fall through to ordinary resolution.
 */

interface SdkShimEntry {
	specifier: string;
	dist: string;
}

/** The ESM target of one `exports` entry: a string, or the `import.default` condition. */
function importTarget(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (!isRecord(value)) return undefined;

	const importCondition = value.import;
	if (typeof importCondition === "string") return importCondition;
	if (!isRecord(importCondition) || typeof importCondition.default !== "string") return undefined;

	return importCondition.default;
}

/**
 * Every subpath the installed SDK exports, read from its own manifest. A new
 * SDK subpath therefore becomes importable to plugins without a server change;
 * the shim cannot drift behind the package it mirrors.
 */
function sdkShimEntries(sdkRoot: string): { entries: SdkShimEntry[]; version: string } | null {
	const manifest: unknown = safeParseJson(readFileSync(join(sdkRoot, "package.json"), "utf8"));
	if (!(isRecord(manifest) && isRecord(manifest.exports))) return null;

	const entries: SdkShimEntry[] = [];
	for (const [specifier, target] of Object.entries(manifest.exports)) {
		const dist = importTarget(target);
		if (specifier !== "./package.json" && dist) entries.push({ specifier, dist });
	}

	return { entries, version: typeof manifest.version === "string" ? manifest.version : "0.0.0" };
}

/**
 * Successful materialisations per plugins directory, memoised for the process:
 * every plugin load/enable/reload calls the ensurer, but the shim only changes
 * with the server install (restart) or external deletion (recreated on boot).
 * Failed attempts are dropped so the next load retries.
 */
const shimAttempts = new Map<string, Promise<boolean>>();

/**
 * Materialises a `node_modules/@reelvault/sdk` shim inside the plugins
 * directory so installed plugins resolve the host SDK through ordinary module
 * resolution.
 *
 * Why this exists: `Bun.plugin` `onResolve` hooks only apply to the bundler, not
 * to the runtime ESM loader, so catalog-installed `.js` plugins (which ship
 * without node_modules) could never resolve `@reelvault/sdk/*`. The shim
 * re-exports the server's own installed SDK files, so every plugin shares one
 * SDK identity (important for `instanceof PluginHookRejection`).
 */
export async function ensurePluginSdkShim(pluginsDirectory: string): Promise<void> {
	const attempt = shimAttempts.get(pluginsDirectory);
	if (attempt) {
		await attempt;

		return;
	}

	const pending = materializePluginSdkShim(pluginsDirectory);
	shimAttempts.set(pluginsDirectory, pending);
	if (!(await pending)) shimAttempts.delete(pluginsDirectory);
}

async function materializePluginSdkShim(pluginsDirectory: string): Promise<boolean> {
	const logger = createLogger("PluginSdkAlias");
	const serverRoot = findServerRoot();
	if (!serverRoot) {
		logger.warn("Could not locate the server package root — plugins importing the SDK by name may fail to load");

		return false;
	}

	const sdkRoot = join(serverRoot, "node_modules", "@reelvault", "sdk");
	const shimDir = join(pluginsDirectory, "node_modules", "@reelvault", "sdk");
	const sdk = sdkShimEntries(sdkRoot);
	if (!sdk) {
		logger.warn("Could not read the SDK exports map — plugins importing the SDK by name may fail to load", { sdkRoot });

		return false;
	}

	const exportsMap: Record<string, string> = { "./package.json": "./package.json" };
	const files: Array<{ path: string; contents: string }> = [];

	for (const entry of sdk.entries) {
		const target = join(sdkRoot, entry.dist);
		if (!existsSync(target)) continue;

		const fileName = entry.specifier === "." ? "index.mjs" : `${entry.specifier.slice(2).replaceAll("/", "-")}.mjs`;
		exportsMap[entry.specifier] = `./${fileName}`;
		files.push({ path: join(shimDir, fileName), contents: `export * from ${JSON.stringify(target)};\n` });
	}

	if (files.length === 0) {
		logger.warn("No SDK build found — plugins importing the SDK by name may fail to load", { sdkRoot });

		return false;
	}

	const manifest = { name: "@reelvault/sdk", version: sdk.version, type: "module", exports: exportsMap };
	try {
		// awaits: sequential — the shim directory exists before its package.json is written
		await mkdir(join(pluginsDirectory, "node_modules", "@reelvault"), { recursive: true });

		// Only rewrite changed files so the shim does not churn the SD card / NAS.
		await writeFileIfChanged(join(shimDir, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
		for (const file of files) await writeFileIfChanged(file.path, file.contents);

		logger.info("Plugin SDK runtime shim ready", { shimDir });

		return true;
	} catch (error) {
		logger.warn("Could not create the plugin SDK shim — plugins importing the SDK by name may fail to load", {
			shimDir,
			error: errorMessage(error),
		});

		return false;
	}
}

function findServerRoot(): string | undefined {
	let directory = import.meta.dir;
	for (;;) {
		const manifestPath = join(directory, "package.json");
		if (existsSync(manifestPath)) {
			try {
				const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
				if (isRecord(parsed) && parsed.name === "reelvault-server") return directory;
			} catch {
				// A malformed package.json this deep in the walk-up is not ours — keep going.
			}
		}

		// `join("C:\\", "..")` stays `C:\` on Windows; comparing against the
		// filesystem root stops the walk instead of spinning forever.
		const parent = dirname(directory);
		if (parent === directory) return undefined;

		directory = parent;
	}
}
