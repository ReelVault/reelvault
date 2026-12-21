import { API_CONTRACT_VERSION as SDK_API_CONTRACT_VERSION } from "@reelvault/sdk/common/contract/version";

import pkg from "../../package.json";

/**
 * Version of the running server binary — read once from the package.json that
 * ships next to `src/` in both the repository and the release archives. This is the
 * release version (until the 1.7.0 bump it is still 1.6.1), not the API contract.
 */
export const SERVER_VERSION: string = pkg.version;

/**
 * The API contract of a given release: `major.minor.0` of its minor line, so patch
 * releases of one minor keep the same contract. Expects a plain semantic version.
 * Only for deriving the contract of an arbitrary release (a web build that predates
 * a declared contract, an update candidate) — never for the contract this server speaks.
 */
export function contractVersionOf(release: string): string {
	const [major = "0", minor = "0"] = release.split(".");

	return `${major}.${minor}.0`;
}

/**
 * Version of the HTTP/JSON contract this server speaks, reported as `apiContractVersion`
 * of `GET /server`. The SDK owns the literal (`common/contract/version`); deriving it from
 * this package's version would lag behind the contract until the release bump.
 */
export const API_CONTRACT_VERSION = SDK_API_CONTRACT_VERSION;

/**
 * The oldest API contract this server still answers, through the 1.6 compat routes. `/health` reports it as
 * `apiContractVersion`, because a 1.6 web page blocks itself whenever that value is newer than its own build:
 * a page built for this contract or a newer one keeps working against this server. Server-owned on purpose
 * (the SDK does not duplicate the floor): stays `1.6.0` through 1.7 and 1.8, and rises only in a release
 * that removes the 1.6 compat routes.
 */
export const OLDEST_SERVED_API_CONTRACT = "1.6.0";

/** The oldest Bun the server runs on: `engines.bun` without its `>=`. */
export const MIN_BUN_VERSION: string = pkg.engines.bun.replace(">=", "");
