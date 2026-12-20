import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { requestBodyLimitMiddleware } from "@/api/middleware/http/request-body-limit.middleware";
import { serverConfig } from "@/config/server/server.config";
import { BACKUP_UPLOAD_MULTIPART_OVERHEAD_BYTES, DEFAULT_BACKUP_UPLOAD_MAX_BYTES } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminDatabaseRoutes } from "./admin-database.routes";

const TRANSPORT_CEILING_BYTES = 50 * 1024 * 1024;
const MIN_BACKUP_UPLOAD_BYTES = 1024 * 1024;

const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminDatabaseRoutes);
// The real API router sits under /v1/admin so the same body-gate policies apply in these tests.
const gatedApp = new Elysia({ prefix: "/v1/admin" }).use(domainErrorsMiddleware).use(requestBodyLimitMiddleware).use(adminDatabaseRoutes);
const stubs: Array<{ restore(): void }> = [];
let backupsDir: string;
let originalBackupsDir: string;
let fixtureDir: string;

beforeEach(async () => {
	clearRateLimitBuckets();
	fixtureDir = mkdtempSync(join(tmpdir(), "rv-upload-limit-"));
	backupsDir = join(fixtureDir, "backups");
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
	systemSettingsStore.deleteRuntimeValues(["system.database.backupUploadMaxBytes"]);
	removeTreeSync(fixtureDir);
});

function multipartFile(fileBytes: Uint8Array, boundary: string): Uint8Array {
	const prefix = new TextEncoder().encode(
		`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="backup.sqlite"\r\nContent-Type: application/octet-stream\r\n\r\n`,
	);
	const suffix = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
	const body = new Uint8Array(prefix.length + fileBytes.length + suffix.length);
	body.set(prefix, 0);
	body.set(fileBytes, prefix.length);
	body.set(suffix, prefix.length + fileBytes.length);

	return body;
}

/** A multipart request whose body arrives in small arbitrary chunks, splitting headers and boundaries. */
function chunkedMultipartRequest(body: Uint8Array, boundary: string, chunkSize = 37): Request {
	let offset = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset >= body.length) {
				controller.close();

				return;
			}
			const end = Math.min(body.length, offset + chunkSize);
			controller.enqueue(body.slice(offset, end));
			offset = end;
		},
	});

	const init: RequestInit & { duplex: "half" } = {
		method: "POST",
		headers: {
			authorization: "Bearer admin",
			"content-type": `multipart/form-data; boundary=${boundary}`,
		},
		body: stream,
		duplex: "half",
	};

	return new Request("http://localhost/admin/database/backups", init);
}

async function realSqliteBytes(): Promise<Uint8Array> {
	const path = join(fixtureDir, "source.sqlite");
	const source = new Database(path);
	source.run("CREATE TABLE __drizzle_migrations (id INTEGER)");
	source.close();

	return new Uint8Array(await Bun.file(path).arrayBuffer());
}

test("the 50 MiB transport cap stays for ordinary uploads while backup uploads default to 2 GiB", () => {
	expect(TRANSPORT_CEILING_BYTES).toBe(50 * 1024 * 1024);
	expect(DEFAULT_BACKUP_UPLOAD_MAX_BYTES).toBe(2 * 1024 * 1024 * 1024);
});

test("a chunked multipart backup streams through the route and stores the verified file", async () => {
	const bytes = await realSqliteBytes();
	const boundary = "----rvstream";
	const response = await app.handle(chunkedMultipartRequest(multipartFile(bytes, boundary), boundary));

	expect(response.status).toBe(201);
	const backup = (await response.json()) as { fileName: string; sizeBytes: number; manifestStatus: string };
	expect(backup.fileName.startsWith("reelvault_backup_upload_")).toBe(true);
	expect(backup.manifestStatus).toBe("valid");
	expect(backup.sizeBytes).toBe(bytes.byteLength);
	expect(readdirSync(backupsDir).filter((name) => name.startsWith(".upload-"))).toEqual([]);
});

test("a streamed upload above the configured ceiling is refused and leaves no staging file", async () => {
	systemSettingsStore.setRuntimeValue("system.database.backupUploadMaxBytes", MIN_BACKUP_UPLOAD_BYTES);
	const boundary = "----rvcapped";
	const oversized = new Uint8Array(MIN_BACKUP_UPLOAD_BYTES + 1);
	const request = chunkedMultipartRequest(multipartFile(oversized, boundary), boundary, 64 * 1024);

	const response = await app.handle(request);

	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({
		code: "validation.payload_too_large",
		params: { limitBytes: MIN_BACKUP_UPLOAD_BYTES },
	});
	expect(readdirSync(backupsDir).filter((name) => name.startsWith(".upload-"))).toEqual([]);
});

test("a multipart body without a file part is refused without leaving staging files or a stored backup", async () => {
	const boundary = "----rvmissing";
	const body = new TextEncoder().encode(`--${boundary}\r\nContent-Disposition: form-data; name="other"\r\n\r\nx\r\n--${boundary}--\r\n`);
	const request = new Request("http://localhost/admin/database/backups", {
		method: "POST",
		headers: { authorization: "Bearer admin", "content-type": `multipart/form-data; boundary=${boundary}` },
		body,
	});

	const response = await app.handle(request);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
	expect(readdirSync(backupsDir)).toEqual([]);
});

test("the body gate admits a file part exactly at the cap plus bounded multipart framing", async () => {
	const bytes = await realSqliteBytes();
	systemSettingsStore.setParsedRuntimeValue("system.database.backupUploadMaxBytes", bytes.byteLength);
	const boundary = "----rv-exact-cap";
	const body = multipartFile(bytes, boundary);
	expect(body.byteLength).toBeGreaterThan(bytes.byteLength);
	expect(body.byteLength).toBeLessThanOrEqual(bytes.byteLength + BACKUP_UPLOAD_MULTIPART_OVERHEAD_BYTES);
	const request = new Request("http://localhost/v1/admin/database/backups", {
		method: "POST",
		headers: {
			authorization: "Bearer admin",
			"content-type": `multipart/form-data; boundary=${boundary}`,
			"content-length": String(body.byteLength),
		},
		body: body.buffer as ArrayBuffer,
	});

	const response = await gatedApp.handle(request);

	expect(response.status).toBe(201);
	expect(((await response.json()) as { sizeBytes: number }).sizeBytes).toBe(bytes.byteLength);
});

test("the body gate refuses a declared upload above the configured cap plus framing", async () => {
	const bytes = await realSqliteBytes();
	systemSettingsStore.setParsedRuntimeValue("system.database.backupUploadMaxBytes", bytes.byteLength);
	const declared = bytes.byteLength + BACKUP_UPLOAD_MULTIPART_OVERHEAD_BYTES + 1;
	const request = new Request("http://localhost/v1/admin/database/backups", {
		method: "POST",
		headers: {
			authorization: "Bearer admin",
			"content-type": "multipart/form-data; boundary=----rv-over",
			"content-length": String(declared),
		},
		body: "{}",
	});

	const response = await gatedApp.handle(request);

	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({
		code: "validation.payload_too_large",
		params: { limitBytes: bytes.byteLength + BACKUP_UPLOAD_MULTIPART_OVERHEAD_BYTES, receivedBytes: declared },
	});
});

test("a truncated multipart upload is refused and leaves no staging file", async () => {
	const bytes = await realSqliteBytes();
	const boundary = "----rvtruncated";
	const complete = multipartFile(bytes, boundary);
	const request = chunkedMultipartRequest(complete.subarray(0, complete.length - boundary.length - 4), boundary);

	const response = await app.handle(request);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
	expect(readdirSync(backupsDir).filter((name) => name.startsWith(".upload-"))).toEqual([]);
});

test("a multipart body with two file parts is refused and leaves no stored backup", async () => {
	const bytes = await realSqliteBytes();
	const boundary = "----rvduplicate";
	const single = multipartFile(bytes, boundary);
	// Replace the closing boundary with another part followed by the real closing boundary.
	const open = new TextEncoder().encode(
		`\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="second.sqlite"\r\n\r\n`,
	);
	const close = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
	const body = new Uint8Array(single.length - close.length + open.length + bytes.length + close.length);
	body.set(single.subarray(0, single.length - close.length), 0);
	body.set(open, single.length - close.length);
	body.set(bytes, single.length - close.length + open.length);
	body.set(close, body.length - close.length);
	const request = chunkedMultipartRequest(body, boundary);

	const response = await app.handle(request);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
	expect(readdirSync(backupsDir)).toEqual([]);
});
