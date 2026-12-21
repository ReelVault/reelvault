// blocks: ok-file — reads the web build's version.json (a few hundred bytes)
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { env } from "@/config/env.config";
import { contractVersionOf } from "@/config/version.constants";
import { fileCacheKey } from "@/utils/filesystem/file.utils";
import { logger } from "@/utils/logging/logger.utils";
import { isValidSemver } from "@/utils/release/semver.utils";
import { isRecord } from "@/utils/types/type.utils";

const DEFAULT_WEB_DIST_DIR_NAME = "web";
const VERSION_FILE = "version.json";

/** The fields of `version.json` this server reads. Either may be null. */
interface WebVersionFile {
	/** Release version of the build. */
	version: string | null;
	/** API contract the build speaks, when the build declares one (builds from 1.5.0 on). */
	apiContractVersion: string | null;
}

let webVersionCache: { key: string; file: WebVersionFile | null } | undefined;
let webDistRootCache: { key: string; root: string | null } | undefined;
/** The resolved candidate for one APP_WEB_DIST value, so the per-request root check skips join/resolve until the value swaps. */
let webDistCandidateCache: { configured: string | undefined; candidate: string } | undefined;

/**
 * Version of the served web UI — written by the website build as
 * `version.json` next to `index.html`. Null when the build predates the file
 * or the web dist is not being served. Re-evaluated on mtime/size change so a
 * swapped-in `web/` directory reports the new version after a restart.
 */
export function resolveWebVersion(): string | null {
	return readWebVersionFile()?.version ?? null;
}

/**
 * API contract the served web UI speaks: the `apiContractVersion` its build declares, or for builds that predate
 * the field the contract of its release line (the same rule the server applies to its own release). Null when
 * neither is known, including a release version that is not a plain semantic version.
 */
export function resolveWebApiContractVersion(): string | null {
	const file = readWebVersionFile();
	if (!file) return null;
	if (file.apiContractVersion) return file.apiContractVersion;

	return file.version && isValidSemver(file.version) ? contractVersionOf(file.version) : null;
}

function readWebVersionFile(): WebVersionFile | null {
	const root = resolveWebDistRoot();
	if (!root) return null;

	const filePath = join(root, VERSION_FILE);
	try {
		const fileStat = statSync(filePath);
		if (!fileStat.isFile()) return null;

		const key = fileCacheKey(filePath, fileStat);
		if (webVersionCache?.key === key) return webVersionCache.file;

		const file = parseVersionFile(JSON.parse(readFileSync(filePath, "utf8")));
		webVersionCache = { key, file };

		return file;
	} catch (error) {
		logger.debug("Web UI version file is unreadable", { error });
		webVersionCache = undefined;

		return null;
	}
}

function parseVersionFile(payload: unknown): WebVersionFile {
	if (!isRecord(payload)) return { version: null, apiContractVersion: null };

	const { version, apiContractVersion } = payload;

	return {
		version: typeof version === "string" && version.length > 0 ? version : null,
		// A declared contract that is not a plain semantic version is ignored, as if the build did not declare one.
		apiContractVersion: typeof apiContractVersion === "string" && isValidSemver(apiContractVersion) ? apiContractVersion : null,
	};
}

/**
 * Directory serving the bundled web UI, or null when the API-only mode stays.
 * Resolution order: APP_WEB_DIST (empty = unset), then `./web` next to the
 * working directory — the layout native release archives ship. The candidate
 * string is cached per APP_WEB_DIST value (join/resolve run once per distinct
 * value) and the stat result per candidate path: tests swap APP_WEB_DIST
 * freely (each value resolves on its own), and a dist replaced in place keeps
 * its path. An empty to non-empty switch to the default `./web` needs a restart.
 */
export function resolveWebDistRoot(): string | null {
	const configuredRaw = env.APP_WEB_DIST;
	let candidate: string;
	const cachedCandidate = webDistCandidateCache;
	if (cachedCandidate && cachedCandidate.configured === configuredRaw) {
		candidate = cachedCandidate.candidate;
	} else {
		const configured = configuredRaw?.trim();
		// Only a non-empty value counts — APP_WEB_DIST="" must not resolve to cwd.
		const hasConfigured = configured !== undefined && configured.length > 0;
		candidate = resolve(hasConfigured ? configured : join(process.cwd(), DEFAULT_WEB_DIST_DIR_NAME));
		webDistCandidateCache = { configured: configuredRaw, candidate };
	}
	if (webDistRootCache?.key === candidate) return webDistRootCache.root;

	try {
		const root = statSync(candidate).isDirectory() ? candidate : null;
		webDistRootCache = { key: candidate, root };

		return root;
	} catch {
		webDistRootCache = { key: candidate, root: null };

		return null;
	}
}
