import { realpath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { file } from "bun";
import Elysia, { t } from "elysia";
import { authMiddleware, isUnlockedAdminProfile } from "@/api/middleware/auth/auth.middleware";
import { BinaryResponseSchema } from "@/api/schemas/common/common.schema";
import { binaryFileResponse } from "@/api/utils/binary-response.utils";
import { headersFromRecord } from "@/api/utils/http-response.utils";
import { serverConfig } from "@/config/server/server.config";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { pluginUiSettingsService } from "@/plugins/lifecycle/plugin-ui-settings.service";
import { isValidPluginRouteId } from "@/plugins/runtime/plugin.routes";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError } from "@/utils/errors/domain.errors";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { getExtension, isSubpath, resolveConfinedRealPath } from "@/utils/filesystem/path.utils";
import { contentTypeForPath, MIME_TYPES } from "@/utils/http/mime.utils";

/**
 * UI assets are an allowlist — plugin sources and `config.json` (may hold
 * secrets) never leave the plugin dir. The shared MIME table also lists data
 * types (JSON, source maps, plain text) and formats the UI bundle contract does
 * not ship; everything else in that table is a servable static asset.
 */
const NON_SERVABLE_EXTENSIONS = new Set([".avif", ".htm", ".json", ".map", ".txt", ".webmanifest"]);
const SERVABLE_EXTENSIONS = new Set(Object.keys(MIME_TYPES).filter((ext) => !NON_SERVABLE_EXTENSIONS.has(ext)));

/** Bound the upward search for a plugin SPA entry so a bad request cannot walk the filesystem. */
const MAX_SPA_FALLBACK_DEPTH = 8;

/**
 * Plugin bundles are public and exempt from the global rate limit, so a
 * repeated miss would otherwise stat the disk on every request. A missing path
 * is remembered briefly and the cache is bounded; a rebuilt plugin heals after
 * one TTL window.
 */
const MISSING_ASSET_CACHE_MAX_ENTRIES = 512;
const MISSING_ASSET_TTL_MS = 30_000;
const missingAssetCache = new MemoryCache<true>({
	ttlMs: MISSING_ASSET_TTL_MS,
	maxSize: MISSING_ASSET_CACHE_MAX_ENTRIES,
	name: "plugin-ui.missing-asset",
});

const NODE_MODULES_SEGMENT = "node_modules";

/**
 * `resolve(pluginDir)` and the resolved server entry are pure functions of the
 * (directory, entry) pair, fixed for a plugin's lifetime in this process. The
 * pair is the cache key, so a reload that moves the directory or renames the
 * entry derives a fresh value instead of serving a stale one. Bounded FIFO;
 * evicting an entry only costs a re-derivation.
 */
const RESOLVED_PLUGIN_DIR_CACHE_MAX_ENTRIES = 128;

interface ResolvedPluginDir {
	/** `resolve(pluginDir)` — the canonical root every asset path is checked against. */
	root: string;
	/** `resolve(root, entry)` — the plugin's server entry, never servable. */
	entryPath: string;
}

const resolvedPluginDirCache = new Map<string, ResolvedPluginDir>();

function resolvePluginDir(pluginDir: string, entry: string): ResolvedPluginDir {
	const key = `${pluginDir}\0${entry}`;
	const cached = resolvedPluginDirCache.get(key);
	if (cached) return cached;

	const root = resolve(pluginDir);
	const derived: ResolvedPluginDir = { root, entryPath: resolve(root, entry) };
	resolvedPluginDirCache.set(key, derived);
	if (resolvedPluginDirCache.size > RESOLVED_PLUGIN_DIR_CACHE_MAX_ENTRIES) {
		const oldest = resolvedPluginDirCache.keys().next().value;
		if (oldest !== undefined) resolvedPluginDirCache.delete(oldest);
	}

	return derived;
}

/**
 * Whether any path segment below `root` is `node_modules`. `resolved` is a
 * `safePath` result, so it is `root` itself or sits under `root + sep`:
 * scanning the suffix after the root matches the old
 * `relative(root, resolved).split(sep)` segments without building either.
 */
function hasNodeModulesSegment(root: string, resolved: string): boolean {
	const separator = sep.charCodeAt(0);
	let segmentStart = root.endsWith(sep) ? root.length : root.length + 1;

	for (let index = segmentStart; index <= resolved.length; index++) {
		if (index < resolved.length && resolved.charCodeAt(index) !== separator) continue;
		if (index - segmentStart === NODE_MODULES_SEGMENT.length && resolved.startsWith(NODE_MODULES_SEGMENT, segmentStart)) return true;

		segmentStart = index + 1;
	}

	return false;
}

type PluginFileStats = NonNullable<Awaited<ReturnType<typeof getFileStats>>>;

/** A servable asset and the stat that proved it, so serving reuses the one stat for its ETag. */
interface ServablePluginAsset {
	path: string;
	stats: PluginFileStats;
}

/**
 * The stat proving the path is a regular file on disk, or null; directories
 * and misses are remembered for one TTL window. The stat is handed on to the
 * response instead of being taken again there.
 */
async function statServablePluginFile(path: string): Promise<PluginFileStats | null> {
	if (missingAssetCache.has(path)) return null;

	const stats = await getFileStats(path);
	if (stats?.isFile()) return stats;

	missingAssetCache.set(path, true);

	return null;
}

/** Whether a path inside a plugin directory is the plugin's own server entry or sits in `node_modules`. */
function isServerSideAsset(dir: ResolvedPluginDir, resolvedPath: string): boolean {
	if (hasNodeModulesSegment(dir.root, resolvedPath)) return true;

	return resolvedPath === dir.entryPath;
}

/**
 * Whether any segment below `root` starts with `.` — a dotfile (`.env`,
 * `.hidden.js`, `..hidden.js`) or a hidden directory (`.hidden/app.js`).
 * `resolved` is a `safePath` result or a realpath, so exact `.`/`..`
 * traversal segments have already been collapsed or refused; a segment
 * merely starting with a dot is a hidden name. One spelling stays exempt:
 * `..%2f`/`..%5c` — an encoded traversal segment the router leaves literal,
 * which stays confined inside the root and misses as `asset_not_found`,
 * as it did before hidden segments were refused. `..hidden.js` has no
 * encoded separator after the dots, so it is a hidden name, not traversal.
 * Mirrors the allocation-free segment scan of `hasNodeModulesSegment`.
 */
function hasHiddenSegment(root: string, resolved: string): boolean {
	const separator = sep.charCodeAt(0);
	let segmentStart = root.endsWith(sep) ? root.length : root.length + 1;

	for (let index = segmentStart; index < resolved.length; index++) {
		const code = resolved.charCodeAt(index);
		if (code === separator) {
			segmentStart = index + 1;
			continue;
		}
		if (index !== segmentStart || code !== 46 /* . */) continue;

		// `%2f` / `%5c` after `..`: char codes of %, 2/5 and f/c in either case.
		const third = resolved.charCodeAt(index + 3);
		const fourth = resolved.charCodeAt(index + 4);
		const encodedSeparator =
			resolved.charCodeAt(index + 1) === 46 &&
			resolved.charCodeAt(index + 2) === 37 &&
			((third === 50 && (fourth === 102 || fourth === 70)) || (third === 53 && (fourth === 99 || fourth === 67)));
		if (!encodedSeparator) return true;
	}

	return false;
}

function forbiddenUiAsset(pluginId: string): DomainError {
	return new DomainError("forbidden", "Plugin UI asset type is not servable", { code: "plugin_ui.forbidden", params: { pluginId } });
}

/**
 * The real path of a servable asset, or a refusal. Lexical checks cannot see
 * through a symlink planted in the bundle (`link.js` → `../config.json`, the
 * server entry, or a file outside the plugin directory), so the target itself
 * must stay confined to the plugin directory and pass the same hidden-segment,
 * extension, entry and `node_modules` rules as the requested path.
 */
async function confinedServablePath(dir: ResolvedPluginDir, assetPath: string, pluginId: string, filePath: string): Promise<string> {
	const confined = await resolveConfinedRealPath(assetPath, [dir.root]);

	if (confined.status === "missing") {
		throw new DomainError("not_found", `Plugin UI asset not found: ${filePath}`, {
			code: "plugin_ui.asset_not_found",
			params: { pluginId },
		});
	}

	if (confined.status === "escaped") throw forbiddenUiAsset(pluginId);

	const [realRoot, realEntry] = await Promise.all([
		realpath(dir.root).catch(() => dir.root),
		realpath(dir.entryPath).catch(() => dir.entryPath),
	]);

	if (hasHiddenSegment(realRoot, confined.path) || !SERVABLE_EXTENSIONS.has(getExtension(confined.path))) {
		throw forbiddenUiAsset(pluginId);
	}

	if (confined.path === realEntry || hasNodeModulesSegment(realRoot, confined.path)) throw forbiddenUiAsset(pluginId);

	return confined.path;
}

function safePath(base: string, relative: string): string | null {
	const resolved = resolve(base, relative);
	if (!isSubpath(resolved, base)) return null;

	return resolved;
}

/**
 * Resolves an extension-less SPA route to the nearest `index.html` inside the
 * plugin directory (e.g. `dist/ui/report/42` → `dist/ui/report/index.html`),
 * so history-routed bundles work regardless of their entry depth. `resolved`
 * came from `safePath`, so every ancestor down to `root` is inside it and the
 * walk needs no per-depth subpath re-check.
 */
async function resolveSpaFallback(root: string, resolved: string): Promise<ServablePluginAsset | null> {
	let current = resolved;

	for (let depth = 0; depth <= MAX_SPA_FALLBACK_DEPTH; depth++) {
		const candidate = join(current, "index.html");
		const stats = await statServablePluginFile(candidate);
		if (stats) return { path: candidate, stats };

		if (current === root) return null;

		const parent = dirname(current);
		if (parent === current) return null;

		current = parent;
	}

	return null;
}

export const pluginsUiRoutes = new Elysia({ prefix: "/plugins/ui", tags: ["Plugin UI"] })
	.use(authMiddleware)
	.get(
		"/manifest",
		async ({ user, profile, profileLocked }) => {
			// Admin-only surfaces are removed for regular users and locked profiles
			// before the manifest ever reaches the browser — the host never has to gate visibility.
			const isAdmin = user?.role === "admin" && (await isUnlockedAdminProfile(profile ?? null, profileLocked));
			const manifests = pluginRegistry.getUiManifestsForRole(isAdmin, await pluginUiSettingsService.getHiddenByPlugin());

			return { plugins: manifests };
		},
		{
			// The manifest is role-filtered, so it requires a session. Asset routes
			// below are public: they are secret-free static bundles imported
			// cross-origin as ESM modules (browsers omit credentials there).
			auth: true,
			response: {
				// Manifest bodies are plugin-defined and validated at load time
				// (validatePluginUiManifest), so the envelope only pins the record shape.
				200: t.Object({ plugins: t.Record(t.String(), t.Unknown()) }),
			},
			detail: {
				operationId: "getPluginsUiManifest",
				summary: "Returns aggregated UI manifests from all enabled plugins, filtered by caller role",
				description: "Returns aggregated UI manifests from all enabled plugins, filtered by caller role.",
			},
		},
	)
	.get(
		"/:pluginId/*",
		async ({ params, set, request }) => {
			const pluginId = params.pluginId;
			const filePath = params["*"];

			// The wildcard route cannot declare a params schema, so the id rule is applied here.
			if (!isValidPluginRouteId(pluginId)) {
				throw new DomainError("not_found", `Plugin not found: ${pluginId}`, { code: "plugin.not_found", params: { pluginId } });
			}

			// Resolve the directory via the loader's id→directory index — the manifest
			// id is NOT the directory name ("org.reelvault.x" lives in "x/"). A missing
			// directory or a disabled/failed plugin serves no UI bundle.
			const directoryName = await pluginManager.getPluginDirectoryName(pluginId);
			const runtime = pluginRegistry.get(pluginId);
			if (!directoryName || runtime?.state !== "enabled") {
				throw new DomainError("not_found", `Plugin not found: ${pluginId}`, { code: "plugin.not_found", params: { pluginId } });
			}

			const pluginDir = join(serverConfig.paths.plugins, directoryName);
			const resolvedDir = resolvePluginDir(pluginDir, runtime.manifest.entry);

			const resolved = safePath(resolvedDir.root, filePath);
			if (!resolved) {
				throw new DomainError("forbidden", "Plugin UI asset path is not allowed", { code: "plugin_ui.forbidden", params: { pluginId } });
			}

			// The route is public and the UI bundle is a browser module, so the plugin's server-side code
			// (its entry module and installed dependencies) must never be served from the same directory.
			if (isServerSideAsset(resolvedDir, resolved)) {
				throw new DomainError("forbidden", "Plugin UI asset is server-side code", { code: "plugin_ui.forbidden", params: { pluginId } });
			}

			const extension = getExtension(resolved);
			// Hidden segments (.env, .npmrc, `.hidden/app.js`, `..hidden.js`) are
			// never UI assets. Node's extname gives dotfiles (and extension-less
			// names like `config`/`id_rsa`) an empty extension, so the allowlist
			// check alone cannot vet them; a dotted name inside a segment
			// (`app.min.js`) is not hidden and stays servable.
			if (hasHiddenSegment(resolvedDir.root, resolved)) throw forbiddenUiAsset(pluginId);

			// config.json lives in the same directory and may hold provider secrets.
			if (extension && !SERVABLE_EXTENSIONS.has(extension)) throw forbiddenUiAsset(pluginId);

			// A directory is not a file: Bun.file(dir) would answer 200 and abort
			// the body, so only a regular file counts as a direct hit. An
			// extension-less direct hit is a file the allowlist cannot vet, never
			// an SPA route — only a miss falls back to the nearest index.html.
			let asset: ServablePluginAsset | null = null;
			const directStats = await statServablePluginFile(resolved);
			if (directStats) {
				if (!extension) throw forbiddenUiAsset(pluginId);

				asset = { path: resolved, stats: directStats };
			}
			// Extension-less request → SPA deep link, serve the nearest index.html.
			else if (!extension) asset = await resolveSpaFallback(resolvedDir.root, resolved);

			if (!asset) {
				throw new DomainError("not_found", `Plugin UI asset not found: ${filePath}`, {
					code: "plugin_ui.asset_not_found",
					params: { pluginId },
				});
			}

			const servablePath = await confinedServablePath(resolvedDir, asset.path, pluginId, filePath);

			// Serve the BunFile directly (Bun streams it from disk). Headers are set
			// on the Response so they survive even though the handler returns its own
			// Response: plugin elements are imported cross-origin by the website, so
			// CORS headers from the global cors middleware must be carried over exactly
			// once (duplicate `Access-Control-Allow-Origin` is a CORS failure).
			const pluginFile = file(servablePath);
			const extraHeaders = headersFromRecord(set.headers);

			if (!extraHeaders.has("access-control-allow-origin")) extraHeaders.set("access-control-allow-origin", "*");

			// Plugins are replaced in place (same URL). `no-cache` + the cheap
			// size/mtime ETag from binaryFileResponse makes the browser revalidate
			// every import, so a rebuilt bundle is picked up immediately instead of
			// after a 1 h max-age. The ETag comes from the stat above, so the
			// asset is statted once per request.
			return binaryFileResponse(pluginFile, contentTypeForPath(servablePath), "no-cache", request.headers.get("if-none-match"), {
				headers: extraHeaders,
				fileStats: asset.stats,
			});
		},
		{
			// No explicit params schema: TypeBox/Elysia cannot mirror a wildcard
			// (`*`) key, which produced "Failed to create exactMirror" and a 404.
			response: BinaryResponseSchema,
			detail: {
				operationId: "getPluginsUi",
				summary: "Serves static UI files (with SPA fallback) from a plugin's directory",
				description: "Serves static UI files (with SPA fallback) from a plugin's directory.",
			},
		},
	);
