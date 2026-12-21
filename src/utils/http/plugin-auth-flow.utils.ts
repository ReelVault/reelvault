import type { PluginAuthBeginResult } from "@reelvault/sdk/plugin";

import { env } from "@/config/env.config";
import { constantTimeEquals, createHmac } from "@/utils/crypto/crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isSecureRequest } from "@/utils/http/cookie-scheme.utils";

/** Binds a plugin redirect/device flow challenge to the browser that started it. */
export const PLUGIN_AUTH_FLOW_COOKIE = "rv_plugin_auth_flow";
const PLUGIN_AUTH_FLOW_COOKIE_PATH = "/v1/auth/providers";
const REDIRECT_FLOW_TTL_SECONDS = 60;
const MAX_FLOW_COOKIE_AGE_SECONDS = 3600;

/** The unguessable challenge key the pending map is addressed by, bound into the signed cookie. */
export function pluginAuthFlowKey(challenge: Pick<PluginAuthBeginResult, "type"> & { state?: string; deviceCode?: string }): string {
	return challenge.type === "device" ? (challenge.deviceCode ?? "") : (challenge.state ?? "");
}

/** HMAC of the provider and its single-use challenge key; a sibling subdomain cannot mint it. */
export function pluginAuthFlowSignature(providerId: string, key: string): string {
	return createHmac("sha256", env.BETTER_AUTH_SECRET).update(`plugin-auth-flow\0${providerId}\0${key}`).digest("base64url");
}

/** `Set-Cookie` value for a begin response: HttpOnly, SameSite=Lax, scheme-aware Secure, host-only. */
export function buildPluginAuthFlowCookieHeader(providerId: string, challenge: PluginAuthBeginResult, request: Request): string {
	const signature = pluginAuthFlowSignature(providerId, pluginAuthFlowKey(challenge));
	let ttlSeconds = REDIRECT_FLOW_TTL_SECONDS;
	if (challenge.type === "device") {
		ttlSeconds = Math.min(Math.max(Math.ceil(challenge.expiresIn), REDIRECT_FLOW_TTL_SECONDS), MAX_FLOW_COOKIE_AGE_SECONDS);
	}
	const parts = [
		`${PLUGIN_AUTH_FLOW_COOKIE}=${signature}`,
		`Path=${PLUGIN_AUTH_FLOW_COOKIE_PATH}`,
		"HttpOnly",
		"SameSite=Lax",
		`Max-Age=${ttlSeconds}`,
	];
	if (isSecureRequest(request)) parts.push("Secure");

	return parts.join("; ");
}

function readCookie(request: Request, name: string): string | undefined {
	const header = request.headers.get("cookie");
	if (!header) return undefined;

	for (const segment of header.split(";")) {
		const separator = segment.indexOf("=");
		if (separator === -1) continue;
		if (segment.slice(0, separator).trim() === name) return segment.slice(separator + 1).trim();
	}

	return undefined;
}

/**
 * Requires the signed flow cookie issued by begin for this provider and challenge
 * key. Without it, a victim's browser could complete a challenge an attacker
 * started (login CSRF) because the callback arrives from a trusted origin.
 */
export function assertPluginAuthFlowCookie(
	request: Request,
	providerId: string,
	key: string,
	invalidCode: "auth.plugin_state_invalid" | "auth.plugin_device_code_invalid",
): void {
	const actual = readCookie(request, PLUGIN_AUTH_FLOW_COOKIE);
	const expected = pluginAuthFlowSignature(providerId, key);
	if (!(actual && constantTimeEquals(actual, expected))) {
		throw new DomainError("validation", "Flow challenge does not belong to this browser", { code: invalidCode });
	}
}
