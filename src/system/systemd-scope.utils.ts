// blocks: ok-file — reads small marker files
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type SystemdScope = "user" | "system";

/** The installer registers a user unit with this exact name. */
function systemdServiceFile(): string {
	return join(homedir(), ".config", "systemd", "user", "reelvault.service");
}

function systemdServiceRegistered(): boolean {
	return existsSync(systemdServiceFile());
}

/** A system-wide install registers the unit with the system manager instead of the user manager. */
function systemdSystemServiceFile(): string {
	return "/etc/systemd/system/reelvault.service";
}

export function detectSystemdScope(): SystemdScope | null {
	if (systemdServiceRegistered()) return "user";
	if (existsSync(systemdSystemServiceFile())) return "system";

	return null;
}
