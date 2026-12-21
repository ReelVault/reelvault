import type { AdminUpdateContractCompatibility } from "@reelvault/sdk/common";

import { isNewerVersion, isValidSemver } from "@/utils/release/semver.utils";

/** How two API contract versions compare. `server_newer` means the web UI must be updated; `web_newer` means the server must be updated. */
export type ContractOrder = "matching" | "server_newer" | "web_newer";

type ContractMismatch = Exclude<ContractOrder, "matching">;

const MISMATCH_MESSAGES: Record<ContractMismatch, string> = {
	server_newer: "The installed web UI speaks an older API contract than this server; update the web UI",
	web_newer: "The installed web UI speaks a newer API contract than this server; update the server",
};

/**
 * Compares two contract versions as semantic versions, so `1.10.0` is newer than `1.9.0`. Null when either side
 * is not a plain semantic version: such a value cannot prove a match or a mismatch.
 */
export function compareContracts(serverContract: string, webContract: string): ContractOrder | null {
	if (!(isValidSemver(serverContract) && isValidSemver(webContract))) return null;
	if (isNewerVersion(serverContract, webContract)) return "server_newer";
	if (isNewerVersion(webContract, serverContract)) return "web_newer";

	return "matching";
}

/**
 * The compatibility the update status reports. A combined install that is replacing both components reports
 * `updating`. Otherwise the server's contract is compared with the installed web UI's; when that contract is
 * unknown the field is left out, and the web client keeps its exact-match check.
 */
export function contractCompatibilityOf(input: {
	serverContract: string;
	webContract: string | null;
	combinedInstallRunning: boolean;
}): AdminUpdateContractCompatibility | undefined {
	if (input.combinedInstallRunning) return "updating";
	if (input.webContract === null) return undefined;

	return compareContracts(input.serverContract, input.webContract) ?? undefined;
}

export interface ContractMismatchWarning {
	message: string;
	params: { serverContract: string; webContract: string; compatibility: ContractMismatch };
}

/**
 * The boot-time log line for a server and an installed web UI that speak different contracts. Null when they
 * match, when the web UI's contract is unknown, or when either value is not a semantic version. Boot continues
 * either way; the line only tells the operator what to update.
 */
export function contractMismatchWarning(serverContract: string, webContract: string | null): ContractMismatchWarning | null {
	if (webContract === null) return null;

	const order = compareContracts(serverContract, webContract);
	if (order === null || order === "matching") return null;

	return { message: MISMATCH_MESSAGES[order], params: { serverContract, webContract, compatibility: order } };
}
