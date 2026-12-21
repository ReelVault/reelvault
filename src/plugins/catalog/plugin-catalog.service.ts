import {
	type ErrorCode,
	type InstallCatalogPluginBody,
	type InstallCatalogPluginResponse,
	isErrorCode,
	type PluginCatalogEntry,
	type PluginCatalogInstallStatus,
	type PluginCatalogResult,
	type PluginCatalogVersion,
	type PluginRepository,
	type PluginValidationResult,
} from "@reelvault/sdk/common";

import { env } from "@/config/env.config";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { loadPluginManifest } from "@/plugins/lifecycle/plugin.manifest";
import { pluginCatalogRepositoryData } from "@/services/plugins/plugin-data.service";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { assertChecksumMatches } from "@/utils/crypto/crypto.utils";
import { decryptSecret, encryptSecret } from "@/utils/crypto/secret-crypto.utils";
import { DomainError, errorCodeOf, errorMessage, toErrorCode } from "@/utils/errors/domain.errors";
import { consumeStreamBounded } from "@/utils/filesystem/file.utils";
import { guardedFetch } from "@/utils/http/url-guard.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { minServerVersionError } from "@/utils/release/semver.utils";

import {
	isHttpsUrl,
	OFFICIAL_PLUGIN_REPOSITORY,
	parsePluginCatalogManifest,
	PLUGIN_CATALOG_MAX_MANIFEST_BYTES,
	type PluginCatalogManifest,
	type PluginCatalogVersionEntry,
	resolveCatalogCandidate,
} from "./catalog-manifest.utils";
import { archiveValidationFailure, validatePluginPackage } from "./plugin-package.validator";
import { downloadArchive } from "./plugin-package/download.fetcher";
import { withExtractedArchive, withExtractedPackageFile } from "./plugin-package/extract.extractor";
import { tokenMayAccompany } from "./repository-token.utils";

const CACHE_TTL_MS = 15 * 60_000;
const MANIFEST_TIMEOUT_MS = 20_000;
/** The lockfile provenance format for catalog installs (vs. absolute paths for manual installs). */
function catalogSource(repositoryId: string, pluginId: string, version: string): string {
	return `catalog:${repositoryId}:${pluginId}@${version}`;
}

function toVersionView(entry: PluginCatalogVersionEntry): PluginCatalogVersion {
	return {
		version: entry.version,
		...(entry.date ? { date: entry.date } : {}),
		...(entry.changelog ? { changelog: entry.changelog } : {}),
		...(entry.minServerVersion ? { minServerVersion: entry.minServerVersion } : {}),
	};
}

/** Code for a repository whose manifest could not be read; the message stays in the server log. */
const PLUGIN_REPOSITORY_UNAVAILABLE: ErrorCode = "plugin.repository_unavailable";

type RepositoryRow = Awaited<ReturnType<typeof pluginCatalogRepositoryData.list>>[number];

/** Associated data that ties a sealed repository token to its row. */
function repositoryTokenContext(id: string): string {
	return `plugin-repository:${id}`;
}

async function requireRepository(id: string): Promise<RepositoryRow> {
	const row = await pluginCatalogRepositoryData.findById(id);
	if (!row) throw new DomainError("not_found", `Plugin repository not found: ${id}`, { code: "plugin.repository_not_found" });

	return row;
}

interface CachedManifest {
	manifest: PluginCatalogManifest;
	fetchedAt: number;
}

class PluginCatalogService {
	readonly logger = createLogger("PluginCatalogService");
	// `fetchedAt` stays in the value: the stale-on-error fallback needs an entry
	// even after its freshness window has passed. MemoryCache supplies the cap.
	private readonly cache = new MemoryCache<CachedManifest>({
		ttlMs: -1,
		maxSize: 32,
		name: "plugin-catalog.manifests",
	});
	/** In-flight manifest loads per repository, so concurrent cold callers share one fetch. */
	private readonly inFlightManifests = new Map<string, Promise<CachedManifest>>();

	async listRepositories(): Promise<PluginRepository[]> {
		// awaits: sequential — the official repository is ensured before the list is read
		await this.ensureOfficialRepository();
		const rows = await pluginCatalogRepositoryData.list();

		return rows.map((row) => this.toView(row));
	}

	async createRepository(values: { name: string; url: string; token?: string | null }): Promise<PluginRepository> {
		if (!isHttpsUrl(values.url))
			throw new DomainError("validation", "Repository URL must be an https URL", { code: "plugin.repository_url_invalid" });

		// The row id is the sealing context, so it must exist before the token is sealed.
		const row = await pluginCatalogRepositoryData.create({ name: values.name, url: values.url, tokenEncrypted: null });
		if (values.token) {
			await pluginCatalogRepositoryData.update(row.id, {
				tokenEncrypted: encryptSecret(values.token, env.BETTER_AUTH_SECRET, { context: repositoryTokenContext(row.id) }),
			});
		}
		await this.refreshRepository(row.id).catch((error: unknown) => {
			// Creation succeeds even if the first fetch fails — the error is
			// recorded on the row so the UI can surface it.
			this.logger.warn("Initial catalog refresh failed", {
				reason: errorMessage(error),
			});
		});
		return this.toView(await requireRepository(row.id));
	}

	async updateRepository(
		id: string,
		values: { name?: string; url?: string; token?: string | null; enabled?: boolean },
	): Promise<PluginRepository> {
		await requireRepository(id);

		if (values.url !== undefined && !isHttpsUrl(values.url))
			throw new DomainError("validation", "Repository URL must be an https URL", { code: "plugin.repository_url_invalid" });

		// undefined = leave the stored token unchanged, null = remove it, string = replace it
		let tokenEncrypted: string | null | undefined;
		if (values.token === null) {
			tokenEncrypted = null;
		} else if (values.token !== undefined) {
			tokenEncrypted = encryptSecret(values.token, env.BETTER_AUTH_SECRET, { context: repositoryTokenContext(id) });
		}

		const updated = await pluginCatalogRepositoryData.update(id, {
			...(values.name === undefined ? {} : { name: values.name }),
			...(values.url === undefined ? {} : { url: values.url }),
			...(tokenEncrypted === undefined ? {} : { tokenEncrypted }),
			...(values.enabled === undefined ? {} : { enabled: values.enabled }),
		});

		// A URL/token change invalidates the cached manifest and any load still
		// fetching the previous one, so the next read starts a fresh fetch.
		if (values.url !== undefined || values.token !== undefined) {
			this.cache.delete(id);
			this.inFlightManifests.delete(id);
		}

		return this.toView(updated);
	}

	async deleteRepository(id: string): Promise<void> {
		// awaits: sequential — the repository must exist before it is deleted
		await requireRepository(id);

		await pluginCatalogRepositoryData.delete(id);
		this.cache.delete(id);
		this.inFlightManifests.delete(id);
	}

	async refreshRepository(id: string): Promise<PluginRepository> {
		await this.fetchManifest(await requireRepository(id), { force: true });

		return this.toView(await requireRepository(id));
	}

	/** Installed plugins that an enabled repository offers in a newer version. A failing catalog offers none. */
	async updatablePluginIds(): Promise<Set<string>> {
		try {
			const { plugins } = await this.getCatalog();

			return new Set(plugins.filter((entry) => entry.status === "update-available").map((entry) => entry.id));
		} catch (error) {
			this.logger.warn("Plugin update check skipped", { reason: errorMessage(error) });

			return new Set();
		}
	}

	/** Aggregated catalog across all enabled repositories, annotated with install state. */
	async getCatalog(): Promise<PluginCatalogResult> {
		await this.ensureOfficialRepository();
		const rows = (await pluginCatalogRepositoryData.list()).filter((row) => row.enabled);
		const records = await pluginManager.getInstalledRecords();
		const installed = new Map(records.map((record) => [record.id, record.record.version]));
		// A pinned plugin keeps its installed version: the catalog reports it as installed, never as updatable.
		const pinned = new Set(records.filter((record) => record.record.pinned === true).map((record) => record.id));

		// One unavailable repository must not sink the catalog, and the cold load
		// must not serialize network round-trips — fetch concurrently, flatten in
		// repository order.
		const perRepository = await Promise.all(
			rows.map(async (row) => {
				try {
					const { manifest } = await this.fetchManifest(row, { force: false });

					const plugins = manifest.plugins.map((plugin): PluginCatalogEntry => {
						const installedVersion = installed.get(plugin.id) ?? null;

						return {
							...plugin,
							...(plugin.versions ? { versions: plugin.versions.map(toVersionView) } : {}),
							repositoryId: row.id,
							repositoryName: row.name,
							status: pinned.has(plugin.id) && installedVersion ? "installed" : this.installStatus(plugin.version, installedVersion),
							installedVersion,
						};
					});

					return { plugins };
				} catch (error) {
					this.logger.warn("Skipping unavailable plugin repository", {
						reason: errorMessage(error),
						repositoryId: row.id,
					});

					return {
						plugins: [] as PluginCatalogEntry[],
						unavailable: {
							repositoryId: row.id,
							repositoryName: row.name,
							errorCode: error instanceof DomainError && isErrorCode(error.code) ? error.code : PLUGIN_REPOSITORY_UNAVAILABLE,
						},
					};
				}
			}),
		);

		return {
			plugins: perRepository.flatMap((outcome) => outcome.plugins),
			unavailableRepositories: perRepository.flatMap((outcome) => (outcome.unavailable ? [outcome.unavailable] : [])),
		};
	}

	async installFromCatalog(input: InstallCatalogPluginBody): Promise<InstallCatalogPluginResponse> {
		const row = await requireRepository(input.repositoryId);

		const { manifest } = await this.fetchManifest(row, { force: false });

		const candidate = resolveCatalogCandidate(manifest.plugins, input.pluginId, input.version);
		if (!candidate)
			throw new DomainError(
				"not_found",
				`Plugin ${input.pluginId} (version ${input.version ?? "latest"}) not found in repository ${row.name}`,
				{
					code: "plugin.not_in_repository",
					params: { plugin: input.pluginId },
				},
			);

		// The catalog entry declares the oldest compatible server — refuse before
		// downloading anything. Mirrors the web-UI update gate.
		const versionError = minServerVersionError(
			candidate.minServerVersion,
			`Plugin ${candidate.id} ${candidate.version}`,
			"plugin.server_too_old",
		);
		if (versionError) throw versionError;

		// The manifest names the download host, so the repository token goes only to a host the repository itself vouches for.
		const token = tokenMayAccompany(row.url, candidate.downloadUrl) ? this.tokenFor(row) : undefined;
		const download = await downloadArchive(candidate.downloadUrl, token ? { token } : {});
		let installed: InstallCatalogPluginResponse;
		try {
			assertChecksumMatches(download.checksum, candidate.checksum, {
				checksum: false,
				code: "plugin.checksum_mismatch",
				message: "Plugin package checksum does not match the catalog manifest",
			});

			installed = await withExtractedPackageFile(download.filePath, async (pluginRoot) => {
				// The catalog entry is advisory until the package proves it is the selected plugin and version.
				const packageManifest = await loadPluginManifest(pluginRoot, { fresh: true });
				if (packageManifest.id !== candidate.id || packageManifest.version !== candidate.version) {
					throw new DomainError("validation", "Downloaded plugin package does not match the catalog entry", {
						code: "plugin.manifest_changed",
						params: {
							pluginId: candidate.id,
							expectedVersion: candidate.version,
							actualId: packageManifest.id,
							actualVersion: packageManifest.version,
						},
					});
				}

				if (packageManifest.checksum !== undefined && packageManifest.checksum !== candidate.checksum) {
					throw new DomainError("validation", "Plugin package manifest checksum does not match the catalog manifest", {
						code: "plugin.checksum_mismatch",
						params: { pluginId: candidate.id },
					});
				}

				const result = await pluginManager.installFromDirectory(pluginRoot, {
					source: catalogSource(row.id, candidate.id, candidate.version),
				});
				this.logger.info(`Installed plugin ${candidate.id}@${candidate.version} from repository ${row.name} (${result.state})`);

				return result;
			});
		} catch (error) {
			// The install error is the caller's answer; a failed archive cleanup is only logged.
			await download.cleanup().catch((cleanupError: unknown) => {
				this.logger.warn("Failed to remove the downloaded plugin archive", { error: cleanupError });
			});
			throw error;
		}
		// With no earlier error the cleanup failure is still the caller's answer, as before.
		await download.cleanup();

		return installed;
	}

	async installFromArchive(archive: Blob, options: { source?: string } = {}): Promise<InstallCatalogPluginResponse> {
		return await withExtractedArchive(archive, { tempPrefix: "reelvault-plugin-upload" }, async (pluginRoot) => {
			const result = await pluginManager.installFromDirectory(pluginRoot, { source: options.source ?? "upload" });
			this.logger.info(`Installed plugin ${result.pluginId}@${result.version} from uploaded archive (${result.state})`);

			return result;
		});
	}

	/** Dry run of an uploaded archive: reports what installing it would do and installs nothing. */
	async validateArchive(archive: Blob): Promise<PluginValidationResult> {
		return await withExtractedArchive(
			archive,
			{ tempPrefix: "reelvault-plugin-validate", onExtractError: archiveValidationFailure },
			async (pluginRoot) => {
				const installed = (await pluginManager.getInstalledRecords()).map(({ id, record }) => ({ id, version: record.version }));

				return await validatePluginPackage(pluginRoot, installed);
			},
		);
	}

	async uninstallPlugin(pluginId: string): Promise<void> {
		// Manually dropped plugin directories have no lockfile record but are loaded
		// and listed; the lifecycle path removes their data without an installer record.
		const installed =
			(await pluginManager.getInstalledRecords()).some((record) => record.id === pluginId) ||
			(await pluginManager.getStatus()).some((status) => status.id === pluginId);
		if (!installed)
			throw new DomainError("not_found", `Plugin is not installed: ${pluginId}`, {
				code: "plugin.not_installed",
				params: { plugin: pluginId },
			});

		await pluginManager.uninstall(pluginId);
		this.logger.info(`Uninstalled plugin ${pluginId}`);
	}

	/** Seeds the official repository so a fresh server's catalog is never empty. */
	private async ensureOfficialRepository(): Promise<void> {
		if ((await pluginCatalogRepositoryData.count()) > 0) return;

		await pluginCatalogRepositoryData.createIfAbsent({
			name: OFFICIAL_PLUGIN_REPOSITORY.name,
			url: OFFICIAL_PLUGIN_REPOSITORY.url,
		});
		this.logger.info(`Seeded plugin repository ${OFFICIAL_PLUGIN_REPOSITORY.name}`);
	}

	private installStatus(catalogVersion: string, installedVersion: string | null): PluginCatalogInstallStatus {
		if (!installedVersion) return "available";

		if (installedVersion === catalogVersion) return "installed";

		try {
			return Bun.semver.order(catalogVersion, installedVersion) > 0 ? "update-available" : "installed";
		} catch {
			return "installed";
		}
	}

	private fetchManifest(row: RepositoryRow, options: { force: boolean }): Promise<CachedManifest> {
		const cached = this.cache.get(row.id);
		if (!options.force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return Promise.resolve(cached);

		// Concurrent cold callers for one repository share a single load — and
		// its cache set and lastRefreshedAt write — instead of each fetching.
		// The slot is freed when the load settles (identity-checked, so a load
		// started after an invalidation keeps its slot), so a failed load never
		// poisons the next caller into joining a settled rejection.
		const inFlight = this.inFlightManifests.get(row.id);
		if (inFlight) return inFlight;

		const slot: { promise?: Promise<CachedManifest> | undefined } = {};
		const promise = (async () => {
			try {
				return await this.loadManifest(row, cached);
			} finally {
				if (this.inFlightManifests.get(row.id) === slot.promise) this.inFlightManifests.delete(row.id);
			}
		})();
		slot.promise = promise;
		this.inFlightManifests.set(row.id, promise);

		return promise;
	}

	private async loadManifest(row: RepositoryRow, cached: CachedManifest | null): Promise<CachedManifest> {
		try {
			const token = this.tokenFor(row);
			// Repository URLs are admin-configured, but a compromised/redirecting
			// host must still not be able to reach loopback/RFC1918 (SSRF) or leak
			// the bearer token; the body is read with a hard byte cap while streaming.
			const response = await guardedFetch(row.url, {
				...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
				signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
			});
			if (!response.ok)
				throw new DomainError("validation", `Repository manifest fetch failed with HTTP ${response.status}`, {
					code: "plugin.repository_fetch_failed",
					params: { status: response.status },
				});

			const body = await readBodyTextWithinLimit(response, PLUGIN_CATALOG_MAX_MANIFEST_BYTES);
			const manifest = parsePluginCatalogManifest(body);

			const cachedManifest = { manifest, fetchedAt: Date.now() };
			this.cache.set(row.id, cachedManifest);
			await pluginCatalogRepositoryData.update(row.id, { lastRefreshedAt: new Date(), lastError: null });

			return cachedManifest;
		} catch (error) {
			await pluginCatalogRepositoryData.update(row.id, { lastError: errorCodeOf(error, PLUGIN_REPOSITORY_UNAVAILABLE) });
			// A previously-good cache keeps the catalog usable while the upstream is down.
			if (cached) return cached;

			throw error;
		}
	}

	private tokenFor(row: Pick<RepositoryRow, "id" | "tokenEncrypted">): string | undefined {
		if (!row.tokenEncrypted) return undefined;

		return decryptSecret(row.tokenEncrypted, env.BETTER_AUTH_SECRET, { context: repositoryTokenContext(row.id) });
	}

	private toView(row: RepositoryRow): PluginRepository {
		const storedErrorCode = toErrorCode(row.lastError, PLUGIN_REPOSITORY_UNAVAILABLE);
		let lastErrorCode: ErrorCode | null = PLUGIN_REPOSITORY_UNAVAILABLE;
		if (storedErrorCode === null) lastErrorCode = null;
		else if (isErrorCode(storedErrorCode)) lastErrorCode = storedErrorCode;

		return {
			id: row.id,
			name: row.name,
			url: row.url,
			enabled: row.enabled,
			hasToken: row.tokenEncrypted !== null && row.tokenEncrypted.length > 0,
			lastRefreshedAt: row.lastRefreshedAt ? row.lastRefreshedAt.toISOString() : null,
			lastErrorCode,
			createdAt: row.createdAt.toISOString(),
			updatedAt: row.updatedAt.toISOString(),
		};
	}
}

export const pluginCatalogService = new PluginCatalogService();

/**
 * Reads a response body as text while enforcing a byte cap during the stream —
 * a hostile repository must not be able to buffer an unbounded payload.
 */
async function readBodyTextWithinLimit(response: Response, maxBytes: number): Promise<string> {
	const declared = Number(response.headers.get("content-length") ?? 0);
	if (declared > maxBytes)
		throw new DomainError("validation", "Repository manifest exceeds the size limit", { code: "plugin.repository_too_large" });

	if (!response.body) return "";

	const decoder = new TextDecoder();
	let text = "";
	await consumeStreamBounded(response.body, {
		maxBytes,
		overflow: () => new DomainError("validation", "Repository manifest exceeds the size limit", { code: "plugin.repository_too_large" }),
		onChunk: (value) => {
			text += decoder.decode(value, { stream: true });
		},
	});

	return text + decoder.decode();
}
