import { timingSafeEqual } from "node:crypto";

import type { ErrorCode } from "@reelvault/sdk/common";
import { CryptoHasher, password } from "bun";

import { DomainError } from "@/utils/errors/domain.errors";

interface Hasher {
	update(data: string | Uint8Array): Hasher;
	digest(encoding: "hex" | "base64" | "base64url"): string;
}

const CHECKSUM_PREFIX_REGEX = /^sha256-/;
/** Domain separation for {@link secretFingerprint}: the same secret tags differently in another protocol. */
const SECRET_FINGERPRINT_LABEL = "reelvault:backup-secret-fingerprint:v1";
const SECRET_FINGERPRINT_HEX_LENGTH = 16;

/**
 * A short, non-reversible tag of a secret, so two secrets can be told apart
 * (a backup and the secrets file it needs) without storing or logging either.
 */
export function secretFingerprint(secret: string): string {
	return createHmac("sha256", secret).update(SECRET_FINGERPRINT_LABEL).digest("hex").slice(0, SECRET_FINGERPRINT_HEX_LENGTH);
}

/** Constant-time string equality. Strings of different byte length are unequal. */
export function constantTimeEquals(actual: string, expected: string): boolean {
	const actualBytes = Buffer.from(actual);
	const expectedBytes = Buffer.from(expected);

	return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

/** Constant-time equality of two checksums: a `sha256-` prefix is dropped and hex case ignored on both sides. */
function constantTimeChecksumEquals(actual: string, expected: string): boolean {
	return constantTimeEquals(
		actual.replace(CHECKSUM_PREFIX_REGEX, "").toLowerCase(),
		expected.replace(CHECKSUM_PREFIX_REGEX, "").toLowerCase(),
	);
}

/**
 * Throws `failure` unless the digests match in constant time. With `checksum`
 * the comparison ignores a `sha256-` prefix and letter case, so a streamed
 * archive hash (`sha256-<hex>`) matches a published plain-hex digest.
 */
export function assertChecksumMatches(
	actual: string,
	expected: string,
	failure: { checksum: boolean; code: ErrorCode; message: string },
): void {
	const matches = failure.checksum ? constantTimeChecksumEquals(actual, expected) : constantTimeEquals(actual, expected);
	if (!matches) {
		throw new DomainError("validation", failure.message, { code: failure.code });
	}
}

/**
 * Creates a cryptographic hash via Bun's native `Bun.CryptoHasher` (BoringSSL),
 * which is meaningfully faster than `node:crypto` under Bun. No Node fallback —
 * this codebase targets Bun exclusively.
 */
export function createHash(algorithm: ConstructorParameters<typeof Bun.CryptoHasher>[0]): Hasher {
	const hasher = new CryptoHasher(algorithm);
	const wrapper: Hasher = {
		update(data) {
			hasher.update(data);

			return wrapper;
		},
		digest(encoding) {
			return hasher.digest(encoding);
		},
	};

	return wrapper;
}

/** HMAC via the same native hasher, for signing outbound webhook payloads. */
export function createHmac(algorithm: ConstructorParameters<typeof Bun.CryptoHasher>[0], key: string): Hasher {
	const hasher = new CryptoHasher(algorithm, key);
	const wrapper: Hasher = {
		update(data) {
			hasher.update(data);

			return wrapper;
		},
		digest(encoding) {
			return hasher.digest(encoding);
		},
	};

	return wrapper;
}

/**
 * Cryptographically secure integer in `[min, max]` (inclusive). Uses rejection
 * sampling to avoid modulo bias — never use `Math.random()` for codes/secrets.
 */
export function secureRandomInt(min: number, max: number): number {
	if (!(Number.isInteger(min) && Number.isInteger(max)) || max < min) {
		throw new RangeError(`Invalid random range: [${min}, ${max}]`);
	}

	const range = max - min + 1;
	const uint32Space = 0x1_0000_0000;
	const limit = uint32Space - (uint32Space % range);
	const buffer = new Uint32Array(1);

	let value = 0;
	do {
		crypto.getRandomValues(buffer);
		value = buffer[0] ?? 0;
	} while (value >= limit);

	return min + (value % range);
}

/** Modular-crypt prefixes Bun.password emits and verifies: argon2id (the default), bcrypt and scrypt. */
const HASH_PREFIX_REGEX = /^\$(?:argon2id|scrypt|2[ab])\$/;

/**
 * Native password hashing allocates per call: argon2id PINs ~64 MiB, account
 * passwords (scrypt N=2^17, r=8) ~128 MiB. The thread pool would run 4 at
 * once, so a request flood can exhaust a small host; cap concurrent hashes at
 * 2 and queue the rest. One cap shared by PIN and account-password hashing
 * bounds the worst case to 2 × 128 MiB whichever path fills the slots.
 */
const CRYPTO_MAX_CONCURRENCY = 2;
let activeCrypto = 0;
const cryptoWaiters: Array<() => void> = [];

export async function withCryptoSlot<T>(work: () => Promise<T>): Promise<T> {
	if (activeCrypto < CRYPTO_MAX_CONCURRENCY) {
		activeCrypto++;
	} else {
		await new Promise<void>((resolve) => {
			cryptoWaiters.push(resolve);
		});
	}
	try {
		return await work();
	} finally {
		const next = cryptoWaiters.shift();
		if (next) next();
		else activeCrypto--;
	}
}

/** Whether the stored PIN is already a modular-crypt hash rather than a legacy plaintext value. */
export function isProfilePinHashed(storedPin: string): boolean {
	return HASH_PREFIX_REGEX.test(storedPin);
}

/**
 * Profile PINs are hashed at rest with Bun.password (argon2id). Returns
 * `undefined` for an absent PIN so callers can spread it into a partial update
 * without clearing.
 */
export async function hashProfilePin(pin: string | undefined | null): Promise<string | undefined> {
	if (!pin) return undefined;

	return await withCryptoSlot(() => password.hash(pin));
}

/**
 * Verifies a PIN against its stored value. Legacy plaintext PINs (stored before
 * hashing was introduced) are compared in constant time; wrong PINs return
 * `false`, while a stored hash the verifier cannot process throws instead of
 * being reported as a wrong PIN.
 */
export async function verifyProfilePin(storedPin: string, providedPin: string): Promise<boolean> {
	if (isProfilePinHashed(storedPin)) {
		try {
			return await withCryptoSlot(() => password.verify(providedPin, storedPin));
		} catch (error) {
			throw new DomainError("internal", "Profile PIN verification failed", { code: "internal", cause: error });
		}
	}

	return constantTimeEquals(storedPin, providedPin);
}
