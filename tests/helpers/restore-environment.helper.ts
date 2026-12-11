import { afterAll, beforeAll } from "bun:test";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { mockModuleWithRealExports, restoreModuleMocks } from "./module-mock.helper";

/**
 * A restore spawns a detached swap helper and asks the process to restart; both
 * leave the test process. Every restore test mocks them the same way and needs
 * the same one-time migration, so the setup lives here instead of in each file.
 */
export function useRestoreEnvironment(): void {
	mockModuleWithRealExports("@/services/updates/install/restart.scheduler", { detachedSpawn: () => undefined });
	mockModuleWithRealExports("@/system/shutdown.service", { requestApplicationRestart: () => undefined });
	afterAll(() => restoreModuleMocks());
	beforeAll(() => databaseFactory.migrate());
}
