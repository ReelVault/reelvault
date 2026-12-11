import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { serverConfig } from "@/config/server/server.config";
import { MAX_REQUEST_BODY_BYTES } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminDatabaseRoutes } from "./admin-database.routes";

const TRANSPORT_CEILING_BYTES = 50 * 1024 * 1024;
const OVER_LIMIT_BYTES = 51 * 1024 * 1024;

/** A multipart body whose declared file size is large without allocating a large buffer. */
class OverLimitFormData extends FormData {
	override forEach(callback: (value: FormDataEntryValue, key: string, parent: FormData) => void): void {
		const file = new File(["small"], "backup.sqlite");
		Object.defineProperty(file, "size", { value: OVER_LIMIT_BYTES, configurable: true });
		callback(file, "file", this);
	}
}

/** Gives the real route a real multipart request while keeping the upload tiny. */
class OverLimitUploadRequest extends Request {
	override formData(): Promise<FormData> {
		return Promise.resolve(new OverLimitFormData());
	}
}

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminDatabaseRoutes);
const stubs: Array<{ restore(): void }> = [];
let backupsDir: string;
let originalBackupsDir: string;

beforeEach(async () => {
	backupsDir = mkdtempSync(join(tmpdir(), "rv-upload-limit-"));
	originalBackupsDir = serverConfig.paths.backups;
	systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
	systemSettingsStore.setRuntimeValue("system.database.backupUploadEnabled", true);
	await db.client().insert(schema.users).values({
		id: "admin-1",
		name: "admin-1",
		email: "admin-1@example.com",
		emailVerified: true,
		role: "admin",
	});
	stubs.push(stubSignedInSession("admin-1", "admin"));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.setRuntimeValue("paths.backups", originalBackupsDir);
	systemSettingsStore.setRuntimeValue("system.database.backupUploadEnabled", false);
	removeTreeSync(backupsDir);
});

test("advertised upload ceilings stay at the 50 MiB the transport accepts", () => {
	expect(MAX_REQUEST_BODY_BYTES).toBe(TRANSPORT_CEILING_BYTES);
});

test("an over-limit backup upload is refused with the validation code before it reaches the handler", async () => {
	const request = new OverLimitUploadRequest("http://localhost/admin/database/backups/upload", {
		method: "POST",
		headers: { authorization: "Bearer admin", "content-type": "multipart/form-data; boundary=----rvtest" },
		body: "--rvtest--",
	});

	const response = await app.handle(request);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
	expect(readdirSync(backupsDir)).toEqual([]);
});
