import { join } from "node:path";
import {
	type FfmpegCapabilities,
	initializeFfmpegCapabilities,
	missingAudioFilters,
} from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import { backfillDerivedColumns } from "@/repositories/catalog/metadata/derived-columns-backfill.writer";
import {
	hasCatalogMetadataStats as hasMetadataStats,
	initializeCatalogMetadataStatsCache as initializeMetadataStatsCache,
	rebuildMetadataStats,
	resetCatalogMetadataStatsCache as resetMetadataStatsCache,
} from "@/repositories/catalog/metadata/metadata-stats.repository";
import {
	hasCatalogMediaStats,
	initializeCatalogMediaStatsCache,
	rebuildMediaStats,
	resetCatalogMediaStatsCache,
} from "@/repositories/media/media-stats.repository";
import { recommendationCensusStore } from "@/repositories/users/discover/recommendation-census.store";
import { profilePoliciesService } from "@/services/admin/access/profile-policies.service";
import { adminFailureNotificationService } from "@/services/admin/dashboard/admin-failure-notification.service";
import { runDataMigrations } from "@/services/admin/database/data-migration.runner";
import {
	type RestoreMarkerNotice,
	readRestoreMarker,
	recordRestoreMarkerAudit,
	reportRestoreBootFailure,
	sweepAbandonedRestoreFiles,
} from "@/services/admin/database/database-restore.marker.utils";
import { migrateWithBackup } from "@/services/admin/database/migration-safety.service";
import { persistRestoreResult } from "@/services/admin/database/restore-result.service";
import { systemSettingsService } from "@/services/admin/settings/system-settings.service";
import { firstRunSetupService } from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";
import { authorizeRealtimeConnection } from "@/services/auth/sessions/realtime-connection.authorizer";
import { notificationsService, reportChannelFailureToAdministrators } from "@/services/notifications/core/notifications.service";
import { heartbeatService } from "@/services/playback/progress/heartbeat.service";
import { eventLoopBlockerService } from "@/system/event-loop-blocker.service";
import { detach, detachCatching, withTimeout } from "@/utils/async/promise.utils";
import { secureCookiesWarningNeeded } from "@/utils/http/cookie-scheme.utils";
import { isUsableOriginEntry } from "@/utils/http/origin-entry.utils";
import { isLoopbackHost } from "@/utils/http/origin-trust.utils";
import { closeBulkDownloadFetchSession } from "@/utils/http/url-guard.utils";
import { flushLogs, logger, logLevelOverrideMessage, setLogLevel } from "@/utils/logging/logger.utils";
import { acquireInstanceLock, INSTANCE_LOCK_FILE_NAME, releaseInstanceLock } from "@/utils/process/instance-lock.utils";
import { createHttpApp } from "./api/http-app.factory";
import { env, explicitLogLevel } from "./config/env.config";
import { freezeBootConfig } from "./config/server/boot.config";
import { loginAccountOverrideWarning } from "./config/server/platform.config";
import { serverConfig } from "./config/server/server.config";
import { MAX_BACKUP_UPLOAD_TRANSPORT_BYTES, MAX_REQUEST_BODY_BYTES, RECOMMENDED_FFMPEG_MAJOR } from "./config/server/server.constants";
import { resolveWebApiContractVersion } from "./config/server/web-dist.utils";
import { systemResourcesService } from "./config/system-resources.service";
import { API_CONTRACT_VERSION, SERVER_VERSION } from "./config/version.constants";
import { databaseFactory } from "./integrations/drizzle-orm/database.factory";
import { assertFFMpegAvailable } from "./integrations/ffmpeg/ffmpeg.environment";
import { ffMpegService } from "./integrations/ffmpeg/ffmpeg.service";
import { assertFFProbeAvailable } from "./integrations/ffprobe/ffprobe.environment";
import { downloadsService } from "./modules/downloads/downloads.service";
import { sidecarSyncService } from "./modules/metadata-sidecars/sidecar-sync.service";
import { terminateXmlParsePool } from "./modules/metadata-sidecars/xml/xml-parse.pool";
import { realtimeService } from "./modules/realtime/realtime.service";
import { registerProviderIdSource } from "./modules/recognition/utils/recognition.utils";
import { streamingManager } from "./modules/streaming/runtime/streaming.manager";
import { registerStreamingLifecycle } from "./modules/streaming/runtime/streaming.runtime";
import { providerService } from "./plugins/capabilities/provider.service";
import { pluginManager } from "./plugins/lifecycle/plugin.manager";
import { onNotificationChannelFailure } from "./plugins/runtime/notification-channel.registry";
import { adminService } from "./services/admin/admin.service";
import { registerAuthListeners } from "./services/auth/auth.service";
import { librariesService } from "./services/libraries/libraries.service";
import { libraryWatcherService } from "./services/libraries/watching/library-watcher.service";
import { upgradeTrickplayManifests } from "./services/trickplay/trickplay-manifest-upgrade.service";
import { scheduleStartupUpdateCheck } from "./services/updates/update-check.service";
import { contractMismatchWarning } from "./services/updates/update-contract.utils";
import { updateHistoryService } from "./services/updates/update-history.service";
import { updateInstallService } from "./services/updates/update-install.service";
import { discoveryService } from "./system/discovery.service";
import { registerCatalogWriteInvalidation } from "./system/extensions/catalog-write.events";
import { resourceAllocator } from "./system/resource-allocator.service";
import { ensureDatabaseDirectory, prepareRuntimeDirectories } from "./system/server-data.utils";
import { serverRescueService } from "./system/server-rescue.service";
import { Shutdown, type ShutdownStep, setActiveShutdown } from "./system/shutdown.service";
import { systemdWatchdogService } from "./system/systemd-watchdog.service";
import { loadBuiltInWorkers } from "./workers/built-in.loader";
import { workerService } from "./workers/worker.service";

/** Matches the leading major of FFmpeg versions like `7.0.2`, `6.1.1-3ubuntu5` or `n7.0`. */
const FFMPEG_MAJOR_VERSION_REGEX = /^n?(\d+)/;

/** Single-instance lock in the data directory; acquired before the database opens, released last at shutdown. */
const INSTANCE_LOCK_PATH = join(env.ROOT_DIR, INSTANCE_LOCK_FILE_NAME);

// Per-step shutdown budgets. The global timer is derived from their sum (plus
// the final log flush and a margin) so one slow step cannot skip the FFmpeg
// kill, plugin unload or database close.
const SHUTDOWN_FAST_STEP_MS = 3_000;
const SHUTDOWN_HTTP_STEP_MS = 8_000;
const SHUTDOWN_WORKERS_STEP_MS = 12_000;
const SHUTDOWN_STREAMING_STEP_MS = 8_000;
const SHUTDOWN_PLUGINS_STEP_MS = 8_000;
const SHUTDOWN_LOG_FLUSH_MS = 5_000;

/**
 * Boot-failure paths run before the shutdown timer exists. A full disk or a
 * blocked stdout pipe must not keep a failed process alive forever.
 */
async function flushLogsBounded(): Promise<void> {
	try {
		await withTimeout(flushLogs(), SHUTDOWN_LOG_FLUSH_MS, "flush logs before exit");
	} catch {
		// The process is already exiting; losing the last lines is better than hanging.
	}
}

/** Registers the scan callbacks and starts watcher reconciliation without holding up `app.listen`. */
function registerLibraryWatchers(): void {
	logger.info("Initializing library watchers...");
	// A watched change rescans the path; the periodic fallback rescans the whole library.
	libraryWatcherService.registerScanner((libraryId, pathId, changedPaths) =>
		librariesService.scanPath(libraryId, pathId, undefined, changedPaths),
	);
	libraryWatcherService.registerLibraryScanner((libraryId) => librariesService.scan(libraryId));
	// Watcher startup stats every configured path. A dead mount used to delay
	// `app.listen` by 15 s per path; let the HTTP listener come up first and
	// finish reconciliation in the background.
	detachCatching(libraryWatcherService.init(), (error) => logger.warn("Library watcher initialization failed", { error }));
}

/** Seeds the media-stats summary once; after this boot every media-file write keeps it current. */
async function buildMediaStatsIfMissing(): Promise<void> {
	// A restore swaps the database before the restart: never carry the old file's answer over.
	resetCatalogMediaStatsCache();
	if (!(await hasCatalogMediaStats())) {
		logger.info("Building media statistics summary...");
		await rebuildMediaStats();
	}

	// Pin the answer once so per-write delta checks skip their catalog probe.
	await initializeCatalogMediaStatsCache();
}

/** Seeds the metadata-stats summary once; after this boot every metadata write keeps it current. */
async function buildMetadataStatsIfMissing(): Promise<void> {
	// A restore swaps the database before the restart: never carry the old file's answer over.
	resetMetadataStatsCache();
	if (!(await hasMetadataStats())) {
		logger.info("Building metadata statistics summary...");
		await rebuildMetadataStats();
	}

	// Pin the answer once so per-write delta checks skip their summary probe.
	await initializeMetadataStatsCache();
}

/**
 * Prepares only what the migration and the settings load need: the directory
 * that holds the SQLite file. Every other data directory follows `paths.*`,
 * whose stored value is readable only after the settings have loaded.
 */
async function prepareDatabaseStorage(): Promise<RestoreMarkerNotice | null> {
	logger.info("Checking database directory...");
	// awaits: sequential — the data directory exists before the restore marker and staging sweep are read
	await ensureDatabaseDirectory();
	// Read the restore marker before any migration touches the restored database: a
	// broken restore must name its pre-restore backup instead of disappearing in the
	// generic migration failure. Without a marker, a leftover staging copy is garbage.
	const restoreMarker = await readRestoreMarker(env.ROOT_DIR);
	if (restoreMarker) {
		logger.info("Previous database restore marker observed", {
			restoredFrom: restoreMarker.fileName,
			outcome: restoreMarker.outcome,
			preRestoreBackup: restoreMarker.preRestoreBackup,
			reverted: restoreMarker.reverted,
			fingerprintMismatch: restoreMarker.fingerprintMismatch,
		});
	} else {
		await sweepAbandonedRestoreFiles(env.ROOT_DIR, env.DB_FILE_NAME);
	}

	// Apply pending schema migrations before any repository touches the DB. The
	// pre-migration snapshot reads its own stored `paths.backups` override.
	logger.info("Applying database migrations...");
	try {
		const { applied, backupPath } = await migrateWithBackup();
		logger.info("Database migrations applied", { appliedMigrations: applied, preMigrationBackup: backupPath });
	} catch (error) {
		if (restoreMarker) {
			// Leave a one-shot request so the next boot swaps the pre-restore safety copy back.
			await reportRestoreBootFailure({ dbFileName: env.DB_FILE_NAME, error, notice: restoreMarker, rootDir: env.ROOT_DIR });
		}
		throw error;
	}

	return restoreMarker;
}

/** Creates and wipes the data directories from the effective settings. Runs after `loadRuntimeSettings`. */
async function prepareRuntimeStorage(): Promise<void> {
	logger.info("Checking directories and files...");
	// awaits: sequential — stale update scratch is removed after the data directories exist, before boot continues
	await prepareRuntimeDirectories();
	await updateInstallService.cleanupStaleArtifacts();
}

/** Seeds the state the first request reads, once the schema and settings are ready. */
async function prepareDatabaseState(restoreMarker: RestoreMarkerNotice | null): Promise<void> {
	// A detached helper swaps the database after the old process exits, so the audit
	// entry for the marker read before migrations can only be written here, now that
	// the restored schema is ready.
	if (restoreMarker) {
		recordRestoreMarkerAudit(restoreMarker);
		await persistRestoreResult(restoreMarker, env.ROOT_DIR);
	}

	// Copy-only data migrations move old rows into new tables before any
	// backfill or service reads them; completed steps skip via their marker.
	// awaits: sequential — data migrations, backfills and statistics seeding must run in this order
	await runDataMigrations();
	// Fill the denormalized fields for databases that predate their columns, so
	// catalog lists and the recently-added rank never miss a title. Steady-state
	// boots skip the probes once the completion marker matches this version.
	await backfillDerivedColumns();
	await buildMediaStatsIfMissing();
	await buildMetadataStatsIfMissing();

	// Parse the persisted census snapshot now, before the listener accepts
	// requests, so the first Discover read hits the memo instead of paying
	// the cold parse. A failure is logged and boot continues, exactly like
	// the other best-effort seeds above.
	try {
		recommendationCensusStore.warm();
	} catch (error) {
		logger.warn("Recommendation census warm-up failed", { error });
	}

	// Better Auth's own user writes create the first profile; registered before any user can be created.
	registerAuthListeners();

	// Runs left open by the previous process: a server run that restarted into its target version succeeded.
	await updateHistoryService.settleRunsAfterStart(SERVER_VERSION);
}

async function loadRuntimeSettings(): Promise<void> {
	logger.info("Loading system settings...");
	await systemSettingsService.init();
	// Freeze the restart-required settings now that the stored rows are loaded;
	// later writes update the store (liveSettings) but never this snapshot.
	freezeBootConfig();
	// A stored override replaces the LOG_LEVEL this boot started with; the debug file still requires restart.
	// The warning goes to the console, not the logger: it must be visible whatever level is stored
	// (a stored error/fatal would filter the very warning that explains why LOG_LEVEL is ignored).
	const logLevelOverride = logLevelOverrideMessage(explicitLogLevel, serverConfig.logs.level);
	if (logLevelOverride) console.warn(logLevelOverride);
	setLogLevel(serverConfig.logs.level);

	// A typo in an allowed-origin entry would otherwise fail silently at CORS time.
	const unusableOrigins = serverConfig.network.allowedOrigins.filter((origin) => !isUsableOriginEntry(origin));
	if (unusableOrigins.length > 0) logger.warn("Ignoring unusable allowed-origin entries", { entries: unusableOrigins });

	// A failed seed only means no default policies yet: the server must still boot.
	await profilePoliciesService
		.seedDefaults()
		.catch((error: unknown) => logger.warn("Default profile policies were not created", { error }));
}

async function checkDependencies(ffmpegProbe: Promise<FfmpegCapabilities>): Promise<void> {
	logger.info("Checking FFmpeg and FFprobe dependencies...");
	const ffMpegAvailable = assertFFMpegAvailable();
	// The first-run status only reads database rows, so start it now and let it
	// overlap any capability probing still in flight. A probe failure still
	// surfaces first, exactly as when the status was read after the probe.
	const setupStatusPromise = firstRunSetupService.getStatus();
	// When the probe fails first, this promise is never awaited — attach a
	// handler now so its rejection cannot go unhandled in that case. The
	// await below still receives it when the probe succeeded.
	detachCatching(setupStatusPromise);
	const ffMpegCapabilities = await ffmpegProbe;
	const ffProbeAvailable = assertFFProbeAvailable();
	logger.info("FFmpeg dependencies available", {
		ffMpeg: ffMpegAvailable,
		ffProbe: ffProbeAvailable,
		ffMpegVersion: ffMpegCapabilities.version,
		missingAudioFilters: missingAudioFilters(),
	});

	const ffMpegMajor = parseMajorVersion(ffMpegCapabilities.version);
	if (ffMpegMajor !== null && ffMpegMajor < RECOMMENDED_FFMPEG_MAJOR) {
		logger.warn(
			`FFmpeg ${ffMpegCapabilities.version} is older than the recommended ${RECOMMENDED_FFMPEG_MAJOR}.x — HDR tone mapping and newer encoders may be unavailable`,
		);
	}

	const setupStatus = await setupStatusPromise;
	if (setupStatus.required && !setupStatus.tokenRequired && isExposedBindHost(serverConfig.network.host)) {
		logger.warn(
			`First-run setup is still pending and the server is bound to ${serverConfig.network.host} without a setup token — it can then only be completed from this machine (loopback). Set SETUP_TOKEN_ENABLED=true before exposing it.`,
		);
	}

	warnOnInsecureSessionCookies();
	warnOnLoginAccountOverride();
	warnOnContractMismatch();
}

/** The env override is a load-test hatch; outside the setting's range it silently changes production behavior. */
function warnOnLoginAccountOverride(): void {
	const warning = loginAccountOverrideWarning(env.REELVAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS);
	if (warning) logger.warn(warning);
}

/** Logs a Secure-cookie configuration that cannot do what the deployment needs. Boot continues; the line names the fix. */
function warnOnInsecureSessionCookies(): void {
	if (
		!secureCookiesWarningNeeded({
			publicUrl: env.APP_PUBLIC_URL,
			appSecure: env.APP_SECURE,
			trustedProxyCount: serverConfig.network.trustedProxyCount,
		})
	) {
		return;
	}

	switch (env.APP_SECURE) {
		case "false":
			logger.warn("APP_SECURE=false disables Secure cookies and HSTS even over HTTPS — remove it and let the request scheme decide");
			return;
		case "true":
			logger.warn(
				"APP_SECURE=true only forces Secure cookies while the request scheme is unknown; plain HTTP clients get non-Secure cookies. Prefer APP_TRUSTED_PROXY_COUNT so the scheme decides",
			);
			return;
		case undefined:
			logger.warn(
				"APP_PUBLIC_URL is https but session cookies would be issued without Secure — set APP_TRUSTED_PROXY_COUNT to the number of TLS proxies in front of the server, or set APP_SECURE=true",
			);
	}
}

/** Logs a web UI whose API contract differs from this server's. Boot continues; the line says which side to update. */
function warnOnContractMismatch(): void {
	const warning = contractMismatchWarning(API_CONTRACT_VERSION, resolveWebApiContractVersion());
	if (warning) logger.warn(warning.message, warning.params);
}

/**
 * Hands every supervisor and worker the callbacks it reports through. Runs before plugins and workers start,
 * so the first worker poll already sees the streams, the rescue state and the running counts.
 */
function registerRuntimeProviders(): void {
	// Recognition reads provider tags from the live registry, so a plugin provider is matched by name too.
	registerProviderIdSource(() => providerService.getAll().map((provider) => provider.id));

	// Streaming lifecycle callbacks must be configured before any session can start.
	registerStreamingLifecycle();

	// Sockets stay open for hours; the realtime service re-asks this about each account while they do.
	realtimeService.registerConnectionAuthorizer(authorizeRealtimeConnection);

	// Admin stats aggregate catalog tables. The catalog write path only knows the
	// extension seam, so it cannot import the admin service that owns the cache.
	registerCatalogWriteInvalidation(() => adminService.invalidateStatsCache());

	logger.info("Initializing resource allocator...");
	resourceAllocator.registerActiveStreamsProvider(() => streamingManager.getActiveSessions());
	resourceAllocator.registerActiveWorkersProvider(() => workerService.pool.getRunningCounts());
	// Downloads yield to playback: their concurrency is the software-encode budget
	// streams are not using, and only the streaming runtime counts those.
	systemResourcesService.registerActiveSoftwareStreamsProvider(() => streamingManager.countSoftwareVideoTranscodes());
	// Resource alerts and rescue state are admin-panel material — keep them off non-admin sockets.
	resourceAllocator.registerAlertListener(async (alert) => {
		adminFailureNotificationService.notifyResourceAlert(alert.code, alert.params ?? {});
		await realtimeService.sendToAdmins("system.resource_alert", alert);
	});

	// Server rescue escalation requeues the running background tasks; playback workers are protected.
	serverRescueService.registerActions({ cancelBackgroundTasks: () => workerService.requeueBackgroundTasks() });
	serverRescueService.registerPressureProvider(() => resourceAllocator.getCurrentSnapshot()?.pressure ?? "low");
	serverRescueService.registerSpeedFactorProvider(() => systemResourcesService.getSpeedFactor());
	serverRescueService.registerStateListener(async (state) => await realtimeService.sendToAdmins("system.rescue_state", state));
}

/** Starts plugins, the supervisors, workers, download sweeps and the library watchers. Workers start after every provider. */
async function startServices(): Promise<void> {
	logger.info("Loading plugins...");
	// A plugin channel that stops delivering tells the administrators once, with its error.
	onNotificationChannelFailure((failure) => detach(reportChannelFailureToAdministrators(failure)));
	// awaits: sequential — plugins load before the supervisors start, the order boot has always used
	await pluginManager.loadPlugins();
	await resourceAllocator.initialize();
	// Arm the server rescue monitor (event-loop lag + system pressure watchdog)
	serverRescueService.init();
	// Logs the stack that held the JavaScript thread whenever a freeze of half a second or more happens
	eventLoopBlockerService.init();

	// Videos that share a sidecar folder used to share one manifest; each gets its own before workers can write new ones.
	try {
		const upgrade = await upgradeTrickplayManifests();
		if (upgrade.written > 0 || upgrade.skipped > 0) logger.info("Upgraded trickplay manifests", { ...upgrade });
	} catch (error) {
		logger.warn("Trickplay manifest upgrade failed", { error });
	}

	logger.info("Loading queue service...");
	const builtInWorkers = await loadBuiltInWorkers();
	await workerService.initialize(builtInWorkers);

	downloadsService.start();
	// Durable notification deliveries drain from the outbox table, including rows a previous run left pending.
	notificationsService.startNotificationDeliveries();
	// Downloads interrupted by a crash would otherwise pin their profile's only
	// active-download slot forever; re-check and re-enqueue them.
	try {
		const requeuedDownloads = await downloadsService.reconcileOnStartup();
		if (requeuedDownloads > 0) logger.info("Reconciled interrupted downloads", { requeued: requeuedDownloads });
	} catch (error) {
		logger.warn("Download reconciliation failed", { error });
	}

	registerLibraryWatchers();

	// Fire-and-forget: a slow or unreachable GitHub must never delay boot.
	scheduleStartupUpdateCheck();
}

async function setupServer(): Promise<void> {
	try {
		// Refuse a second instance before anything touches the database or the
		// log files: a taken port is only discovered at listen, long after the
		// migrations have run. A lock left by a crashed process is taken over.
		acquireInstanceLock(INSTANCE_LOCK_PATH);
		// awaits: sequential — each step needs the state the one before it sets up,
		// except the capability probe below, which needs only the loaded settings
		// and is awaited in checkDependencies.
		const restoreMarker = await prepareDatabaseStorage();
		await loadRuntimeSettings();
		// Probing needs only initialized settings (ffmpeg.path and hwaccel resolve
		// through the settings store), so start it here and overlap it with
		// runtime-storage cleanup and database-state preparation. The await stays
		// in checkDependencies, so a probe failure still surfaces in that phase;
		// the probe's log lines may now appear before the dependency-check lines.
		const ffmpegProbe = initializeFfmpegCapabilities();
		// The probe may settle long before checkDependencies awaits it; attach
		// a handler now so an early rejection cannot go unhandled while the
		// steps in between run. The await there still receives it.
		detachCatching(ffmpegProbe);
		// awaits: sequential — storage cleanup and database state prepare what
		// checkDependencies reads; the probe started above overlaps both.
		await prepareRuntimeStorage();
		await prepareDatabaseState(restoreMarker);
		await checkDependencies(ffmpegProbe);
		registerRuntimeProviders();
		await startServices();
	} catch (error) {
		logger.error("Failed to start server", error);
		await flushLogsBounded();
		process.exit(1);
	}
}
await setupServer();

const app = createHttpApp();

/**
 * The order matters: intake stops first, background work next, queues and
 * streams after that, and the database closes last, once nothing writes to it.
 */
const shutdownSteps: ShutdownStep[] = [
	// Tell systemd first: the watchdog window must stop before the slower steps,
	// otherwise a normal restart could look like a hung process and be killed.
	{
		name: "systemd-watchdog",
		message: "Notifying systemd...",
		run: () => systemdWatchdogService.stop(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
	},
	// Streaming before realtime: releasing sessions emits session-ended frames and
	// plugin events. Telling sockets to go away first made every session log a
	// spurious failure against an already-shutdown realtime service.
	{
		name: "streaming",
		message: "Closing streaming sessions...",
		run: () => streamingManager.shutdown(),
		timeoutMs: SHUTDOWN_STREAMING_STEP_MS,
	},
	// Heartbeat positions are coalesced in memory, so the last one of a session
	// exists only here until this step writes it. It runs before the database
	// closes and after streaming, whose session-end events flush their own.
	{
		name: "playback-progress",
		message: "Flushing playback progress...",
		run: () => heartbeatService.shutdown(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
		awaitSettleOnTimeout: true,
	},
	// Notification deliveries are durable outbox rows: stopping the poller and waiting for the drain in
	// flight is enough — rows not yet sent stay pending and drain on the next start, so there is no
	// shutdown flush. Runs while realtime, plugins and the database are still open.
	{
		name: "notification-deliveries",
		message: "Stopping notification deliveries...",
		run: () => notificationsService.stopNotificationDeliveries(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
		awaitSettleOnTimeout: true,
	},
	// Realtime next: app.stop() waits for open sockets to drain, and a connected
	// events WebSocket never closes on its own — stopping the server before telling
	// clients to go away deadlocked shutdown until the timeout.
	{
		name: "realtime",
		message: "Closing realtime connections...",
		run: () => realtimeService.shutdown(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
	},
	// Discovery stops before HTTP: a phone that still gets an answer would then be sent to a server that no longer accepts connections.
	{
		name: "discovery",
		message: "Stopping LAN discovery...",
		run: () => discoveryService.stop(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
	},
	{
		name: "http",
		message: "Stopping server...",
		run: () => app.stop(),
		timeoutMs: SHUTDOWN_HTTP_STEP_MS,
		// A playlist request may legitimately outlive the budget; close the
		// remaining sockets abruptly instead of skipping every later step.
		onTimeout: () => app.stop(true),
	},
	// These four only stop their own timers and watchers — the allocator also
	// flushes one metrics row from its stored snapshot, still before the
	// database closes — and none of them observes another, so they run
	// together. The block detector stays sequential after them so it still
	// observes this group before it stops.
	{
		name: "library-watchers",
		message: "Stopping library watchers...",
		run: () => libraryWatcherService.shutdown(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
		concurrent: true,
	},
	{
		name: "resource-allocator",
		message: "Shutting down resource allocator...",
		run: () => resourceAllocator.shutdown(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
		concurrent: true,
	},
	{
		name: "system-resources",
		message: "Stopping the event-loop probe...",
		run: () => systemResourcesService.shutdown(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
		concurrent: true,
	},
	{
		name: "server-rescue",
		message: "Stopping server rescue monitor...",
		run: () => serverRescueService.shutdown(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
		concurrent: true,
	},
	{
		name: "event-loop-blocker",
		message: "Stopping the event-loop block detector...",
		run: () => eventLoopBlockerService.shutdown(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
	},
	{
		name: "workers",
		message: "Shutting down queue system...",
		run: () => workerService.shutdown(),
		timeoutMs: SHUTDOWN_WORKERS_STEP_MS,
		awaitSettleOnTimeout: true,
	},
	// The pooled XML parse workers are unref'd while idle, so this only has to
	// reject parses still pending once every job that could start one has stopped.
	{
		name: "xml-parse-pool",
		message: "Terminating XML parse workers...",
		run: () => terminateXmlParsePool(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
	},
	// Ingest completions queue sidecar artwork in a short batch; flush it after
	// the workers stop, before the process can exit with files still queued.
	{
		name: "sidecar-artwork",
		message: "Flushing sidecar artwork...",
		run: async () => {
			const { flushSidecarArtworkBatch } = await import("./workers/definitions/media/media-file-ingest/dependencies.utils");
			await flushSidecarArtworkBatch();
		},
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
		awaitSettleOnTimeout: true,
	},
	// Retention sweeps query the database, so they stop before it closes.
	{
		name: "download-sweeps",
		message: "Stopping download retention sweeps...",
		run: () => downloadsService.shutdown(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
		awaitSettleOnTimeout: true,
	},
	{
		name: "ffmpeg",
		message: "Terminating FFmpeg processes...",
		run: () => ffMpegService.killAll(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
	},
	// Plugins get their onDisable/onUnload/dispose while the database is still open.
	{
		name: "plugins",
		message: "Unloading plugins...",
		run: () => pluginManager.shutdown(),
		timeoutMs: SHUTDOWN_PLUGINS_STEP_MS,
		awaitSettleOnTimeout: true,
	},
	// Idle bulk-download sockets self-expire within 30 s; close drops them now
	// that HTTP and workers have stopped, so no download is in flight.
	{
		name: "bulk-download-pool",
		message: "Closing bulk download connections...",
		run: () => closeBulkDownloadFetchSession(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
	},
	// Sidecar rewrites are keyed in memory: a queued one would be lost when the
	// process exits. Last writer before the database closes, and after plugins,
	// whose teardown can still write metadata through the same services. Kept on
	// one line: this file is at its enforced line limit (default 5 s step budget).
	{ name: "sidecar-sync", message: "Draining sidecar syncs...", run: () => sidecarSyncService.drain(), awaitSettleOnTimeout: true },
	{
		name: "database",
		message: "Closing database...",
		run: () => databaseFactory.shutdown(),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
	},
	// Released last: the lock stays held across the whole shutdown so a
	// replacement instance cannot start (and touch the database) while this
	// one is still closing. A crash skips this step; the stale pid is then
	// taken over by the next start.
	{
		name: "instance-lock",
		message: "Releasing instance lock...",
		run: () => releaseInstanceLock(INSTANCE_LOCK_PATH),
		timeoutMs: SHUTDOWN_FAST_STEP_MS,
	},
];

// Setup graceful shutdown
const shutdownHandler = new Shutdown(shutdownSteps, { logFlushBudgetMs: SHUTDOWN_LOG_FLUSH_MS });
setActiveShutdown(shutdownHandler);
shutdownHandler.init();

// Start the server
try {
	app.listen(
		{
			port: env.APP_PORT,
			hostname: serverConfig.network.host,
			maxRequestBodySize: Math.max(MAX_REQUEST_BODY_BYTES, MAX_BACKUP_UPLOAD_TRANSPORT_BYTES),
			// Modest global idle timeout so idle keep-alive sockets are reclaimed
			// promptly. The playlist endpoint legitimately blocks server-side for
			// up to ~60s on slow storage while ffmpeg produces the first manifest;
			// it raises its request to Bun's maximum and restores this value before
			// returning, so the raise does not leak into the keep-alive idle period.
			idleTimeout: serverConfig.network.idleTimeoutSeconds, // seconds
		},
		() => {
			logger.info("Server started successfully", {
				port: env.APP_PORT,
				host: serverConfig.network.host,
				environment: env.NODE_ENV,
				database: serverConfig.paths.sqlite,
			});
			// READY and the periodic heartbeat must come from this event loop. A
			// blocked loop stops both, and systemd restarts the unit.
			systemdWatchdogService.start();
			// Only after the HTTP listener is up: a probe answered before then would send the phone to a dead address.
			// The scheduler's first pass is post-listen background work too, so both start detached.
			detach(Promise.all([discoveryService.start(), workerService.scheduler.startAfterListen()]));
		},
	);
} catch (error) {
	// A taken port is the most common first-run failure — say how to fix it instead of dumping a stack.
	if (isAddressInUse(error)) {
		logger.fatal(
			`Port ${env.APP_PORT} is already in use on ${serverConfig.network.host}. Stop the other process or set APP_PORT to a free port.`,
		);
		await flushLogsBounded();
		process.exit(1);
	}

	throw error;
}

/** Bun reports a taken port as `EADDRINUSE` on the error or in its message. */
function isAddressInUse(error: unknown): boolean {
	if (!(error instanceof Error)) return false;

	return Reflect.get(error, "code") === "EADDRINUSE" || error.message.includes("EADDRINUSE") || error.message.includes("in use");
}

function isExposedBindHost(host: string): boolean {
	// Any non-loopback bind accepts connections from other machines: a wildcard,
	// a concrete LAN address, or a hostname. The old wildcard-only set missed
	// `APP_HOST=192.168.x` and named hosts.
	return !isLoopbackHost(host);
}

/** Unknown version strings return null — a warning would be noise. */
function parseMajorVersion(version: string): number | null {
	const match = FFMPEG_MAJOR_VERSION_REGEX.exec(version);
	if (!match?.[1]) return null;

	return Number.parseInt(match[1], 10);
}
