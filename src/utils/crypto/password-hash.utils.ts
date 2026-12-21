import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

import { withCryptoSlot } from "./crypto.utils";

const HASH_ALGORITHM = "scrypt";
const HASH_FORMAT_VERSION = 1;
const SALT_BYTES = 16;
const SALT_HEX_LENGTH = SALT_BYTES * 2;
const KEY_BYTES = 64;

/**
 * Account password hashing parameters. N=2^17, r=8, p=1 needs 128 MiB of
 * memory, matching OWASP's current scrypt recommendation. Stored hashes carry
 * the version and parameters so a later change verifies old rows and rehashes
 * them on the next successful sign-in or password change.
 */
export const ACCOUNT_PASSWORD_HASH_PARAMS = {
	N: 2 ** 17,
	r: 8,
	p: 1,
	dkLen: KEY_BYTES,
} as const;

/** Better Auth's original `salt:key` format always used these parameters. */
const LEGACY_PASSWORD_HASH_PARAMS = { N: 16384, r: 16, p: 1, dkLen: KEY_BYTES } as const;

interface PasswordHashParams {
	readonly N: number;
	readonly r: number;
	readonly p: number;
	readonly dkLen: number;
}

interface ParsedPasswordHash {
	readonly version: number | "legacy";
	readonly params: PasswordHashParams;
	readonly salt: string;
	readonly keyHex: string;
}

const VERSIONED_HASH_PATTERN = /^\$scrypt\$v=(\d+)\$N=(\d+),r=(\d+),p=(\d+),dkLen=(\d+)\$([0-9a-f]+)\$([0-9a-f]+)$/;
const LEGACY_HASH_PATTERN = /^([0-9a-f]+):([0-9a-f]+)$/;
const MAX_SCRYPT_N = 2 ** 20;
const MAX_SCRYPT_R = 32;
const MAX_SCRYPT_P = 16;

function isPowerOfTwo(value: number): boolean {
	return Number.isInteger(value) && value >= 2 && (value & (value - 1)) === 0;
}

function isValidParams(params: PasswordHashParams): boolean {
	return (
		isPowerOfTwo(params.N) &&
		params.N <= MAX_SCRYPT_N &&
		Number.isInteger(params.r) &&
		params.r >= 1 &&
		params.r <= MAX_SCRYPT_R &&
		Number.isInteger(params.p) &&
		params.p >= 1 &&
		params.p <= MAX_SCRYPT_P &&
		Number.isInteger(params.dkLen) &&
		params.dkLen >= 16 &&
		params.dkLen <= 128
	);
}

function parsePasswordHash(storedHash: string): ParsedPasswordHash | undefined {
	const versioned = VERSIONED_HASH_PATTERN.exec(storedHash);
	if (versioned) {
		const [, versionText, nText, rText, pText, dkLenText, salt, keyHex] = versioned;
		const version = Number(versionText);
		const params = {
			N: Number(nText),
			r: Number(rText),
			p: Number(pText),
			dkLen: Number(dkLenText),
		};
		if (
			version !== HASH_FORMAT_VERSION ||
			salt?.length !== SALT_HEX_LENGTH ||
			!keyHex ||
			keyHex.length !== params.dkLen * 2 ||
			!isValidParams(params)
		) {
			return undefined;
		}

		return { version, params, salt, keyHex };
	}

	const legacy = LEGACY_HASH_PATTERN.exec(storedHash);
	if (!legacy) return undefined;

	const [, salt, keyHex] = legacy;
	if (!(salt && keyHex) || keyHex.length % 2 !== 0 || keyHex.length === 0) return undefined;
	const params = { ...LEGACY_PASSWORD_HASH_PARAMS, dkLen: keyHex.length / 2 };
	if (!isValidParams(params)) return undefined;

	return { version: "legacy", params, salt, keyHex };
}

/** scrypt at N=2^17 allocates ~128 MiB, so derivation waits for a shared crypto slot like PIN hashing. */
function deriveKey(password: string, salt: string, params: PasswordHashParams): Promise<Buffer> {
	return withCryptoSlot(() => scryptKey(password, salt, params));
}

function scryptKey(password: string, salt: string, params: PasswordHashParams): Promise<Buffer> {
	return new Promise<Buffer>((resolve, reject) => {
		scrypt(
			password.normalize("NFKC"),
			salt,
			params.dkLen,
			{
				N: params.N,
				r: params.r,
				p: params.p,
				maxmem: 128 * params.N * params.r * 2,
			},
			(error, derivedKey) => {
				if (error) reject(error);
				else resolve(derivedKey);
			},
		);
	});
}

/** Hashes an account password with the current scrypt parameters and an embedded format version. */
export async function hashAccountPassword(password: string): Promise<string> {
	const salt = randomBytes(SALT_BYTES).toString("hex");
	const params = ACCOUNT_PASSWORD_HASH_PARAMS;
	const key = await deriveKey(password, salt, params);

	return `$${HASH_ALGORITHM}$v=${HASH_FORMAT_VERSION}$N=${params.N},r=${params.r},p=${params.p},dkLen=${params.dkLen}$${salt}$${key.toString("hex")}`;
}

/** Verifies a password against either the versioned format or a legacy Better Auth `salt:key` hash. */
export async function verifyAccountPassword({ hash, password }: { hash: string; password: string }): Promise<boolean> {
	const parsed = parsePasswordHash(hash);
	if (!parsed) throw new Error("Invalid password hash");

	const derived = await deriveKey(password, parsed.salt, parsed.params);
	const expected = Buffer.from(parsed.keyHex, "hex");
	if (expected.length !== derived.length) return false;

	return timingSafeEqual(derived, expected);
}

/** Whether a stored password hash should be replaced after a successful verification. */
export function passwordHashNeedsRehash(storedHash: string): boolean {
	const parsed = parsePasswordHash(storedHash);
	if (!parsed) return false;
	if (parsed.version !== HASH_FORMAT_VERSION) return true;

	const current = ACCOUNT_PASSWORD_HASH_PARAMS;

	return (
		parsed.params.N !== current.N || parsed.params.r !== current.r || parsed.params.p !== current.p || parsed.params.dkLen !== current.dkLen
	);
}
