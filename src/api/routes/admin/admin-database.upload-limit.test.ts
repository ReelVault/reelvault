import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { serverConfig } from "@/config/server/server.config";
import { DATABASE_BACKUP_UPLOAD_MAX_SIZE, IMAGE_UPLOAD_MAX_SIZE } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTreeSync } from "@/utils/directory.utils";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { adminDatabaseRoutes } from "./admin-database.routes";

const TRANSPORT_CEILING_BYTES = 50 * 1024 * 1024;
const OVER_LIMIT_BYTES = 51 * 1024 * 1024;
const SIZE_UNIT = /^(\d+)([km])$/;

/** Reads the declared Elysia size string the same way the server's own byte units do, from literals. */
function declaredBytes(limit: string): number {
	const match = SIZE_UNIT.exec(limit);
	if (!match) throw new Error(`Unexpected upload limit: ${limit}`);

	return Number(match[1]) * (match[2] === "k" ? 1024 : 1024 * 1024);
}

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
	const user = {
		id: "admin-1",
		name: "admin-1",
		email: "admin-1@example.com",
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		role: "admin",
		banned: false,
	};
	stubs.push(stubMethod(auth.api, "getSession", async () => ({ user, session: { id: "session-1" } })));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.setRuntimeValue("paths.backups", originalBackupsDir);
	systemSettingsStore.setRuntimeValue("system.database.backupUploadEnabled", false);
	removeTreeSync(backupsDir);
});

test("advertised upload ceilings stay at the 50 MiB the transport accepts", () => {
	expect(declaredBytes(IMAGE_UPLOAD_MAX_SIZE)).toBe(TRANSPORT_CEILING_BYTES);
	expect(declaredBytes(DATABASE_BACKUP_UPLOAD_MAX_SIZE)).toBe(TRANSPORT_CEILING_BYTES);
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
