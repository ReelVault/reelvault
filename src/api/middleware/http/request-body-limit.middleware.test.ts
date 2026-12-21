import { afterEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { DEFAULT_BACKUP_UPLOAD_MAX_BYTES, MARKER_IMPORT_MAX_BYTES, MULTIPART_FORM_OVERHEAD_BYTES } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";

import { requestBodyLimitFor, requestBodyLimitMiddleware } from "./request-body-limit.middleware";

const DEFAULT_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
const UPLOAD_BODY_LIMIT_BYTES = 50 * 1024 * 1024;
const BACKUP_UPLOAD_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
const METADATA_IMAGE_UPLOAD_LIMIT_BYTES = 20 * 1024 * 1024;

afterEach(() => {
	systemSettingsStore.deleteRuntimeValues(["system.database.backupUploadMaxBytes", "images.maxUploadBytes"]);
});

function createHarness() {
	let loginCalls = 0;
	let uploadCalls = 0;
	let iconCalls = 0;
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(requestBodyLimitMiddleware)
		.post("/v1/auth/login", () => {
			loginCalls += 1;

			return { ok: true };
		})
		.post("/v1/admin/plugins/uploads/validate", () => {
			uploadCalls += 1;

			return { ok: true };
		})
		.put("/v1/libraries/:libraryId/icon", () => {
			iconCalls += 1;

			return { ok: true };
		});

	return { app, loginCalls: () => loginCalls, uploadCalls: () => uploadCalls, iconCalls: () => iconCalls };
}

function declaredBodyRequest(path: string, contentLength: number): Request {
	return new Request(`http://localhost${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", "content-length": String(contentLength) },
		body: "{}",
	});
}

test("an oversized declared body is refused with the problem envelope before the handler runs", async () => {
	const harness = createHarness();
	const receivedBytes = DEFAULT_BODY_LIMIT_BYTES + 1;

	const response = await harness.app.handle(declaredBodyRequest("/v1/auth/login", receivedBytes));

	expect(response.status).toBe(413);
	expect(response.headers.get("content-type")).toBe("application/problem+json");
	expect(await response.json()).toMatchObject({
		statusCode: 413,
		code: "validation.payload_too_large",
		params: { limitBytes: DEFAULT_BODY_LIMIT_BYTES, receivedBytes },
	});
	expect(harness.loginCalls()).toBe(0);
});

test("an unrepresentable declared length is still refused before the handler runs", async () => {
	const harness = createHarness();
	const receivedBytes = Number.MAX_SAFE_INTEGER + 1;

	const response = await harness.app.handle(declaredBodyRequest("/v1/auth/login", receivedBytes));

	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({
		statusCode: 413,
		code: "validation.payload_too_large",
		params: { limitBytes: DEFAULT_BODY_LIMIT_BYTES },
	});
	expect(harness.loginCalls()).toBe(0);
});

test("an upload route accepts a file at its cap plus multipart framing", async () => {
	const harness = createHarness();
	const limitBytes = UPLOAD_BODY_LIMIT_BYTES + MULTIPART_FORM_OVERHEAD_BYTES;

	const response = await harness.app.handle(declaredBodyRequest("/v1/admin/plugins/uploads/validate", limitBytes));

	expect(response.status).toBe(200);
	expect(harness.uploadCalls()).toBe(1);
});

test("an upload route refuses a declared body above its own cap", async () => {
	const harness = createHarness();
	const limitBytes = UPLOAD_BODY_LIMIT_BYTES + MULTIPART_FORM_OVERHEAD_BYTES;

	const response = await harness.app.handle(declaredBodyRequest("/v1/admin/plugins/uploads/validate", limitBytes + 1));

	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({
		statusCode: 413,
		code: "validation.payload_too_large",
		params: { limitBytes, receivedBytes: limitBytes + 1 },
	});
	expect(harness.uploadCalls()).toBe(0);
});

test("a body-bearing request without Content-Length is refused before the handler runs", async () => {
	const harness = createHarness();
	const request = new Request("http://localhost/v1/auth/login", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ padding: "x".repeat(DEFAULT_BODY_LIMIT_BYTES + 1) }),
	});
	expect(request.headers.get("content-length")).toBeNull();

	const response = await harness.app.handle(request);

	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({ code: "validation.payload_length_required" });
	expect(harness.loginCalls()).toBe(0);
});

test("a body-bearing request with a non-numeric Content-Length is refused before the handler runs", async () => {
	const harness = createHarness();
	const request = new Request("http://localhost/v1/auth/login", {
		method: "POST",
		headers: { "content-type": "application/json", "content-length": "-1" },
		body: "{}",
	});

	const response = await harness.app.handle(request);

	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({ code: "validation.payload_length_required" });
	expect(harness.loginCalls()).toBe(0);
});

test("the path policy uses exact routes, not substrings", () => {
	expect(requestBodyLimitFor("POST", "/v1/admin/plugins/uploads/validate")).toBe(UPLOAD_BODY_LIMIT_BYTES + MULTIPART_FORM_OVERHEAD_BYTES);
	expect(requestBodyLimitFor("POST", "/v1/metadata/m1/images/upload")).toBe(
		METADATA_IMAGE_UPLOAD_LIMIT_BYTES + MULTIPART_FORM_OVERHEAD_BYTES,
	);
	expect(requestBodyLimitFor("POST", "/v1/subtitles/upload")).toBe(1024 * 1024 + MULTIPART_FORM_OVERHEAD_BYTES);
	expect(requestBodyLimitFor("POST", "/v1/auth/login")).toBe(DEFAULT_BODY_LIMIT_BYTES);
	expect(requestBodyLimitFor("POST", "/v1/admin/plugins/uploads/validate/extra")).toBe(DEFAULT_BODY_LIMIT_BYTES);
});

test("the 1.7 upload routes get the same limit as their t.File schema", () => {
	expect(requestBodyLimitFor("PUT", "/v1/metadata/m1/images/poster")).toBe(UPLOAD_BODY_LIMIT_BYTES + MULTIPART_FORM_OVERHEAD_BYTES);
	expect(requestBodyLimitFor("POST", "/v1/subtitles")).toBe(1024 * 1024 + MULTIPART_FORM_OVERHEAD_BYTES);
	// The JSON sibling of the same route is not an upload.
	expect(requestBodyLimitFor("GET", "/v1/admin/database/backups")).toBe(DEFAULT_BODY_LIMIT_BYTES);
	expect(requestBodyLimitFor("PUT", "/v1/metadata/m1/images/poster/extra")).toBe(DEFAULT_BODY_LIMIT_BYTES);
});

test("an avatar or library image upload gets the upload limit under its PUT route", () => {
	expect(requestBodyLimitFor("PUT", "/v1/me/profiles/p1/avatar")).toBe(2 * 1024 * 1024 + MULTIPART_FORM_OVERHEAD_BYTES);
	expect(requestBodyLimitFor("PUT", "/v1/libraries/lib-1/image")).toBe(UPLOAD_BODY_LIMIT_BYTES + MULTIPART_FORM_OVERHEAD_BYTES);
	expect(requestBodyLimitFor("POST", "/v1/me/profiles/p1/avatar")).toBe(DEFAULT_BODY_LIMIT_BYTES);
});

test("a library icon upload gets its 256 KiB limit under its PUT route", () => {
	expect(requestBodyLimitFor("PUT", "/v1/libraries/lib-1/icon")).toBe(256 * 1024 + MULTIPART_FORM_OVERHEAD_BYTES);
	expect(requestBodyLimitFor("POST", "/v1/libraries/lib-1/icon")).toBe(DEFAULT_BODY_LIMIT_BYTES);
	expect(requestBodyLimitFor("PUT", "/v1/libraries/lib-1/icon/extra")).toBe(DEFAULT_BODY_LIMIT_BYTES);
	expect(requestBodyLimitFor("POST", "/v1/markers/import")).toBe(MARKER_IMPORT_MAX_BYTES);
	expect(requestBodyLimitFor("POST", "/v1/markers/import/extra")).toBe(DEFAULT_BODY_LIMIT_BYTES);
});

test("a chunked library icon upload is refused with the envelope before the handler runs", async () => {
	const harness = createHarness();
	const request = new Request("http://localhost/v1/libraries/lib-1/icon", {
		method: "PUT",
		headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
		body: "{}",
	});

	const response = await harness.app.handle(request);

	// Without a declared length the cap cannot be checked before the body is
	// read, so the upload is refused instead of reaching Bun's plain-text 413.
	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({ code: "validation.payload_length_required" });
	expect(harness.iconCalls()).toBe(0);
});

test("a declared library icon upload above 256 KiB plus multipart framing is refused before the handler runs", async () => {
	const harness = createHarness();
	const limitBytes = 256 * 1024 + MULTIPART_FORM_OVERHEAD_BYTES;
	const receivedBytes = limitBytes + 1;
	const request = new Request("http://localhost/v1/libraries/lib-1/icon", {
		method: "PUT",
		headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(receivedBytes) },
		body: "{}",
	});

	const response = await harness.app.handle(request);

	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({
		statusCode: 413,
		code: "validation.payload_too_large",
		params: { limitBytes, receivedBytes },
	});
	expect(harness.iconCalls()).toBe(0);
});

test("a chunked body is refused on every route with the envelope, so the Bun backstop never answers", async () => {
	const harness = createHarness();
	const chunked = (path: string) =>
		new Request(`http://localhost${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
			body: "{}",
		});

	const ordinary = await harness.app.handle(chunked("/v1/auth/login"));
	const upload = await harness.app.handle(chunked("/v1/admin/plugins/uploads/validate"));

	expect(ordinary.status).toBe(413);
	expect(await ordinary.json()).toMatchObject({ code: "validation.payload_length_required" });
	expect(upload.status).toBe(413);
	expect(await upload.json()).toMatchObject({ code: "validation.payload_length_required" });
	expect(harness.loginCalls()).toBe(0);
	expect(harness.uploadCalls()).toBe(0);
});

test("the legacy artwork upload is capped by the image upload setting plus framing", () => {
	expect(requestBodyLimitFor("POST", "/v1/metadata/m1/images/upload")).toBe(
		METADATA_IMAGE_UPLOAD_LIMIT_BYTES + MULTIPART_FORM_OVERHEAD_BYTES,
	);

	systemSettingsStore.setRuntimeValue("images.maxUploadBytes", 5 * 1024 * 1024);
	expect(requestBodyLimitFor("POST", "/v1/metadata/m1/images/upload")).toBe(5 * 1024 * 1024 + MULTIPART_FORM_OVERHEAD_BYTES);
});

test("a backup upload admits the configurable backup ceiling plus multipart framing instead of the 50 MiB transport cap", () => {
	expect(DEFAULT_BACKUP_UPLOAD_MAX_BYTES).toBe(BACKUP_UPLOAD_LIMIT_BYTES);
	expect(requestBodyLimitFor("POST", "/v1/admin/database/backups")).toBe(BACKUP_UPLOAD_LIMIT_BYTES + MULTIPART_FORM_OVERHEAD_BYTES);
	expect(requestBodyLimitFor("POST", "/v1/admin/database/backups/upload")).toBe(BACKUP_UPLOAD_LIMIT_BYTES + MULTIPART_FORM_OVERHEAD_BYTES);

	systemSettingsStore.setRuntimeValue("system.database.backupUploadMaxBytes", 3 * 1024 * 1024 * 1024);
	expect(requestBodyLimitFor("POST", "/v1/admin/database/backups")).toBe(3 * 1024 * 1024 * 1024 + MULTIPART_FORM_OVERHEAD_BYTES);
});

test("a declared backup upload above the configured cap plus framing is refused before the handler runs", async () => {
	const harness = createHarness();
	const bodyLimit = BACKUP_UPLOAD_LIMIT_BYTES + MULTIPART_FORM_OVERHEAD_BYTES;
	const declared = bodyLimit + 1;
	const request = new Request("http://localhost/v1/admin/database/backups", {
		method: "POST",
		headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(declared) },
		body: "{}",
	});

	const response = await harness.app.handle(request);

	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({
		code: "validation.payload_too_large",
		params: { limitBytes: bodyLimit, receivedBytes: declared },
	});
});
