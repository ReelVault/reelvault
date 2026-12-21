// blocks: ok-file — reads small marker files
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { resolveInstallRoot } from "@/config/install-root.config";
import { detectSystemdScope, type SystemdScope } from "@/system/systemd-scope.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isRecord } from "@/utils/types/type.utils";

export { detectSystemdScope, type SystemdScope };

export type UpdateInstallType = "archive" | "docker" | "dev";
export type UpdateFlavor = "default" | "full";
export type UpdateComponent = "server" | "web";

export const SERVER_DIR_NAMES = ["server", "bun", "bin"] as const;
export const LAUNCHER_FILE_NAMES = ["start.sh", "start.bat"] as const;
export const WEB_DIR_NAMES = ["web"] as const;

/** Directory that holds the swapped-out previous version after an update. */
export const PREVIOUS_DIR = ".previous";
/** Per-component marker files inside PREVIOUS_DIR carrying the replaced versions. */
export const SERVER_VERSION_MARKER = "SERVER_VERSION";
export const WEB_VERSION_MARKER = "WEB_VERSION";
/** Per-component metadata written beside the version marker (contract, schema and linked backup). */
export const SERVER_META_MARKER = "SERVER_META.json";
export const WEB_META_MARKER = "WEB_META.json";
/** Present only while a POSIX swap is moving trees; a leftover at boot means the swap was interrupted. */
export const SERVER_SWAP_MARKER = "SERVER_SWAP";
export const WEB_SWAP_MARKER = "WEB_SWAP";
/** Scratch directory a downloaded release is extracted into before the swap. */
export const STAGING_DIR = ".update-staging";
/** Windows keeps the extracted release here until the post-exit swap script runs. */
export const PENDING_DIR = ".update-pending";
/** Discard area for the displaced version during a rollback; removed on next boot. */
export const DISCARD_DIR = ".update-discard";

/**
 * Root of the application layout: `<root>/server`, `<root>/web`, `<root>/bun`.
 * Shared with the plugin SDK shim (see `install-root.config.ts`): a source run
 * walks up to the server manifest (the repo root in a checkout, the parent of
 * `server/` in a release), while a compiled executable takes the launcher's
 * explicit root or its working directory, because Bun's virtual module root
 * cannot describe the installation on disk. A checkout has no `bun/` beside
 * the server, so it still detects as "dev".
 */
export { resolveInstallRoot };

export type ContainerRuntime = "docker" | "podman";

export interface UpdateEnvironment {
	/** Container engine the server runs in; null on a bare host. */
	container: ContainerRuntime | null;
	/** Runs without root: a rootless Podman container, or a non-root process on the host. */
	rootless: boolean;
	/** Where the reelvault unit is registered: the user manager or the system manager. */
	systemd: SystemdScope | null;
}

/** Podman writes this marker into every container it starts; Docker writes `/.dockerenv` instead. */
const PODMAN_MARKER_FILE = "/run/.containerenv";
const ROOTLESS_MARKER_REGEX = /^rootless=1$/m;

export function detectContainerRuntime(exists: (path: string) => boolean = existsSync): ContainerRuntime | null {
	if (exists("/.dockerenv")) return "docker";
	if (exists(PODMAN_MARKER_FILE)) return "podman";

	return null;
}

/** Podman records `rootless=1` in the marker for containers started without root on the host. */
export function isRootlessMarker(markerContents: string): boolean {
	return ROOTLESS_MARKER_REGEX.test(markerContents);
}

function readPodmanMarker(): string {
	try {
		return readFileSync(PODMAN_MARKER_FILE, "utf8");
	} catch {
		return "";
	}
}

export function detectRootless(container: ContainerRuntime | null): boolean {
	if (container === "podman") return isRootlessMarker(readPodmanMarker());

	return typeof process.getuid === "function" && process.getuid() !== 0;
}

/** `container` defaults to the host's runtime; tests pass it so the result does not depend on the machine running them. */
export function detectInstallType(
	root = resolveInstallRoot(),
	container: ContainerRuntime | null = detectContainerRuntime(),
): UpdateInstallType {
	// Container installs (Docker or Podman) ship as images: the panel cannot replace the files in place.
	if (container) return "docker";
	if (existsSync(join(root, "bun")) && existsSync(join(root, "server", "package.json"))) return "archive";

	return "dev";
}

/** `-full` bundles install a static ffmpeg pair into `<root>/bin`. */
export function detectFlavor(root = resolveInstallRoot()): UpdateFlavor {
	return existsSync(join(root, "bin", "ffmpeg")) ? "full" : "default";
}

/**
 * Version of the web UI installed at `<root>/web` — the copy an update
 * actually replaces (the served APP_WEB_DIST may point elsewhere).
 */
export function readInstalledWebVersion(root: string): string | null {
	return readInstalledWebVersionRecord(root)?.version ?? null;
}

/** The installed web build's version and declared API contract, read from `<root>/web/version.json`. */
export function readInstalledWebVersionRecord(root: string): { version: string | null; apiContractVersion: string | null } | null {
	const marker = join(root, "web", "version.json");
	if (!existsSync(marker)) return null;

	try {
		const parsed = safeParseJson(readFileSync(marker, "utf8"));
		if (!isRecord(parsed)) return null;

		return {
			version: typeof parsed.version === "string" ? parsed.version : null,
			apiContractVersion: typeof parsed.apiContractVersion === "string" ? parsed.apiContractVersion : null,
		};
	} catch {
		return null;
	}
}

/** Release version of the server layout at `<root>/server/package.json`; null when the layout is missing or unreadable. */
export function readInstalledServerVersion(root: string): string | null {
	try {
		const manifest = safeParseJson(readFileSync(join(root, "server", "package.json"), "utf8"));
		if (isRecord(manifest) && typeof manifest.version === "string" && manifest.version.length > 0) return manifest.version;
	} catch {
		// Missing layout — the caller decides its fallback.
	}

	return null;
}

/**
 * File and directory names an update of the given component moves aside and
 * replaces. The server set also owns `bin/` (bundled ffmpeg) — a server
 * archive never carries one, so an existing `bin/` stays live across updates.
 */
export function componentNames(component: UpdateComponent): readonly string[] {
	return component === "server" ? [...SERVER_DIR_NAMES, ...LAUNCHER_FILE_NAMES] : WEB_DIR_NAMES;
}

/**
 * A rollback point exists only when the version marker has at least one backed-up tree behind it:
 * a marker is written before the live set moves, so a marker alone (a stopped swap, or a first web
 * install with no live dist) describes nothing that could be restored. One directory listing
 * answers both checks instead of a stat per candidate name.
 */
export function isPreviousVersionPresent(component: UpdateComponent, root = resolveInstallRoot()): boolean {
	let entries: string[];
	try {
		entries = readdirSync(join(root, PREVIOUS_DIR));
	} catch {
		return false;
	}

	return entries.includes(componentMarkerName(component)) && componentNames(component).some((name) => entries.includes(name));
}

export function componentMarkerName(component: UpdateComponent) {
	return component === "server" ? SERVER_VERSION_MARKER : WEB_VERSION_MARKER;
}

export function componentMetaMarkerName(component: UpdateComponent) {
	return component === "server" ? SERVER_META_MARKER : WEB_META_MARKER;
}

export function componentSwapMarkerName(component: UpdateComponent) {
	return component === "server" ? SERVER_SWAP_MARKER : WEB_SWAP_MARKER;
}

export function describeUpdateEnvironment(): UpdateEnvironment {
	const container = detectContainerRuntime();

	return { container, rootless: detectRootless(container), systemd: detectSystemdScope() };
}
