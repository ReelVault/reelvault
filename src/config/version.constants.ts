import pkg from "../../package.json";

/**
 * Version of the running server binary — read once from the package.json that
 * ships next to `src/` in both the repository and the release archives.
 */
export const SERVER_VERSION: string = pkg.version;

/**
 * The API contract of a release: `major.minor.0` of its minor line, so patch
 * releases of one minor keep the same contract. Expects a plain semantic version.
 */
export function contractVersionOf(release: string): string {
	const [major = "0", minor = "0"] = release.split(".");

	return `${major}.${minor}.0`;
}

/**
 * Version of the HTTP/JSON contract this server speaks. Sent in `/health` and
 * `/bootstrap` so clients can detect a contract change without guessing.
 */
export const API_CONTRACT_VERSION = contractVersionOf(pkg.version);

/** The oldest Bun the server runs on: `engines.bun` without its `>=`. */
export const MIN_BUN_VERSION: string = pkg.engines.bun.replace(">=", "");
