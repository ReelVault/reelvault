import type { AdminUpdateRelease } from "@reelvault/sdk/common";

import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { resolveWebVersion } from "@/config/server/web-dist.utils";
import { SERVER_VERSION } from "@/config/version.constants";
import { detach } from "@/utils/async/promise.utils";
import { DomainError, errorCodeOf, errorMessage } from "@/utils/errors/domain.errors";
import { guardedFetch } from "@/utils/http/url-guard.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNewerVersion, isValidSemver } from "@/utils/release/semver.utils";
import { isRecord } from "@/utils/types/type.utils";

import { createUpdateStateStore, type PersistedUpdateCheckState, type UpdateCheckStateStore } from "./update-check.store";
import type { UpdateComponent } from "./update-environment.utils";
import { findReleaseAsset } from "./update-release.utils";

const SERVER_RELEASES_URL = "https://api.github.com/repos/ReelVault/reelvault/releases/latest";
const WEB_RELEASES_URL = "https://api.github.com/repos/ReelVault/website/releases/latest";
/** Unauthenticated GitHub allows 60 requests/h per IP — a TTL keeps us far below. */
const CHECK_TTL_MS = 6 * 60 * 60_000;
/** A failed check is retried after this delay, not after the full TTL, so a transient GitHub outage does not show "unknown" for hours. */
const FAILED_CHECK_RETRY_MS = 15 * 60_000;
/** A release published moments ago may not have its archives uploaded yet; retry sooner than the full TTL. */
const MISSING_ASSET_RETRY_MS = 15 * 60_000;
/** The admin can click "check" repeatedly; each click costs GitHub requests, so a force cannot outrun the quota. */
const FORCED_CHECK_COOLDOWN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const TAG_V_PREFIX_REGEX = /^v/;

export interface UpdateCheckState {
	serverLatest: AdminUpdateRelease | null;
	webLatest: AdminUpdateRelease | null;
	serverUpdateAvailable: boolean;
	webRequiresServerUpdate: boolean;
	webUpdateAvailable: boolean;
	lastCheckedAt: string | null;
	serverLastError: string | null;
	webLastError: string | null;
}

type ReleaseFetcher = (url: string) => Promise<Response>;
type ReleaseHttpFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/** GitHub's API rejects requests without a User-Agent, so the release check sends one. */
export function buildReleaseFetcher(httpFetch: ReleaseHttpFetch, token?: string): ReleaseFetcher {
	return (url) =>
		httpFetch(url, {
			headers: {
				accept: "application/vnd.github+json",
				"user-agent": `ReelVault/${SERVER_VERSION}`,
				...(token ? { authorization: `Bearer ${token}` } : {}),
			},
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
}

function toRelease(payload: unknown): AdminUpdateRelease | null {
	if (!isRecord(payload)) return null;

	const tagName = payload.tag_name;
	const version = typeof tagName === "string" ? tagName.replace(TAG_V_PREFIX_REGEX, "") : "";
	if (!version) return null;

	const rawAssets = payload.assets;
	const assets = Array.isArray(rawAssets) ? rawAssets : [];
	const mappedAssets = assets.flatMap((asset) => {
		if (!isRecord(asset)) return [];
		if (typeof asset.name !== "string" || typeof asset.browser_download_url !== "string") return [];

		return [{ name: asset.name, url: asset.browser_download_url, size: typeof asset.size === "number" ? asset.size : 0 }];
	});

	const releaseName = payload.name;
	const htmlUrl = payload.html_url;
	const publishedAt = payload.published_at;
	const body = payload.body;

	return {
		version,
		name: typeof releaseName === "string" && releaseName.length > 0 ? releaseName : `ReelVault ${version}`,
		url: typeof htmlUrl === "string" ? htmlUrl : "",
		publishedAt: typeof publishedAt === "string" ? publishedAt : null,
		notes: typeof body === "string" && body.length > 0 ? body : null,
		minServerVersion: null,
		assets: mappedAssets,
	};
}

/** Optional per-release compatibility manifest shipped with web releases. */
async function toWebRelease(payload: unknown, fetcher: ReleaseFetcher): Promise<AdminUpdateRelease | null> {
	const release = toRelease(payload);
	if (!release) return null;

	const manifestAsset = release.assets.find((asset) => asset.name === "release.json");
	if (!manifestAsset) return release;

	// A missing or unreadable manifest degrades to "no compatibility constraint";
	// a manifest that parses but declares an invalid minimum fails the web check
	// below instead, so the release is never mistaken for unconstrained.
	let manifest: unknown;
	try {
		const response = await fetcher(manifestAsset.url);
		if (!response.ok) return release;

		manifest = await response.json();
	} catch {
		return release;
	}

	if (isRecord(manifest) && typeof manifest.minServerVersion === "string") {
		const min = manifest.minServerVersion.replace(TAG_V_PREFIX_REGEX, "");
		if (!isValidSemver(min))
			throw new DomainError("internal", `Compatibility manifest has an invalid minServerVersion: ${manifest.minServerVersion}`, {
				code: "update.check_failed",
			});

		release.minServerVersion = min;
	}

	return release;
}

interface RateLimitDetails {
	retryAfterSeconds: number;
	message: string;
}

/** GitHub's 403 for an exhausted anonymous quota carries the reset time; 429 carries Retry-After. */
async function readRateLimitDetails(response: Response): Promise<RateLimitDetails | null> {
	const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
	if (response.status !== 429 && !(response.status === 403 && exhausted)) return null;

	const now = Date.now();
	const resetSeconds = Number(response.headers.get("x-ratelimit-reset"));
	const retryAfterSeconds = Number(response.headers.get("retry-after"));
	const resetAt = Number.isFinite(resetSeconds) && resetSeconds > 0 ? resetSeconds * 1000 : 0;
	let retryAt = now + 60_000;
	if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) retryAt = now + retryAfterSeconds * 1000;
	if (resetAt > now) retryAt = resetAt;
	const body = await response.text().catch(() => "");

	return {
		retryAfterSeconds: Math.max(1, Math.ceil((retryAt - now) / 1000)),
		message: body.slice(0, 300).trim(),
	};
}

/** The reset instant a rate-limited check asked us to wait for, or 0 for any other failure. */
function retryAtOf(error: unknown): number {
	if (!(error instanceof DomainError) || error.code !== "update.rate_limited") return 0;

	const seconds = error.params?.retryAfterSeconds;
	return typeof seconds === "number" && seconds > 0 ? Date.now() + seconds * 1000 : 0;
}

function hasReleaseArchive(release: AdminUpdateRelease | null, target: UpdateComponent): boolean {
	if (!release) return true;

	try {
		return findReleaseAsset(release, target) !== undefined;
	} catch {
		// A platform the updater cannot install on is a separate precondition, not a missing upload.
		return true;
	}
}

export class UpdateCheckService {
	readonly serviceName = "UpdateCheckService";
	readonly logger = createLogger("UpdateCheckService");

	private readonly fetcher: ReleaseFetcher;
	private readonly store: UpdateCheckStateStore | null;
	private cachedServer: AdminUpdateRelease | null = null;
	private cachedWeb: AdminUpdateRelease | null = null;
	private cachedAt = 0;
	private nextCheckAt = 0;
	private lastForcedCheckAt = 0;
	private serverLastError: string | null = null;
	private webLastError: string | null = null;
	private inFlight: Promise<void> | null = null;

	constructor(fetcher: ReleaseFetcher = buildReleaseFetcher(guardedFetch), store: UpdateCheckStateStore | null = null) {
		this.fetcher = fetcher;
		this.store = store;
		this.hydrate();
	}

	/**
	 * Fetches both component releases when the cache is stale. Failures are
	 * kept per source and logged — an unreachable GitHub must never break boot
	 * or a status read (expected anomaly → warn + degrade).
	 */
	async checkLatest(force = false): Promise<void> {
		if (force) {
			// A click every second must not spend the anonymous GitHub quota twelve times over.
			if (Date.now() - this.lastForcedCheckAt < FORCED_CHECK_COOLDOWN_MS) return;

			this.lastForcedCheckAt = Date.now();
			this.inFlight ??= this.fetchLatest();
			try {
				await this.inFlight;
			} finally {
				this.inFlight = null;
			}

			return;
		}

		if (Date.now() < this.nextCheckAt) return;

		// A stale status read must never wait on GitHub — a hung fetch once kept
		// the dashboard update card spinning for the full request timeout. Kick
		// one shared refresh and serve the last known state right away.
		this.inFlight ??= this.trackRefresh();
	}

	private async trackRefresh(): Promise<void> {
		try {
			await this.fetchLatest();
		} catch (error) {
			this.logger.warn("Background update check failed — keeping previous state", { error: errorMessage(error) });
		} finally {
			this.inFlight = null;
		}
	}

	getState(): UpdateCheckState {
		const webVersion = resolveWebVersion();
		const minServer = this.cachedWeb?.minServerVersion ?? null;

		return {
			serverLatest: this.cachedServer,
			webLatest: this.cachedWeb,
			serverUpdateAvailable: this.cachedServer ? isNewerVersion(this.cachedServer.version, SERVER_VERSION) : false,
			webUpdateAvailable: this.cachedWeb && webVersion ? isNewerVersion(this.cachedWeb.version, webVersion) : false,
			webRequiresServerUpdate: minServer !== null && isNewerVersion(minServer, SERVER_VERSION),
			lastCheckedAt: this.cachedAt > 0 ? new Date(this.cachedAt).toISOString() : null,
			serverLastError: this.serverLastError,
			webLastError: this.webLastError,
		};
	}

	private async fetchLatest(): Promise<void> {
		const [serverResult, webResult] = await Promise.allSettled([this.fetchServerRelease(), this.fetchWebRelease()]);

		if (serverResult.status === "fulfilled") {
			this.cachedServer = serverResult.value;
			this.serverLastError = null;
		} else {
			this.serverLastError = errorCodeOf(serverResult.reason, "update.check_failed");
			this.logger.warn("Server release check failed — keeping previous state", {
				reason: this.serverLastError,
				error: errorMessage(serverResult.reason),
			});
		}

		if (webResult.status === "fulfilled") {
			this.cachedWeb = webResult.value;
			this.webLastError = null;
		} else {
			this.webLastError = errorCodeOf(webResult.reason, "update.check_failed");
			this.logger.warn("Web release check failed — keeping previous state", {
				reason: this.webLastError,
				error: errorMessage(webResult.reason),
			});
		}

		this.cachedAt = Date.now();
		const anyFailed = serverResult.status === "rejected" || webResult.status === "rejected";
		const rateLimitUntil = Math.max(
			serverResult.status === "rejected" ? retryAtOf(serverResult.reason) : 0,
			webResult.status === "rejected" ? retryAtOf(webResult.reason) : 0,
		);
		const missingArchive = !(anyFailed || (hasReleaseArchive(this.cachedServer, "server") && hasReleaseArchive(this.cachedWeb, "web")));

		if (rateLimitUntil > this.cachedAt) this.nextCheckAt = rateLimitUntil;
		else if (anyFailed) this.nextCheckAt = this.cachedAt + FAILED_CHECK_RETRY_MS;
		else if (missingArchive) this.nextCheckAt = this.cachedAt + MISSING_ASSET_RETRY_MS;
		else this.nextCheckAt = this.cachedAt + CHECK_TTL_MS;

		this.logger.info("Update check completed", {
			serverVersion: SERVER_VERSION,
			serverLatest: this.cachedServer?.version ?? null,
			webVersion: resolveWebVersion(),
			webLatest: this.cachedWeb?.version ?? null,
		});
		await this.saveState();
	}

	private async fetchServerRelease(): Promise<AdminUpdateRelease | null> {
		return await this.fetchRelease(SERVER_RELEASES_URL, toRelease);
	}

	private async fetchWebRelease(): Promise<AdminUpdateRelease | null> {
		return await this.fetchRelease(WEB_RELEASES_URL, (payload) => toWebRelease(payload, this.fetcher));
	}

	private async fetchRelease(
		url: string,
		mapPayload: (payload: unknown) => AdminUpdateRelease | null | Promise<AdminUpdateRelease | null>,
	): Promise<AdminUpdateRelease | null> {
		const response = await this.fetcher(url);
		if (!response.ok) {
			const rateLimit = await readRateLimitDetails(response);
			if (rateLimit) {
				throw new DomainError(
					"too_many_requests",
					`GitHub release check was rate limited: ${rateLimit.message || `HTTP ${response.status}`}`,
					{
						code: "update.rate_limited",
						params: { retryAfterSeconds: rateLimit.retryAfterSeconds },
					},
				);
			}

			throw new DomainError("internal", `HTTP ${response.status}`, { code: "update.check_failed" });
		}

		const payload: unknown = await response.json();
		const release = await mapPayload(payload);
		if (!release) throw new DomainError("internal", "Release payload was missing a usable tag name", { code: "update.check_failed" });

		return release;
	}

	/** Restores the last known result so a restart does not blank the update page. */
	private hydrate(): void {
		if (!this.store) return;

		try {
			const saved = this.store.load();
			if (!saved) return;

			this.cachedServer = saved.serverLatest;
			this.cachedWeb = saved.webLatest;
			this.cachedAt = saved.lastCheckedAt ? Date.parse(saved.lastCheckedAt) : 0;
			this.nextCheckAt = saved.nextCheckAt;
			this.lastForcedCheckAt = this.cachedAt;
			this.serverLastError = saved.serverLastError;
			this.webLastError = saved.webLastError;
		} catch (error) {
			this.logger.warn("Could not read the saved update state", { error: errorMessage(error) });
		}
	}

	/** Best effort: a failed write must never turn a successful check into a failure. */
	private async saveState(): Promise<void> {
		if (!this.store) return;

		const state: PersistedUpdateCheckState = {
			serverLatest: this.cachedServer,
			webLatest: this.cachedWeb,
			lastCheckedAt: this.cachedAt > 0 ? new Date(this.cachedAt).toISOString() : null,
			nextCheckAt: this.nextCheckAt,
			serverLastError: this.serverLastError,
			webLastError: this.webLastError,
		};

		try {
			await this.store.save(state);
		} catch (error) {
			this.logger.warn("Could not save the update state", { error: errorMessage(error) });
		}
	}
}

export const updateCheckService = new UpdateCheckService(
	buildReleaseFetcher(guardedFetch, env.GITHUB_TOKEN),
	createUpdateStateStore(serverConfig.paths.updateState),
);

/** Kick a first check in the background without ever blocking or failing boot. */
export function scheduleStartupUpdateCheck(): void {
	detach(updateCheckService.checkLatest());
}
