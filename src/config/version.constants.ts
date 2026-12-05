import pkg from "../../package.json";

/**
 * Version of the running server binary — read once from the package.json that
 * ships next to `src/` in both the repository and the release archives.
 */
export const SERVER_VERSION: string = pkg.version;

const [contractMajor = "0", contractMinor = "0"] = pkg.version.split(".");

/**
 * Version of the HTTP/JSON contract this server speaks. Sent in `/health` and
 * `/bootstrap` so clients can detect a contract change without guessing. It follows
 * the minor release line, so patch releases of one minor keep the same contract.
 */
export const API_CONTRACT_VERSION = `${contractMajor}.${contractMinor}.0`;

/** The oldest Bun the server runs on: `engines.bun` without its `>=`. */
export const MIN_BUN_VERSION: string = pkg.engines.bun.replace(">=", "");
