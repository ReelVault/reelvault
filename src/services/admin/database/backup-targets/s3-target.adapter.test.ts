import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { backupInstanceId } from "@/services/admin/database/backup-manifest.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { createTestBackup, type TestBackup } from "../../../../../tests/helpers/backup-targets.fixture";
import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import type { BackupReplication, S3BackupTarget } from "./backup-targets.types";
import { applyS3Retention, signS3Request, testS3, uploadS3 } from "./s3-target.adapter";

const requireModule = createRequire(import.meta.url);
const realHashBackupFile = (
	requireModule("@/services/admin/database/backup-file-hash.utils") as typeof import("@/services/admin/database/backup-file-hash.utils")
).hashBackupFile;
const hashedPaths: string[] = [];
// The source hash is the expensive pass the manifest payload hash exists to avoid. Count it unchanged.
mockModuleWithRealExports("@/services/admin/database/backup-file-hash.utils", {
	hashBackupFile: (path: string) => {
		hashedPaths.push(path);

		return realHashBackupFile(path);
	},
});
afterAll(() => restoreModuleMocks());

interface Call {
	method: string;
	url: string;
	headers: Headers;
	body: Uint8Array;
}

const BUCKET_PATH = "/test-bucket/";
const SECRET = "super-secret-key";
const AUTH_HEADER_PATTERN =
	/^AWS4-HMAC-SHA256 Credential=test-key\/\d{8}\/us-east-1\/s3\/aws4_request,SignedHeaders=host;x-amz-content-sha256;x-amz-date,Signature=[a-f0-9]{64}$/;
const calls: Call[] = [];
let objects = new Map<string, Uint8Array>();
let corruptGet = false;
let listPageSize = Number.POSITIVE_INFINITY;
let oversizedListing = false;
let truncatedWithoutToken = false;
/** A raw listing page body the stub returns instead of a generated one. */
let listingOverride: string | null = null;

/** One listing page of the stub bucket; the page size and failure modes are test-controlled. */
function listingResponse(url: URL): Response {
	if (listingOverride !== null) return new Response(listingOverride, { headers: { "content-type": "application/xml" } });
	if (oversizedListing) return new Response("x".repeat(4 * 1024 * 1024 + 1));
	const allKeys = [...objects.keys()];
	const start = Number(url.searchParams.get("continuation-token") ?? "0") || 0;
	const pageKeys = allKeys.slice(start, start + listPageSize);
	const contents = pageKeys.map((key) => `<Contents><Key>${key.replaceAll("&", "&amp;")}</Key></Contents>`).join("");
	const truncated = truncatedWithoutToken || start + pageKeys.length < allKeys.length;
	const token = truncated && !truncatedWithoutToken ? `<NextContinuationToken>${start + pageKeys.length}</NextContinuationToken>` : "";

	return new Response(`<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${contents}${token}</ListBucketResult>`, {
		headers: { "content-type": "application/xml" },
	});
}

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		const url = new URL(request.url);
		const method = request.method;
		const body = method === "PUT" ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
		calls.push({ method, url: url.href, headers: request.headers, body });

		if (url.searchParams.get("list-type") === "2") return listingResponse(url);

		const key = decodeURIComponent(url.pathname.slice(BUCKET_PATH.length));
		const stored = objects.get(key);
		if (method === "PUT") {
			objects.set(key, body);
			return new Response(null, { status: 200 });
		}
		if (method === "HEAD") {
			return stored
				? new Response(null, { status: 200, headers: { "content-length": String(stored.byteLength) } })
				: new Response(null, { status: 404 });
		}
		if (method === "GET") {
			return stored
				? new Response(new Blob([corruptGet ? Uint8Array.from([1, 2, 3, 4]) : new Uint8Array(stored)]))
				: new Response(null, { status: 404 });
		}
		if (method === "DELETE") {
			objects.delete(key);
			return new Response(null, { status: 204 });
		}

		return new Response(null, { status: 405 });
	},
});

afterAll(() => server.stop(true));

const active: TestBackup[] = [];

beforeEach(() => {
	calls.length = 0;
	objects = new Map();
	corruptGet = false;
	listPageSize = Number.POSITIVE_INFINITY;
	oversizedListing = false;
	truncatedWithoutToken = false;
	listingOverride = null;
});

afterEach(async () => {
	for (const backup of active.splice(0)) await backup.cleanup();
});

function target(retentionCount = 7): S3BackupTarget {
	return {
		id: "offsite-s3",
		type: "s3",
		enabled: true,
		retentionCount,
		endpoint: `http://127.0.0.1:${server.port}`,
		bucket: "test-bucket",
		region: "us-east-1",
		accessKeyId: "test-key",
		secretAccessKey: SECRET,
		prefix: "backups/",
		pathStyle: true,
	};
}

function codeOf(run: () => Promise<unknown>): Promise<string> {
	return run().then(
		() => "no_error",
		(error: unknown) => (error instanceof DomainError ? error.code : "wrong_error"),
	);
}

test("produces AWS's published SigV4 signature for the header-auth example", () => {
	const signed = signS3Request({
		method: "GET",
		url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
		body: "",
		headers: { range: "bytes=0-9" },
		credentials: {
			accessKeyId: "AKIAIOSFODNN7EXAMPLE",
			secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
			region: "us-east-1",
		},
		now: new Date("2013-05-24T00:00:00.000Z"),
	});

	expect(signed.headers["x-amz-date"]).toBe("20130524T000000Z");
	expect(signed.headers.Authorization).toBe(
		"AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
	);
});

test("signs and verifies PUT, HEAD and GET against a local S3-compatible server", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	await uploadS3(target(), backup.replication, new AbortController().signal);

	const methods = calls.map((call) => call.method);
	expect(methods.filter((method) => method === "PUT")).toHaveLength(2);
	expect(methods).toContain("HEAD");
	expect(methods).toContain("GET");
	expect(calls[0]?.headers.get("authorization")).toMatch(AUTH_HEADER_PATTERN);
	expect(JSON.stringify(calls.map((call) => [...call.headers.entries()])).includes(SECRET)).toBe(false);
	const stored = objects.get(`backups/${backup.replication.fileName}`) ?? new Uint8Array();
	expect(createHash("sha256").update(stored).digest("hex")).toBe(backup.replication.manifest.sha256);
	expect((await readFile(backup.replication.filePath)).equals(Buffer.from(stored ?? new Uint8Array()))).toBe(true);
});

test("uploads the database with the manifest payload hash and no extra source hash", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const hashesBefore = hashedPaths.filter((hashed) => hashed === backup.replication.filePath).length;

	await uploadS3(target(), backup.replication, new AbortController().signal);

	const hashesDuring = hashedPaths.filter((hashed) => hashed === backup.replication.filePath).length - hashesBefore;
	expect(hashesDuring).toBe(0);
	const databasePut = calls.find((call) => call.method === "PUT");
	expect(databasePut?.headers.get("x-amz-content-sha256")).toBe(backup.replication.manifest.sha256);
	expect(databasePut?.headers.get("content-length")).toBe(String(backup.replication.manifest.sizeBytes));
	const stored = objects.get(`backups/${backup.replication.fileName}`) ?? new Uint8Array();
	expect((await readFile(backup.replication.filePath)).equals(Buffer.from(stored))).toBe(true);
});

test("rejects a manifest sha256 that does not describe the source bytes", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const tampered: BackupReplication = {
		...backup.replication,
		manifest: { ...backup.replication.manifest, sha256: "0".repeat(64) },
	};

	expect(await codeOf(async () => await uploadS3(target(), tampered, new AbortController().signal))).toBe(
		"backup.target_verification_failed",
	);
});

test("fails the target when a downloaded object does not match its manifest", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	corruptGet = true;

	expect(await codeOf(async () => await uploadS3(target(), backup.replication, new AbortController().signal))).toBe(
		"backup.target_verification_failed",
	);
});

/** Writes `storedBytes` as the backup file while its manifest describes the full `bytes`. */
async function writeBackupWithManifest(bytes: Uint8Array, storedBytes: Uint8Array): Promise<BackupReplication> {
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const dir = await mkdtemp(join(tmpdir(), "rv-offsite-streamed-test-"));
	const fileName = "reelvault_backup_2026-11-29_01-00-00-000.sqlite";
	const filePath = join(dir, fileName);
	const manifest = {
		formatVersion: 1,
		sha256,
		sizeBytes: bytes.byteLength,
		createdAt: "2026-11-29T01:00:00.000Z",
		serverVersion: "test-version",
		migrationTags: [],
		schemaVersion: null,
	};
	const replication: BackupReplication = { fileName, filePath, manifest };
	active.push({ dir, replication, cleanup: async () => await rm(dir, { recursive: true, force: true }) });
	await Promise.all([
		writeFile(filePath, storedBytes),
		writeFile(`${filePath}.manifest.json`, `${JSON.stringify(manifest, null, "\t")}\n`),
	]);

	return replication;
}

test("streams a multi-megabyte backup without buffering it whole", async () => {
	const sizeBytes = 2 * 1024 * 1024 + 4099;
	const bytes = new Uint8Array(sizeBytes);
	for (let index = 0; index < sizeBytes; index++) bytes[index] = index % 251;
	const replication = await writeBackupWithManifest(bytes, bytes);
	const { fileName, filePath } = replication;

	const blobArrayBuffer = spyOn(Blob.prototype, "arrayBuffer");
	const responseArrayBuffer = spyOn(Response.prototype, "arrayBuffer");
	let blobArrayBufferCalls = 0;
	let responseArrayBufferCalls = 0;
	try {
		await uploadS3(target(), replication, new AbortController().signal);
		blobArrayBufferCalls = blobArrayBuffer.mock.calls.length;
		responseArrayBufferCalls = responseArrayBuffer.mock.calls.length;
	} finally {
		blobArrayBuffer.mockRestore();
		responseArrayBuffer.mockRestore();
	}

	expect(blobArrayBufferCalls).toBe(0);
	expect(responseArrayBufferCalls).toBe(0);
	const stored = objects.get(`backups/${fileName}`) ?? new Uint8Array();
	expect(stored.byteLength).toBe(sizeBytes);
	expect(Buffer.from(stored).equals(await readFile(filePath))).toBe(true);
	const databasePut = calls.find((call) => call.method === "PUT");
	expect(databasePut?.headers.get("content-length")).toBe(String(sizeBytes));
	expect(databasePut?.headers.get("x-amz-content-sha256")).toBe(replication.manifest.sha256);
});

test("streams the backup PUT body with its declared content-length instead of buffering the file", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const realFetch = globalThis.fetch;
	const putBodies: unknown[] = [];
	const fetchStub = stubMethod(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method === "PUT") putBodies.push(init.body);

		return realFetch(input, init);
	});
	try {
		await uploadS3(target(), backup.replication, new AbortController().signal);
	} finally {
		fetchStub.restore();
	}

	expect(putBodies).toHaveLength(2);
	expect(putBodies.every((body) => body instanceof ReadableStream)).toBe(true);
	const databasePut = calls.find((call) => call.method === "PUT");
	expect(databasePut?.headers.get("content-length")).toBe(String(backup.replication.manifest.sizeBytes));
	expect(databasePut?.headers.get("transfer-encoding")).toBeNull();
	const stored = objects.get(`backups/${backup.replication.fileName}`) ?? new Uint8Array();
	expect((await readFile(backup.replication.filePath)).equals(Buffer.from(stored))).toBe(true);
});

test("refuses to upload a backup file truncated below its manifest size", async () => {
	const sizeBytes = 1024 * 1024;
	const bytes = new Uint8Array(sizeBytes);
	for (let index = 0; index < sizeBytes; index++) bytes[index] = index % 251;
	const replication = await writeBackupWithManifest(bytes, bytes.subarray(0, sizeBytes / 2));

	expect(await codeOf(async () => await uploadS3(target(), replication, new AbortController().signal))).toBe("backup.target_write_failed");
});

test("fails a listing the endpoint answers with a redirect instead of following it to another host", async () => {
	const redirects: Array<RequestRedirect | undefined> = [];
	let fetchCalls = 0;
	const fetchStub = stubMethod(globalThis, "fetch", (_input: RequestInfo | URL, init?: RequestInit) => {
		fetchCalls++;
		redirects.push(init?.redirect);

		return Promise.resolve(new Response(null, { status: 307, headers: { location: "https://elsewhere.example/bucket" } }));
	});
	try {
		expect(await codeOf(async () => await testS3(target(), new AbortController().signal))).toBe("backup.target_unreachable");
	} finally {
		fetchStub.restore();
	}

	expect(fetchCalls).toBe(1);
	expect(redirects).toEqual(["manual"]);
});

test("tests connectivity with a signed list request", async () => {
	await testS3(target(), new AbortController().signal);

	expect(calls.map((call) => call.method)).toEqual(["GET"]);
	expect(calls[0]?.url).toContain("list-type=2");
	expect(calls[0]?.headers.get("authorization")).toContain("AWS4-HMAC-SHA256 Credential=test-key/");
});

async function storedManifest(sha256: string, sizeBytes: number, options: { instanceId?: string | null } = {}): Promise<string> {
	const instanceId = options.instanceId === undefined ? await backupInstanceId() : options.instanceId;
	const manifest: Record<string, unknown> = {
		formatVersion: 1,
		sha256,
		sizeBytes,
		createdAt: "2026-11-29T00:00:00.000Z",
		serverVersion: "test-version",
		migrationTags: [],
		schemaVersion: null,
	};
	if (instanceId !== null) manifest.instanceId = instanceId;

	return JSON.stringify(manifest);
}

test("lists and deletes old objects but never the newest verified copy", async () => {
	const days = ["2026-11-27", "2026-11-28", "2026-11-29"];
	for (const day of days) {
		const bytes = new TextEncoder().encode(`backup ${day}`);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const manifest = await storedManifest(day === "2026-11-29" ? "0".repeat(64) : sha256, bytes.byteLength);
		objects.set(`backups/reelvault_backup_${day}_00-00-00-000.sqlite`, bytes);
		objects.set(`backups/reelvault_backup_${day}_00-00-00-000.sqlite.manifest.json`, new TextEncoder().encode(manifest));
	}

	const deleted = await applyS3Retention(target(1), new AbortController().signal);
	const methods = calls.map((call) => call.method);

	expect(deleted).toEqual(["reelvault_backup_2026-11-27_00-00-00-000.sqlite"]);
	expect(methods.filter((method) => method === "DELETE")).toHaveLength(2);
	expect(methods).toContain("GET");
	expect(objects.has("backups/reelvault_backup_2026-11-28_00-00-00-000.sqlite")).toBe(true);
	expect(objects.has("backups/reelvault_backup_2026-11-29_00-00-00-000.sqlite")).toBe(true);
});

test("applies retention only after following every listing page", async () => {
	listPageSize = 2;
	for (const day of ["2026-11-27", "2026-11-28", "2026-11-29"]) {
		const bytes = new TextEncoder().encode(`backup ${day}`);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		objects.set(`backups/reelvault_backup_${day}_00-00-00-000.sqlite`, bytes);
		objects.set(
			`backups/reelvault_backup_${day}_00-00-00-000.sqlite.manifest.json`,
			new TextEncoder().encode(await storedManifest(sha256, bytes.byteLength)),
		);
	}

	const deleted = await applyS3Retention(target(1), new AbortController().signal);

	expect(deleted).toEqual(["reelvault_backup_2026-11-28_00-00-00-000.sqlite", "reelvault_backup_2026-11-27_00-00-00-000.sqlite"]);
	expect(objects.has("backups/reelvault_backup_2026-11-29_00-00-00-000.sqlite")).toBe(true);
	expect(objects.has("backups/reelvault_backup_2026-11-27_00-00-00-000.sqlite")).toBe(false);
});

test("retention leaves another instance's copies, legacy manifests and manifestless objects untouched", async () => {
	const names = {
		ownedOld: "reelvault_backup_2026-11-26_00-00-00-000.sqlite",
		manifestless: "reelvault_backup_2026-11-27_00-00-00-000.sqlite",
		legacy: "reelvault_backup_2026-11-28_00-00-00-000.sqlite",
		ownedNew: "reelvault_backup_2026-11-29_00-00-00-000.sqlite",
		foreign: "reelvault_backup_2026-11-30_00-00-00-000.sqlite",
	};
	for (const name of Object.values(names)) {
		const bytes = new TextEncoder().encode(name);
		objects.set(`backups/${name}`, bytes);
	}
	const manifestFor = async (name: string, options: { instanceId?: string | null } = {}) => {
		const bytes = objects.get(`backups/${name}`) ?? new Uint8Array();
		return new TextEncoder().encode(await storedManifest(createHash("sha256").update(bytes).digest("hex"), bytes.byteLength, options));
	};
	objects.set(`backups/${names.ownedOld}.manifest.json`, await manifestFor(names.ownedOld));
	objects.set(`backups/${names.ownedNew}.manifest.json`, await manifestFor(names.ownedNew));
	objects.set(`backups/${names.legacy}.manifest.json`, await manifestFor(names.legacy, { instanceId: null }));
	objects.set(
		`backups/${names.foreign}.manifest.json`,
		await manifestFor(names.foreign, { instanceId: "11111111-2222-4333-8444-555555555555" }),
	);

	const deleted = await applyS3Retention(target(1), new AbortController().signal);

	expect(deleted).toEqual([names.ownedOld]);
	for (const name of [names.ownedNew, names.manifestless, names.legacy, names.foreign]) {
		expect(objects.has(`backups/${name}`)).toBe(true);
	}
	expect(objects.has(`backups/${names.ownedOld}`)).toBe(false);
});

test("deletes nothing when a listing page exceeds the size cap", async () => {
	oversizedListing = true;
	objects.set("backups/reelvault_backup_2026-11-27_00-00-00-000.sqlite", new TextEncoder().encode("backup"));

	expect(await codeOf(async () => await applyS3Retention(target(1), new AbortController().signal))).toBe(
		"backup.target_verification_failed",
	);
	expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
	expect(objects.has("backups/reelvault_backup_2026-11-27_00-00-00-000.sqlite")).toBe(true);
});

test("deletes nothing when a truncated listing carries no continuation token", async () => {
	truncatedWithoutToken = true;
	objects.set("backups/reelvault_backup_2026-11-27_00-00-00-000.sqlite", new TextEncoder().encode("backup"));

	expect(await codeOf(async () => await applyS3Retention(target(1), new AbortController().signal))).toBe(
		"backup.target_verification_failed",
	);
	expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
	expect(objects.has("backups/reelvault_backup_2026-11-27_00-00-00-000.sqlite")).toBe(true);
});

test("deletes nothing when a listing page is not well-formed XML", async () => {
	// An undeclared entity is exactly the shape the old lenient parser accepted:
	// the listing must fail closed instead of yielding a garbled key.
	listingOverride = "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a&nbsp;b</Key></Contents></ListBucketResult>";
	objects.set("backups/reelvault_backup_2026-11-27_00-00-00-000.sqlite", new TextEncoder().encode("backup"));

	expect(await codeOf(async () => await applyS3Retention(target(1), new AbortController().signal))).toBe(
		"backup.target_verification_failed",
	);
	expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
	expect(objects.has("backups/reelvault_backup_2026-11-27_00-00-00-000.sqlite")).toBe(true);
});

test("retention reuses the upload's verification instead of downloading the newest object again", async () => {
	const backup = await createTestBackup();
	active.push(backup);
	const s3 = target(1);
	await uploadS3(s3, backup.replication, new AbortController().signal);
	calls.length = 0;

	const deleted = await applyS3Retention(s3, new AbortController().signal, backup.replication.fileName);

	expect(deleted).toEqual([]);
	// The listing and the manifest ownership read run; the verified database object is not downloaded again.
	expect(calls.map((call) => call.method)).toEqual(["GET", "GET"]);
	expect(calls[0]?.url).toContain("list-type=2");
	expect(calls[1]?.url).toContain(backup.replication.fileName);
	expect(calls.filter((call) => call.url.endsWith(`/${backup.replication.fileName}`))).toEqual([]);
});

test("retention still verifies the newest object when the hint names an older one", async () => {
	const newest = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	const older = "reelvault_backup_2026-11-28_00-00-00-000.sqlite";
	const newestBytes = new TextEncoder().encode("newest backup");
	const olderBytes = new TextEncoder().encode("older backup");
	objects.set(`backups/${newest}`, newestBytes);
	objects.set(`backups/${newest}.manifest.json`, new TextEncoder().encode(await storedManifest("0".repeat(64), newestBytes.byteLength)));
	objects.set(`backups/${older}`, olderBytes);
	objects.set(
		`backups/${older}.manifest.json`,
		new TextEncoder().encode(await storedManifest(createHash("sha256").update(olderBytes).digest("hex"), olderBytes.byteLength)),
	);

	const deleted = await applyS3Retention(target(1), new AbortController().signal, older);

	expect(deleted).toEqual([]);
	// The corrupt newest object is still read back; a hint trusted unconditionally would never HEAD it.
	expect(calls.filter((call) => call.method === "HEAD" && call.url.endsWith(`/${newest}`))).toHaveLength(1);
});
