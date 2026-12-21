import { createHash, createHmac } from "node:crypto";

import type { ErrorCode } from "@reelvault/sdk/common";

import { hashBackupFile } from "@/services/admin/database/backup-file-hash.utils";
import {
	backupInstanceId,
	type BackupManifest,
	backupManifestPath,
	isBackupManifest,
} from "@/services/admin/database/backup-manifest.utils";
import { constantTimeEquals } from "@/utils/crypto/crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { consumeStreamBounded, readResponseTextBounded } from "@/utils/filesystem/file.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";

import type { BackupReplication, S3BackupTarget } from "./backup-targets.types";
import {
	BACKUP_FILE_PATTERN,
	backupManifestName,
	compareBackupNamesDescending,
	joinRemoteDir,
	newestVerifiedHint,
	selectBackupsToDelete,
	targetError,
} from "./backup-targets.utils";

const ALGORITHM = "AWS4-HMAC-SHA256";
const SERVICE = "s3";
const LIST_MAX_KEYS = 1000;
/** Per-page listing cap: 1000 keys plus per-key fields stays far below this; a larger page is not a listing to trust for retention. */
const LIST_PAGE_MAX_BYTES = 4 * 1024 * 1024;
const MILLIS_SUFFIX_REGEX = /\.\d{3}Z$/;
const TRAILING_SLASH_REGEX = /\/$/;
const WHITESPACE_REGEX = /\s+/g;
const ENCODED_SPECIALS_REGEX = /[!'()*]/g;

// Loaded on the first S3 listing and shared after that, so boot does not pay for the XML package.
let xmlParserModule: Promise<typeof import("fast-xml-parser")> | undefined;

function loadXmlParser(): Promise<typeof import("fast-xml-parser")> {
	xmlParserModule ??= import("fast-xml-parser");

	return xmlParserModule;
}

function sha256Hex(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

const HASH_SLICE_BYTES = 8 * 1024 * 1024;
const MANIFEST_MAX_BYTES = 1024 * 1024;

/** Hashes a large buffer in slices, handing the event loop back between them so a multi-gigabyte backup cannot freeze the server. */
async function sha256HexYielding(data: Uint8Array): Promise<string> {
	if (data.byteLength <= HASH_SLICE_BYTES) return sha256Hex(data);
	const hasher = createHash("sha256");
	for (let offset = 0; offset < data.byteLength; offset += HASH_SLICE_BYTES) {
		hasher.update(data.subarray(offset, offset + HASH_SLICE_BYTES));
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
	}

	return hasher.digest("hex");
}

/** Hashes a stream chunk by chunk under a hard byte cap, yielding between chunks so verification cannot freeze the server. */
async function hashStream(
	body: ReadableStream<Uint8Array>,
	maxBytes: number,
	overflow: () => Error,
	signal?: AbortSignal,
): Promise<{ sha256: string; sizeBytes: number }> {
	const hasher = createHash("sha256");
	let chunks = 0;
	const sizeBytes = await consumeStreamBounded(body, {
		maxBytes,
		signal,
		overflow,
		onChunk: async (chunk) => {
			hasher.update(chunk);
			if (++chunks % 8 === 0)
				await new Promise<void>((resolve) => {
					setImmediate(resolve);
				});
		},
	});

	return { sha256: hasher.digest("hex"), sizeBytes };
}

function hmac(key: Buffer | string, data: string): Buffer {
	return createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(value: string): string {
	return encodeURIComponent(value).replaceAll(
		ENCODED_SPECIALS_REGEX,
		(character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
	);
}

function canonicalUri(pathname: string): string {
	return pathname
		.split("/")
		.map((part) => encodeRfc3986(part))
		.join("/");
}

function canonicalQuery(url: URL): string {
	return [...url.searchParams.entries()]
		.map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`)
		.toSorted()
		.join("&");
}

function amzDate(now: Date): string {
	return now.toISOString().replaceAll(/[-:]/g, "").replace(MILLIS_SUFFIX_REGEX, "Z");
}

function verificationFailed(id: string): DomainError {
	return targetError("backup.target_verification_failed", "Remote backup does not match its manifest", id);
}

export interface S3SignInput {
	method: string;
	url: URL;
	body: string | Uint8Array;
	headers: Record<string, string>;
	credentials: { accessKeyId: string; secretAccessKey: string; region: string };
	now: Date;
	/** Precomputed SHA-256 of the body, for bodies too large to hash synchronously. */
	payloadHash?: string;
}

/**
 * Signs a request with S3 Signature Version 4 header auth. Exported so the
 * signature can be checked against AWS's published example without a network.
 */
export function signS3Request(input: S3SignInput): { url: string; method: string; headers: Record<string, string> } {
	const timestamp = amzDate(input.now);
	const scope = `${timestamp.slice(0, 8)}/${input.credentials.region}/${SERVICE}/aws4_request`;
	const payloadHash = input.payloadHash ?? sha256Hex(input.body);
	const headers: Record<string, string> = {
		...input.headers,
		host: input.url.host,
		"x-amz-content-sha256": payloadHash,
		"x-amz-date": timestamp,
	};
	const names = Object.keys(headers)
		.map((name) => name.toLowerCase())
		.toSorted();
	const canonicalHeaders = names.map((name) => `${name}:${(headers[name] ?? "").trim().replaceAll(WHITESPACE_REGEX, " ")}\n`).join("");
	const signedHeaders = names.join(";");
	const canonicalRequest = [
		input.method.toUpperCase(),
		canonicalUri(decodeURIComponent(input.url.pathname)),
		canonicalQuery(input.url),
		canonicalHeaders,
		signedHeaders,
		payloadHash,
	].join("\n");
	const stringToSign = [ALGORITHM, timestamp, scope, sha256Hex(canonicalRequest)].join("\n");
	const signingKey = hmac(
		hmac(hmac(hmac(`AWS4${input.credentials.secretAccessKey}`, timestamp.slice(0, 8)), input.credentials.region), SERVICE),
		"aws4_request",
	);
	const signature = hmac(signingKey, stringToSign).toString("hex");

	return {
		url: input.url.href,
		method: input.method.toUpperCase(),
		headers: {
			...headers,
			Authorization: `${ALGORITHM} Credential=${input.credentials.accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`,
		},
	};
}

function objectUrl(target: S3BackupTarget, key: string, query?: URLSearchParams): URL {
	const base = new URL(target.endpoint);
	const prefixPath = base.pathname.replace(TRAILING_SLASH_REGEX, "");
	const segments = key
		.split("/")
		.map((part) => encodeRfc3986(part))
		.join("/");
	const url = new URL(base.href);
	if (target.pathStyle) {
		url.pathname = `${prefixPath}/${encodeRfc3986(target.bucket)}/${segments}`;
	} else {
		url.host = `${target.bucket}.${base.host}`;
		url.pathname = `${prefixPath}/${segments}`;
	}
	if (query) url.search = query.toString();

	return url;
}

interface SignedRequestOptions {
	method: "GET" | "HEAD" | "PUT" | "DELETE";
	url: URL;
	/** In-memory bytes, or a streaming body (a `BunFile`) whose payload hash is already known. */
	body?: Uint8Array<ArrayBuffer> | Blob | undefined;
	payloadHash?: string | undefined;
	contentLength?: number | undefined;
	signal: AbortSignal;
	failureCode: ErrorCode;
}

async function signedRequest(target: S3BackupTarget, options: SignedRequestOptions): Promise<Response> {
	const streamingBody = options.body instanceof Blob ? options.body : undefined;
	const body: Uint8Array<ArrayBuffer> = options.body instanceof Uint8Array ? new Uint8Array(options.body) : new Uint8Array();
	let payloadHash = options.payloadHash;
	if (payloadHash === undefined && streamingBody) {
		payloadHash = (
			await hashStream(
				streamingBody.stream(),
				streamingBody.size,
				() => targetError("backup.target_write_failed", "Backup stream exceeds its declared size", target.id),
				options.signal,
			)
		).sha256;
	}
	payloadHash ??= await sha256HexYielding(body);
	const signed = signS3Request({
		method: options.method,
		url: options.url,
		body,
		payloadHash,
		headers: {},
		credentials: target,
		now: new Date(),
	});
	let response: Response;
	try {
		const headers = { ...signed.headers };
		// Unsigned on purpose: the signed header set stays host;x-amz-content-sha256;x-amz-date, and the length only has to reach the wire.
		if (options.contentLength !== undefined) headers["content-length"] = String(options.contentLength);
		// Redirects are never followed: a 3xx from the endpoint fails loudly below
		// instead of replaying a signed write/delete against another host.
		const init: RequestInit = { method: signed.method, headers, signal: options.signal, redirect: "manual" };
		if (options.method !== "GET" && options.method !== "HEAD") {
			// Stream a Blob body instead of passing the blob itself: Bun fetch can only sendfile a blob over plain HTTP and buffers
			// the whole body over TLS (oven-sh/bun#46495), so an HTTPS backup spike would hold the entire backup in RAM. The explicit
			// content-length above is sent verbatim with a stream body; without it Bun falls back to chunked transfer encoding.
			init.body = streamingBody?.stream() ?? options.body ?? body;
		}
		response = await fetch(signed.url, init);
	} catch (error) {
		throw targetError(options.failureCode, `S3 ${options.method} failed`, target.id, error);
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw targetError(
			options.failureCode,
			`S3 ${options.method} returned ${response.status}`,
			target.id,
			new Error(`status ${response.status}`),
		);
	}

	return response;
}

/** Reads a small object (a manifest sidecar) as text under a hard cap, instead of buffering whatever the server returns. */
async function getObjectText(target: S3BackupTarget, url: URL, signal: AbortSignal): Promise<string> {
	const response = await signedRequest(target, { method: "GET", url, signal, failureCode: "backup.target_unreachable" });

	return await readResponseTextBounded(response, MANIFEST_MAX_BYTES, () =>
		targetError("backup.target_verification_failed", "Manifest object exceeds the size cap", target.id),
	);
}

async function listObjects(target: S3BackupTarget, signal: AbortSignal): Promise<string[]> {
	const { XMLParser } = await loadXmlParser();
	const parser = new XMLParser({ ignoreAttributes: false, parseTagValue: false, parseAttributeValue: false });
	const keys: string[] = [];
	let continuationToken: string | undefined;
	for (;;) {
		const query = new URLSearchParams({ "list-type": "2", prefix: target.prefix, "max-keys": String(LIST_MAX_KEYS) });
		if (continuationToken !== undefined) query.set("continuation-token", continuationToken);
		const response = await signedRequest(target, {
			method: "GET",
			url: objectUrl(target, "", query),
			signal,
			failureCode: "backup.target_unreachable",
		});
		const parsed: unknown = parser.parse(await readResponseTextBounded(response, LIST_PAGE_MAX_BYTES, () => verificationFailed(target.id)));
		const result = isRecord(parsed) && isRecord(parsed.ListBucketResult) ? parsed.ListBucketResult : {};
		const contents: unknown = result.Contents;
		const entries: unknown[] = Array.isArray(contents) ? contents : [contents].filter((value) => value !== undefined);
		for (const entry of entries) {
			if (isRecord(entry) && isNonEmptyString(entry.Key)) keys.push(entry.Key);
		}

		const truncated = result.IsTruncated === "true" || result.IsTruncated === true;
		if (!truncated) return keys;

		// A truncated page without a fresh continuation token is a listing we
		// cannot complete: fail closed so retention never acts on a partial
		// picture (it may be about to delete the newest verified backup).
		const nextToken = result.NextContinuationToken;
		if (!isNonEmptyString(nextToken) || nextToken === continuationToken) throw verificationFailed(target.id);
		continuationToken = nextToken;
	}
}

async function objectMatches(
	target: S3BackupTarget,
	key: string,
	expectedSha256: string,
	expectedSize: number,
	signal: AbortSignal,
): Promise<boolean> {
	try {
		const head = await signedRequest(target, {
			method: "HEAD",
			url: objectUrl(target, key),
			signal,
			failureCode: "backup.target_unreachable",
		});
		const declaredSize = head.headers.get("content-length");
		if (declaredSize !== null && Number(declaredSize) !== expectedSize) throw verificationFailed(target.id);
		// awaits: sequential — the HEAD response is closed before the GET streams the bytes
		await head.body?.cancel();
		const response = await signedRequest(target, {
			method: "GET",
			url: objectUrl(target, key),
			signal,
			failureCode: "backup.target_unreachable",
		});
		if (!response.body) return expectedSize === 0 && constantTimeEquals(sha256Hex(new Uint8Array()), expectedSha256);
		const { sha256, sizeBytes } = await hashStream(response.body, expectedSize, () => verificationFailed(target.id), signal);

		return sizeBytes === expectedSize && constantTimeEquals(sha256, expectedSha256);
	} catch (error) {
		if (error instanceof DomainError && error.code === "backup.target_verification_failed") return false;
		throw error;
	}
}

export async function testS3(target: S3BackupTarget, signal: AbortSignal): Promise<void> {
	await listObjects(target, signal);
}

export async function uploadS3(target: S3BackupTarget, replication: BackupReplication, signal: AbortSignal): Promise<void> {
	const databaseKey = joinRemoteDir(target.prefix, replication.fileName);
	const manifestKey = joinRemoteDir(target.prefix, backupManifestName(replication.fileName));
	const manifestPath = backupManifestPath(replication.filePath);
	// The database payload hash is the manifest's sha256, already verified against these bytes before replication:
	// re-hashing the whole backup here would only repeat that pass. A file changed since then fails the S3
	// signature check (and the post-PUT comparison below in any case). The small sidecar is still hashed, as its
	// bytes are streamed and verified the same way.
	// awaits: sequential — the sidecar is hashed before any PUT so an unreadable sidecar leaves no orphan object, and each PUT completes before the next
	const manifestHash = await hashBackupFile(manifestPath);

	await signedRequest(target, {
		method: "PUT",
		url: objectUrl(target, databaseKey),
		body: Bun.file(replication.filePath),
		payloadHash: replication.manifest.sha256,
		contentLength: replication.manifest.sizeBytes,
		signal,
		failureCode: "backup.target_write_failed",
	});
	await signedRequest(target, {
		method: "PUT",
		url: objectUrl(target, manifestKey),
		body: Bun.file(manifestPath),
		payloadHash: manifestHash.sha256,
		contentLength: manifestHash.sizeBytes,
		signal,
		failureCode: "backup.target_write_failed",
	});

	const [databaseOk, manifestOk] = await Promise.all([
		objectMatches(target, databaseKey, replication.manifest.sha256, replication.manifest.sizeBytes, signal),
		objectMatches(target, manifestKey, manifestHash.sha256, manifestHash.sizeBytes, signal),
	]);
	if (!(databaseOk && manifestOk)) throw verificationFailed(target.id);
}

/**
 * Deletes objects past the retention count, never the newest object whose bytes match its manifest.
 * `verifiedFileName` is the object the caller just uploaded and verified, so it is not downloaded again.
 */
export async function applyS3Retention(
	target: S3BackupTarget,
	signal: AbortSignal,
	verifiedFileName: string | null = null,
): Promise<string[]> {
	const prefix = target.prefix.replace(TRAILING_SLASH_REGEX, "");
	const keys = await listObjects(target, signal);
	const candidateNames = keys
		.filter((key) => key.startsWith(prefix === "" ? "" : `${prefix}/`))
		.map((key) => key.slice(prefix === "" ? 0 : prefix.length + 1))
		.filter((name) => BACKUP_FILE_PATTERN.test(name));
	const instanceId = await backupInstanceId();
	const owned = new Map<string, BackupManifest>();
	for (const name of candidateNames) {
		const raw = await getObjectText(target, objectUrl(target, joinRemoteDir(prefix, backupManifestName(name))), signal).catch(() => null);
		const manifest = safeParseJson(raw);
		if (!isBackupManifest(manifest) || manifest.instanceId !== instanceId) continue;
		owned.set(name, manifest);
	}
	const names = [...owned.keys()].toSorted(compareBackupNamesDescending);
	let newestVerified = newestVerifiedHint(names, verifiedFileName);
	if (newestVerified === null) {
		for (const name of names) {
			const manifest = owned.get(name);
			if (!manifest) continue;
			if (await objectMatches(target, joinRemoteDir(prefix, name), manifest.sha256, manifest.sizeBytes, signal)) {
				newestVerified = name;
				break;
			}
		}
	}

	const toDelete = selectBackupsToDelete(names, target.retentionCount, newestVerified);
	for (const name of toDelete) {
		await Promise.all(
			[name, backupManifestName(name)].map((fileName) =>
				signedRequest(target, {
					method: "DELETE",
					url: objectUrl(target, joinRemoteDir(prefix, fileName)),
					signal,
					failureCode: "backup.target_retention_failed",
				}),
			),
		);
	}

	return toDelete;
}
