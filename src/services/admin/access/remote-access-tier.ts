import { isIP } from "node:net";

import type { RemoteAccessCheck } from "@reelvault/sdk/common";

import { isLocalClientAddress } from "@/utils/http/client-ip.utils";

/**
 * Deployment tiers, decided from the public URL alone:
 * - `quick`: no public URL, or plain HTTP on a private address (one PC, HTTP on the LAN);
 * - `home_https`: HTTPS on a private or local name (local DNS, reverse proxy with a local CA);
 * - `remote`: a public name, reached from outside (WireGuard and a domain).
 */
type DeploymentTier = "quick" | "home_https" | "remote";

/** Id of the check that names the tier. The web client reads the tier from it and does not render it as a row. */
const DEPLOYMENT_TIER_CHECK_ID = "deployment-tier";
const DEPLOYMENT_TIER_CODE = "remote_access.deployment_tier";

/**
 * Name suffixes that resolve only on a home network. A single-label name (`reelvault`) is local too, because the public DNS
 * does not serve it.
 */
const LOCAL_NAME_SUFFIXES: readonly string[] = [".local", ".lan", ".home", ".home.arpa", ".internal", ".localdomain"];

const PROXY_TIER_CHECK_IDS: readonly string[] = ["public-url", "https", "bind-host", "trusted-proxy", "reachable"];

/** The checks each tier shows. Quick omits public URL/HTTPS/reachability, but still warns when a loopback bind sits behind an undeclared proxy. */
const TIER_CHECK_IDS: Readonly<Record<DeploymentTier, readonly string[]>> = {
	quick: ["bind-host", "trusted-proxy"],
	home_https: PROXY_TIER_CHECK_IDS,
	remote: PROXY_TIER_CHECK_IDS,
};

function isPrivateHost(hostname: string): boolean {
	const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
	if (isIP(bare) !== 0) return isLocalClientAddress(bare);
	if (!bare.includes(".")) return true;

	return LOCAL_NAME_SUFFIXES.some((suffix) => bare.endsWith(suffix));
}

/**
 * The tier a public URL places the server in. A missing URL is Quick. A URL that does not parse is Remote, the stricter
 * tier, so its HTTPS and proxy checks still show.
 */
export function classifyDeploymentTier(publicUrl: string | null): DeploymentTier {
	if (publicUrl === null) return "quick";

	let url: URL;
	try {
		url = new URL(publicUrl);
	} catch {
		return "remote";
	}

	if (!isPrivateHost(url.hostname)) return "remote";

	return url.protocol === "https:" ? "home_https" : "quick";
}

/**
 * The checks for the tier the configuration matches, led by a check that names the tier. Checks outside the tier are
 * dropped, so the admin panel shows one tier and nothing else.
 */
export function applyDeploymentTier(input: { publicUrl: string | null; checks: readonly RemoteAccessCheck[] }): RemoteAccessCheck[] {
	const tier = classifyDeploymentTier(input.publicUrl);
	const tierIds = new Set(TIER_CHECK_IDS[tier]);
	const marker: RemoteAccessCheck = { id: DEPLOYMENT_TIER_CHECK_ID, ok: null, code: DEPLOYMENT_TIER_CODE, params: { tier } };

	return [marker, ...input.checks.filter((check) => tierIds.has(check.id))];
}
