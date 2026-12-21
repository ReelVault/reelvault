import { symmetricDecrypt } from "better-auth/crypto";

import { env } from "@/config/env.config";
import { decryptSecret, encryptSecret } from "@/utils/crypto/secret-crypto.utils";

/**
 * Storage codec for the two-factor backup codes better-auth keeps in the
 * database. The codes are sealed with a key of their own (derived from the
 * server secret under a dedicated HKDF info), never with the raw auth secret
 * that signs sessions; the field context is bound into the payload as well.
 */

const BACKUP_CODES_KEY_INFO = "reelvault:2fa-backup-codes:v1";
const BACKUP_CODES_CONTEXT = "2fa-backup-codes";
/** The payload version this codec writes; anything else is a value from an earlier better-auth default. */
const SEALED_PREFIX = "v2.";

/** `storeBackupCodes.encrypt`: seals the JSON list of codes for storage. */
export function sealBackupCodes(codesJson: string): Promise<string> {
	return Promise.resolve(
		encryptSecret(codesJson, env.BETTER_AUTH_SECRET, { context: BACKUP_CODES_CONTEXT, keyInfo: BACKUP_CODES_KEY_INFO }),
	);
}

/**
 * `storeBackupCodes.decrypt`: opens a stored list of codes. Values written
 * before this codec existed are sealed by better-auth under the raw auth
 * secret; they still open here and are re-sealed in the new format the next
 * time a code is verified (better-auth stores the remaining list again).
 */
export async function openBackupCodes(stored: string): Promise<string> {
	if (stored.startsWith(SEALED_PREFIX)) {
		return decryptSecret(stored, env.BETTER_AUTH_SECRET, { context: BACKUP_CODES_CONTEXT, keyInfo: BACKUP_CODES_KEY_INFO });
	}

	return await symmetricDecrypt({ key: env.BETTER_AUTH_SECRET, data: stored });
}

/**
 * How many backup codes are left in the stored list.
 * Returns `null` when the record cannot be read (wrong secret or a damaged value); the codes are never returned.
 */
export async function countEncryptedBackupCodes(encrypted: string): Promise<number | null> {
	try {
		const codes: unknown = JSON.parse(await openBackupCodes(encrypted));

		return Array.isArray(codes) ? codes.length : null;
	} catch {
		return null;
	}
}
