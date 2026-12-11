import { MINUTE } from "@/config/server/server.constants";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { detachCatching } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

/** A quick_check scans the whole database, so back-to-back admin polls share one result. */
const INTEGRITY_CACHE_TTL_MS = MINUTE;

interface IntegrityResult {
	ok: boolean;
	messages: string[];
}

interface CachedIntegrity extends IntegrityResult {
	checkedAt: string;
	checkedAtMs: number;
}

export interface IntegrityWithFreshness {
	value: IntegrityResult;
	checkedAt: string;
	stale: boolean;
}

class DatabaseMaintenanceService {
	readonly serviceName = "DatabaseMaintenanceService";
	readonly logger = createLogger("DatabaseMaintenanceService");

	private cachedIntegrity: CachedIntegrity | null = null;
	private integrityRefresh: Promise<void> | null = null;
	private integrityGeneration = 0;

	/** Runs SQLite's quick check; `ok` only when it reports nothing but the healthy answer. */
	async checkIntegrity(): Promise<IntegrityResult> {
		return await runSafely(this, "checkIntegrity", async () => (await this.integrityWithFreshness()).value);
	}

	/**
	 * The cached result plus when it was produced. An expired result is served
	 * immediately while one background check replaces it; never a second check
	 * per request. The caller exposes `checkedAt`/`stale` as response headers
	 * so the body keeps its published shape.
	 */
	async integrityWithFreshness(): Promise<IntegrityWithFreshness> {
		const cached = this.cachedIntegrity;
		if (cached && Date.now() - cached.checkedAtMs < INTEGRITY_CACHE_TTL_MS) {
			return { value: toResult(cached), checkedAt: cached.checkedAt, stale: false };
		}

		const refresh = this.startIntegrityRefresh();
		if (cached) {
			detachCatching(refresh, (error) => this.logger.warn("Background integrity refresh failed", { error }));

			return { value: toResult(cached), checkedAt: cached.checkedAt, stale: true };
		}

		await refresh;
		const fresh = this.cachedIntegrity;
		if (!fresh)
			throw new DomainError("internal", "Integrity refresh did not produce a result", {
				code: "database.integrity_refresh_failed",
			});

		return { value: toResult(fresh), checkedAt: fresh.checkedAt, stale: false };
	}

	/** Migration folders shipped with the server and how many the database has applied. */
	async getMigrationStatus() {
		return await runSafely(this, "getMigrationStatus", () => {
			const { tags, applied } = databaseMaintenanceRepository.getMigrationStatus();
			const appliedCount = Math.min(applied, tags.length);

			return {
				total: tags.length,
				applied: appliedCount,
				pending: tags.length - appliedCount,
				latest: appliedCount > 0 ? (tags[appliedCount - 1] ?? null) : null,
				migrations: tags.map((tag, index) => ({ tag, applied: index < appliedCount })),
			};
		});
	}

	async optimize(): Promise<{ success: true }> {
		return await runSafely(this, "optimize", async () => {
			await databaseMaintenanceRepository.optimizeFts();
			databaseMaintenanceRepository.optimize();
			this.logger.info("Database optimize finished");

			return { success: true as const };
		});
	}

	/** Call after a restore or migration changes the database underneath the cache. */
	invalidateIntegrityCache(): void {
		this.integrityGeneration++;
		this.cachedIntegrity = null;
		this.integrityRefresh = null;
	}

	/** The in-flight background check, so a test can await it without racing the refresh. */
	peekIntegrityRefresh(): Promise<void> | null {
		return this.integrityRefresh;
	}

	private startIntegrityRefresh(): Promise<void> {
		if (this.integrityRefresh) return this.integrityRefresh;

		const generation = this.integrityGeneration;
		const refresh = (async () => {
			try {
				const messages = await databaseMaintenanceRepository.quickCheck();
				if (generation !== this.integrityGeneration) return;

				const checkedAtMs = Date.now();
				this.cachedIntegrity = {
					ok: messages.length === 1 && messages[0] === "ok",
					messages,
					checkedAt: new Date(checkedAtMs).toISOString(),
					checkedAtMs,
				};
			} finally {
				this.integrityRefresh = null;
			}
		})();
		this.integrityRefresh = refresh;

		return refresh;
	}
}

function toResult(cached: CachedIntegrity): IntegrityResult {
	return { ok: cached.ok, messages: cached.messages };
}

export const databaseMaintenanceService = new DatabaseMaintenanceService();
