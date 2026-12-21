import { hkdfSync } from "node:crypto";

import { env } from "@/config/env.config";
import { HOUR } from "@/config/server/server.constants";
import { constantTimeEquals, createHmac } from "@/utils/crypto/crypto.utils";
import { isRecord } from "@/utils/types/type.utils";

/**
 * Stateless signed links for a cast receiver. The receiver sends no cookies, so the link is the credential: it names one
 * playback session, the media file it plays and the account that minted it, and it expires. The signing key is derived from
 * the server secret with HKDF, so no other token type can be replayed as a cast link.
 *
 * A link is `<base64url payload>.<base64url HMAC-SHA256>`.
 */

/** How long one cast link works. A session that ends ends its links sooner, because every stream request re-checks the session. */
export const CAST_LINK_TTL_MS = 4 * HOUR;

const HKDF_SALT = "reelvault:cast-link:v1";
const HKDF_INFO = "reelvault:cast-link-signing-key";
const SIGNING_KEY_BYTES = 32;
const SEPARATOR = ".";
/** Far above any link this module mints, so an oversized path segment is refused before it is decoded. */
export const MAX_LINK_LENGTH = 1024;
/** The playback-session path that carries a link: everything up to and including the `/cast/` marker. */
const LINK_PATH_PATTERN = /(\/playback-sessions\/[^/]+\/cast\/)[^/]+/;

export interface CastLinkClaims {
	readonly sessionId: string;
	readonly mediaFileId: string;
	/** The account that minted the link. Its stream access is checked again on every playlist fetch. */
	readonly userId: string;
	/** Epoch milliseconds after which the link is refused. */
	readonly expiresAt: number;
}

export type CastLinkVerdict =
	{ readonly status: "valid"; readonly claims: CastLinkClaims } | { readonly status: "expired" } | { readonly status: "invalid" };

let cachedSecret: string | undefined;
let cachedSigningKey: string | undefined;

/** HKDF is a pure function of the secret — memoise the derived key, recomputing when the secret changes. */
function signingKey(): string {
	const secret = env.BETTER_AUTH_SECRET;
	if (cachedSecret === secret && cachedSigningKey) return cachedSigningKey;

	const key = Buffer.from(hkdfSync("sha256", secret, HKDF_SALT, HKDF_INFO, SIGNING_KEY_BYTES)).toString("base64url");
	cachedSecret = secret;
	cachedSigningKey = key;

	return key;
}

function sign(payload: string): string {
	return createHmac("sha256", signingKey()).update(payload).digest("base64url");
}

/** Mints a link. Only the four claims are encoded, whatever else the caller holds. */
export function mintCastLink({ sessionId, mediaFileId, userId, expiresAt }: CastLinkClaims): string {
	const payload = Buffer.from(JSON.stringify({ sessionId, mediaFileId, userId, expiresAt }), "utf8").toString("base64url");

	return `${payload}${SEPARATOR}${sign(payload)}`;
}

function parseClaims(payload: string): CastLinkClaims | undefined {
	let value: unknown;
	try {
		value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
	} catch {
		return undefined;
	}

	if (!isRecord(value)) return undefined;

	const { sessionId, mediaFileId, userId, expiresAt } = value;
	if (typeof sessionId !== "string" || typeof mediaFileId !== "string" || typeof userId !== "string" || typeof expiresAt !== "number") {
		return undefined;
	}

	return { sessionId, mediaFileId, userId, expiresAt };
}

/**
 * Checks the signature before any claim is read, so a forged link is reported as invalid whatever its expiry says.
 * `now` is epoch milliseconds.
 */
export function verifyCastLink(link: string, now: number): CastLinkVerdict {
	if (link.length > MAX_LINK_LENGTH) return { status: "invalid" };

	const parts = link.split(SEPARATOR);
	const [payload, signature] = parts;
	if (parts.length !== 2 || !payload || !signature) return { status: "invalid" };
	if (!constantTimeEquals(signature, sign(payload))) return { status: "invalid" };

	const claims = parseClaims(payload);
	if (!claims) return { status: "invalid" };
	if (claims.expiresAt <= now) return { status: "expired" };

	return { status: "valid", claims };
}

/** A request path with the link replaced by a placeholder, so logs and error bodies never carry a bearer credential. */
export function redactCastLinkPath(path: string): string {
	// The pattern can only match a cast route; every other request path skips the regex.
	if (!path.includes("/cast/")) return path;

	return path.replace(LINK_PATH_PATTERN, "$1:link");
}
