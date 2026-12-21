import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

import { DomainError } from "@/utils/errors/domain.errors";

/**
 * Symmetric encryption for secrets persisted in the database (e.g. plugin
 * repository access tokens). The key is derived from `BETTER_AUTH_SECRET`,
 * which already gates every session — nothing weaker is available at this
 * layer, and the ciphertexts never leave the server except as redacted rows.
 */

const HKDF_SALT = "reelvault:secret-crypto:v1";
const HKDF_INFO = "reelvault:secret-encryption-key";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const ALGORITHM = "aes-256-gcm";
/**
 * Versioned payload so the format can evolve without data migration.
 * `v1` carries no associated data (legacy). `v2` authenticates the caller's
 * context as AES-GCM associated data, so a ciphertext only opens in the field
 * it was sealed for.
 */
const LEGACY_PAYLOAD_VERSION = "v1";
const CONTEXT_BOUND_PAYLOAD_VERSION = "v2";
const PAYLOAD_SEPARATOR = ".";

export interface SecretCryptoOptions {
	/** Stable name of the field the value belongs to, bound into a `v2` payload. */
	context?: string;
	/** HKDF info for a purpose-specific key; every distinct value is an independent key. Defaults to the main secrets key. */
	keyInfo?: string;
}

/** One derived key per HKDF info for the boot secret; the info values are module constants, so the map stays tiny. */
const derivedKeys = new Map<string, Buffer>();
let cachedMasterSecret: string | undefined;

/** HKDF is a pure function of the master secret and info — memoise the derived keys. */
export function deriveSecretKey(masterSecret: string, keyInfo: string = HKDF_INFO): Buffer {
	if (cachedMasterSecret !== masterSecret) {
		derivedKeys.clear();
		cachedMasterSecret = masterSecret;
	}
	const cached = derivedKeys.get(keyInfo);
	if (cached) return cached;

	const key = Buffer.from(hkdfSync("sha256", masterSecret, HKDF_SALT, keyInfo, KEY_BYTES));
	derivedKeys.set(keyInfo, key);

	return key;
}

export function encryptSecret(plaintext: string, masterSecret: string, options: SecretCryptoOptions = {}): string {
	const key = deriveSecretKey(masterSecret, options.keyInfo);
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv(ALGORITHM, key, iv);
	const contextBound = options.context !== undefined;
	if (options.context !== undefined) cipher.setAAD(Buffer.from(options.context, "utf8"));
	const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	const authTag = cipher.getAuthTag();
	const version = contextBound ? CONTEXT_BOUND_PAYLOAD_VERSION : LEGACY_PAYLOAD_VERSION;

	return [version, iv.toString("base64url"), encrypted.toString("base64url"), authTag.toString("base64url")].join(PAYLOAD_SEPARATOR);
}

export function decryptSecret(payload: string, masterSecret: string, options: SecretCryptoOptions = {}): string {
	const parts = payload.split(PAYLOAD_SEPARATOR);
	if (parts.length !== 4) {
		throw new DomainError("internal", "Unsupported secret payload format", { code: "secret.unsupported_payload" });
	}

	const [version, iv, encrypted, authTag] = parts;
	const knownVersion = version === LEGACY_PAYLOAD_VERSION || version === CONTEXT_BOUND_PAYLOAD_VERSION;
	if (!(knownVersion && iv && encrypted && authTag)) {
		throw new DomainError("internal", `Unsupported secret payload format: ${version ?? "empty"}`, {
			code: "secret.unsupported_payload",
		});
	}

	const key = deriveSecretKey(masterSecret, options.keyInfo);
	const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, "base64url"));
	if (version === CONTEXT_BOUND_PAYLOAD_VERSION) decipher.setAAD(Buffer.from(options.context ?? "", "utf8"));
	decipher.setAuthTag(Buffer.from(authTag, "base64url"));

	return Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8");
}
