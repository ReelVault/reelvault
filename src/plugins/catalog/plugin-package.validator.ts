import { join } from "node:path";

import { type ErrorCode, isErrorCode, type PluginValidationIssue, type PluginValidationResult } from "@reelvault/sdk/common";

import { validatePluginUiManifest } from "@/plugins/lifecycle/manifest/ui.validator";
import { installDirection } from "@/plugins/lifecycle/plugin.installer";
import { loadPluginManifest, resolvePluginEntry, resolvePluginUiSchemas } from "@/plugins/lifecycle/plugin.manifest";
import { definedParams, DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { isRegularFile } from "@/utils/filesystem/file.utils";
import { requiresNewerServer, serverVersionRequirementMessage } from "@/utils/release/semver.utils";

export interface InstalledVersion {
	id: string;
	version: string;
}

function issue(
	severity: PluginValidationIssue["severity"],
	code: string,
	message: string,
	params?: PluginValidationIssue["params"],
	fallback: ErrorCode = "validation.failed",
): PluginValidationIssue {
	// The SDK issue code is a catalogued ErrorCode; a detailed server code that
	// is not catalogued yet reports under the caller's catalogued fallback while
	// its message and params keep the specific finding.
	const catalogued: ErrorCode = isErrorCode(code) ? code : fallback;

	return { severity, code: catalogued, message, ...(params ? { params } : {}) };
}

/**
 * A domain error keeps its own code and params, so the report can be translated
 * field by field; any other failure is reported under the fallback code.
 */
function issueFromError(severity: PluginValidationIssue["severity"], error: unknown, fallbackCode: ErrorCode): PluginValidationIssue {
	if (error instanceof DomainError) return issue(severity, error.code, error.message, definedParams(error.params), fallbackCode);

	return issue(severity, fallbackCode, errorMessage(error), undefined, fallbackCode);
}

/** Result for an archive that could not be unpacked at all. */
export function archiveValidationFailure(error: unknown): PluginValidationResult {
	return { valid: false, issues: [issueFromError("error", error, "plugin.archive_invalid")] };
}

/**
 * Dry run of an unpacked plugin package: the checks an install and the first load
 * would make, without touching the installed plugins. An `error` blocks the install;
 * a `warning` is reported and does not.
 */
export async function validatePluginPackage(pluginRoot: string, installed: readonly InstalledVersion[]): Promise<PluginValidationResult> {
	let manifest: Awaited<ReturnType<typeof loadPluginManifest>>;
	try {
		manifest = await loadPluginManifest(pluginRoot);
	} catch (error) {
		return { valid: false, issues: [issueFromError("error", error, "plugin.manifest_invalid")] };
	}

	const issues: PluginValidationIssue[] = [];
	if (requiresNewerServer(manifest.minServerVersion)) {
		issues.push(issue("error", "plugin.server_too_old", serverVersionRequirementMessage(manifest.minServerVersion)));
	}

	if (!(await isRegularFile(resolvePluginEntry(pluginRoot, manifest)))) {
		issues.push(issue("error", "plugin.entry_missing", `entry ${manifest.entry} does not exist`));
	}

	// The loader keeps a plugin whose interface manifest is malformed and skips only the interface, so this is a warning.
	const uiManifestPath = join(pluginRoot, "ui.json");
	if (await isRegularFile(uiManifestPath)) {
		try {
			const uiManifest: unknown = JSON.parse(await Bun.file(uiManifestPath).text());
			validatePluginUiManifest(uiManifest);
			// The loader inlines every schemaRef file, so a missing or invalid one fails the load and must fail the dry run too.
			await resolvePluginUiSchemas(pluginRoot, uiManifest);
		} catch (error) {
			issues.push(issueFromError("warning", error, "plugin.ui_manifest_invalid"));
		}
	}

	const installedVersion = installed.find((entry) => entry.id === manifest.id)?.version;
	const direction = installDirection(installedVersion, manifest.version);
	if (direction === "downgrade") {
		issues.push(
			issue(
				"warning",
				"plugin.version_downgrade",
				`version ${installedVersion ?? "unknown"} is installed; this package is ${manifest.version}`,
				{ installed: installedVersion ?? "unknown", version: manifest.version },
			),
		);
	}

	return {
		valid: !issues.some((item) => item.severity === "error"),
		pluginId: manifest.id,
		version: manifest.version,
		...(installedVersion ? { installedVersion } : {}),
		direction,
		issues,
	};
}
