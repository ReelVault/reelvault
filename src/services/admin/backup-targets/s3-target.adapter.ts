import { createHash, createHmac } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { backupManifestPath } from "@/services/admin/backup-manifest.utils";
import { constantTimeEquals } from "@/utils/crypto.utils";
import { DomainError } from "@/utils/domain.errors";
import { safeParseJson } from "@/utils/json.utils";
import { isNonEmptyString, isRecord } from "@/utils/type.utils";
import type { BackupReplication, S3BackupTarget } from "./backup-targets.types";
import { BACKUP_FILE_PATTERN, backupManifestName, joinRemoteDir, selectBackupsToDelete, targetError } from "./backup-targets.utils";

const ALGORITHM = "AWS4-HMAC-SHA256";
const SERVICE = "s3";
const LIST_MAX_KEYS = 1000;
const MILLIS_SUFFIX_REGEX = /\.\d{3}Z$/;
const TRAILING_SLASH_REGEX = /\/$/;
const WHITESPACE_REGEX = /\s+/g;
const ENCODED_SPECIALS_REGEX = /[!'()*]/g;

function sha256Hex(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

const HASH_SLICE_BYTES = 8 * 1024 * 1024;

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
	body?: Uint8Array | undefined;
	signal: AbortSignal;
	failureCode: string;
}

async function signedRequest(target: S3BackupTarget, options: SignedRequestOptions): Promise<Response> {
	const body: Uint8Array<ArrayBuffer> = options.body === undefined ? new Uint8Array() : new Uint8Array(options.body);
	const signed = signS3Request({
		method: options.method,
		url: options.url,
		body,
		payloadHash: await sha256HexYielding(body),
		headers: {},
		credentials: target,
		now: new Date(),
	});
	let response: Response;
	try {
		const init: RequestInit = { method: signed.method, headers: signed.headers, signal: options.signal };
		if (options.method !== "GET" && options.method !== "HEAD") init.body = body;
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

async function getObject(target: S3BackupTarget, url: URL, signal: AbortSignal): Promise<Uint8Array> {
	const response = await signedRequest(target, { method: "GET", url, signal, failureCode: "backup.target_unreachable" });

	return new Uint8Array(await response.arrayBuffer());
}

async function listObjects(target: S3BackupTarget, signal: AbortSignal): Promise<string[]> {
	const query = new URLSearchParams({ "list-type": "2", prefix: target.prefix, "max-keys": String(LIST_MAX_KEYS) });
	const response = await signedRequest(target, {
		method: "GET",
		url: objectUrl(target, "", query),
		signal,
		failureCode: "backup.target_unreachable",
	});
	const parsed: unknown = new XMLParser({ ignoreAttributes: false, parseTagValue: false, parseAttributeValue: false }).parse(
		await response.text(),
	);
	const result = isRecord(parsed) && isRecord(parsed.ListBucketResult) ? parsed.ListBucketResult : {};
	const contents: unknown = result.Contents;
	const entries: unknown[] = Array.isArray(contents) ? contents : [contents].filter((value) => value !== undefined);

	return entries
		.filter((value) => isRecord(value))
		.map((entry) => entry.Key)
		.filter((key) => isNonEmptyString(key));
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
		const bytes = await getObject(target, objectUrl(target, key), signal);

		return constantTimeEquals(await sha256HexYielding(bytes), expectedSha256);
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
	const databaseBytes = new Uint8Array(await Bun.file(replication.filePath).arrayBuffer());
	const manifestBytes = new Uint8Array(await Bun.file(backupManifestPath(replication.filePath)).arrayBuffer());

	// awaits: sequential — each object is accepted only after the previous PUT completed
	await signedRequest(target, {
		method: "PUT",
		url: objectUrl(target, databaseKey),
		body: databaseBytes,
		signal,
		failureCode: "backup.target_write_failed",
	});
	await signedRequest(target, {
		method: "PUT",
		url: objectUrl(target, manifestKey),
		body: manifestBytes,
		signal,
		failureCode: "backup.target_write_failed",
	});

	const [databaseOk, manifestOk] = await Promise.all([
		objectMatches(target, databaseKey, replication.manifest.sha256, replication.manifest.sizeBytes, signal),
		objectMatches(target, manifestKey, sha256Hex(manifestBytes), manifestBytes.byteLength, signal),
	]);
	if (!(databaseOk && manifestOk)) throw verificationFailed(target.id);
}

/** Deletes objects past the retention count, never the newest object whose bytes match its manifest. */
export async function applyS3Retention(target: S3BackupTarget, signal: AbortSignal): Promise<string[]> {
	const prefix = target.prefix.replace(TRAILING_SLASH_REGEX, "");
	const keys = await listObjects(target, signal);
	const names = keys
		.filter((key) => key.startsWith(prefix === "" ? "" : `${prefix}/`))
		.map((key) => key.slice(prefix === "" ? 0 : prefix.length + 1))
		.filter((name) => BACKUP_FILE_PATTERN.test(name));

	let newestVerified: string | null = null;
	for (const name of [...names].toSorted().toReversed()) {
		const raw = await getObject(target, objectUrl(target, joinRemoteDir(prefix, backupManifestName(name))), signal)
			.then((bytes) => new TextDecoder().decode(bytes))
			.catch(() => null);
		const manifest = safeParseJson(raw);
		if (!(isRecord(manifest) && isNonEmptyString(manifest.sha256) && Number.isFinite(manifest.sizeBytes))) continue;
		if (await objectMatches(target, joinRemoteDir(prefix, name), manifest.sha256, Number(manifest.sizeBytes), signal)) {
			newestVerified = name;
			break;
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
