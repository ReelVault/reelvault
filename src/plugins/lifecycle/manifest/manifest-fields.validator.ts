import { isAbsolute, resolve } from "node:path";

import type { ErrorCode } from "@reelvault/sdk/common";
import { PLUGIN_UI_ID_PATTERN } from "@reelvault/sdk/plugin";

import { DomainError, type DomainErrorParams } from "@/utils/errors/domain.errors";
import { isSubpath } from "@/utils/filesystem/path.utils";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";

/** The one constructor for manifest/UI validation errors: a stable code plus optional interpolation params. */
export function validationError(code: ErrorCode, message: string, params?: DomainErrorParams): DomainError {
	return new DomainError("validation", message, { code, ...(params === undefined ? {} : { params }) });
}

/** Matches an absolute URL scheme prefix (`javascript:`, `data:`, `https:` …). */
const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;

export function assertOptionalType(value: unknown, type: "boolean" | "number", subject: string): void {
	if (value !== undefined && typeof value !== type)
		throw new DomainError("validation", `Plugin ui.json ${subject} must be a ${type}`, {
			code: "plugin.ui.field_invalid",
			params: { field: subject },
		});
}

export function assertOptionalStringArray(value: unknown, field: string): void {
	if (value === undefined) return;

	if (!Array.isArray(value) || value.some((item) => !isNonEmptyString(item))) {
		throw new DomainError("validation", `Plugin ui.json ${field} must be an array of strings`, {
			code: "plugin.ui.string_array_invalid",
			params: { field },
		});
	}
}

export function assertUiId(value: unknown, field: string): asserts value is string {
	assertNonEmptyString(value, field);
	if (!PLUGIN_UI_ID_PATTERN.test(value))
		throw new DomainError("validation", `Plugin ui.json ${field} has unsupported characters: ${value}`, {
			code: "plugin.ui.characters_unsupported",
			params: { field, value },
		});
}

export function optionalUiId(value: unknown, field: string): string | undefined {
	if (value === undefined) return undefined;

	assertUiId(value, field);

	return value;
}

export function assertLocalizedText(value: unknown, field: string): void {
	if (isNonEmptyString(value)) return;

	if (!isRecord(value))
		throw new DomainError("validation", `Plugin ui.json ${field} must be a string or a locale map`, {
			code: "plugin.ui.locale_text_invalid",
			params: { field },
		});

	const entries = Object.entries(value);
	if (entries.length === 0)
		throw new DomainError("validation", `Plugin ui.json ${field} locale map must not be empty`, {
			code: "plugin.ui.field_empty",
			params: { field },
		});

	for (const [locale, text] of entries) {
		if (!(isNonEmptyString(locale) && isNonEmptyString(text))) {
			throw new DomainError("validation", `Plugin ui.json ${field} locale map values must be non-empty strings`, {
				code: "plugin.ui.locale_text_invalid",
				params: { field },
			});
		}
	}
}

export function assertOptionalStringRecord(value: unknown, field: string): void {
	if (value === undefined) return;

	if (!isRecord(value) || Object.values(value).some((item) => !isNonEmptyString(item))) {
		throw new DomainError("validation", `Plugin ui.json ${field} must be a map of non-empty strings`, {
			code: "plugin.ui.field_invalid",
			params: { field },
		});
	}
}

/**
 * A dialog reference must name a dialog declared in the same ui.json. Callers
 * that have not collected the declared ids yet skip the check.
 */
export function assertKnownDialog(dialog: string, dialogIds: ReadonlySet<string> | undefined, field: string): void {
	if (!dialogIds || dialogIds.has(dialog)) return;

	throw new DomainError("validation", `Plugin ui.json ${field} references unknown dialog '${dialog}'`, {
		code: "plugin.ui.dialog_unknown",
		params: { dialog },
	});
}

const ALLOWED_HREF_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

/**
 * Allows only site-relative paths or absolute http(s) URLs. Blocks
 * `javascript:`, `data:`, protocol-relative `//host` and similar schemes a
 * plugin-authored action could otherwise use to execute code or navigate out.
 */
export function assertSafeHref(value: unknown, field: string): asserts value is string {
	assertNonEmptyString(value, field);
	if (value.startsWith("//") || value.startsWith("\\")) {
		throw new DomainError("validation", `Plugin ui.json ${field} must not be protocol-relative`, {
			code: "plugin.ui.url_invalid",
			params: { field },
		});
	}

	if (value.startsWith("/")) return;

	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch (error) {
		throw new DomainError("validation", `Plugin ui.json ${field} must be an absolute http(s) URL or a site-relative path`, {
			cause: error,
			code: "plugin.ui.url_invalid",
			params: { field },
		});
	}

	if (!ALLOWED_HREF_PROTOCOLS.has(parsed.protocol)) {
		throw new DomainError("validation", `Plugin ui.json ${field} uses an unsupported URL scheme: ${parsed.protocol}`, {
			code: "plugin.ui.url_invalid",
			params: { field },
		});
	}
}

/**
 * A plugin API path is mounted under `/v1/plugins/<pluginId>/`; reject absolute
 * URLs, `..` traversal, query/fragment and backslashes that would let a schema
 * call arbitrary host endpoints. Templated segments stay allowed — the client
 * re-validates the resolved path at request time.
 */
export function assertSafePluginSubPath(value: unknown, field: string): asserts value is string {
	assertNonEmptyString(value, field);
	const withoutLeading = value.startsWith("/") ? value.slice(1) : value;
	if (
		withoutLeading.startsWith("/") ||
		withoutLeading.includes("..") ||
		value.includes("\\") ||
		value.includes("?") ||
		value.includes("#") ||
		URL_SCHEME_PREFIX.test(value)
	) {
		throw new DomainError("validation", `Plugin ui.json ${field} must be a relative plugin path without traversal or query`, {
			code: "plugin.ui.path_invalid",
			params: { field },
		});
	}
}

type FieldErrorProblem = "not_string" | "not_array" | "path_invalid" | "path_escapes" | "duplicates";

/** Every field problem has a catalogued code in both vocabularies; a new problem must add both. */
const FIELD_ERROR_CODES = {
	manifest: {
		not_string: "plugin.field_not_string",
		not_array: "plugin.field_not_array",
		path_invalid: "plugin.field_path_invalid",
		path_escapes: "plugin.field_path_escapes",
		duplicates: "plugin.field_duplicates",
	},
	ui: {
		not_string: "plugin.ui.field_not_string",
		not_array: "plugin.ui.field_not_array",
		path_invalid: "plugin.ui.field_path_invalid",
		path_escapes: "plugin.ui.field_path_escapes",
		duplicates: "plugin.ui.field_duplicates",
	},
} as const satisfies Record<"manifest" | "ui", Record<FieldErrorProblem, ErrorCode>>;

/**
 * A failure on one field. Interface fields (`ui.*`) are read from ui.json and get the `plugin.ui.*`
 * codes; every other field is read from plugin.json.
 */
function fieldError(field: string, problem: FieldErrorProblem, reason: string): DomainError {
	const interfaceField = field.startsWith("ui.");

	return new DomainError("validation", `Plugin ${interfaceField ? "ui.json" : "manifest"} ${field} ${reason}`, {
		code: FIELD_ERROR_CODES[interfaceField ? "ui" : "manifest"][problem],
		params: { field },
	});
}

export function assertNonEmptyString(value: unknown, field: string): asserts value is string {
	if (!isNonEmptyString(value)) throw fieldError(field, "not_string", "must be a non-empty string");
}

export function assertRelativeString(value: unknown, field: string): asserts value is string {
	assertNonEmptyString(value, field);
	if (isAbsolute(value) || !value.startsWith("./")) {
		throw fieldError(field, "path_invalid", "must be a relative path starting with './'");
	}
}

function hasControlCharacters(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
	}

	return false;
}

/**
 * A relative path confined to its root: an optional `./` prefix, then segments
 * that are never `.`/`..` — raw or percent-encoded (`%2e%2e`, `.%2e`) — and
 * never smuggle a separator (`%2f`, `%5c`) or a control. Unlike `schemaRef`,
 * the UI entry is never resolved against the plugin directory on the server
 * (the host builds an asset URL from it), so confinement is enforced here.
 */
export function assertConfinedRelativeString(value: unknown, field: string): asserts value is string {
	assertNonEmptyString(value, field);
	if (!isConfinedRelativePath(value)) {
		throw fieldError(field, "path_invalid", "must be a confined relative path without traversal");
	}
}

function isConfinedRelativePath(value: string): boolean {
	if (isAbsolute(value) || value.startsWith("/") || value.includes("\\") || hasControlCharacters(value)) return false;

	const rest = value.startsWith("./") ? value.slice(2) : value;
	if (rest === "") return false;

	for (const segment of rest.split("/")) {
		if (segment === "") return false;

		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			return false;
		}
		if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || hasControlCharacters(decoded))
			return false;
	}

	return true;
}

export function resolvePluginPath(pluginDir: string, path: string, field: string): string {
	const root = resolve(pluginDir);
	const resolvedPath = resolve(root, path);
	if (!isSubpath(resolvedPath, root)) {
		throw fieldError(field, "path_escapes", `escapes plugin directory: ${path}`);
	}

	return resolvedPath;
}

export function assertStringArray(value: unknown, field: string): asserts value is string[] {
	if (!Array.isArray(value) || value.some((item) => !isNonEmptyString(item))) {
		throw fieldError(field, "not_array", "must be an array of non-empty strings");
	}
}

export function assertUnique(values: string[], field: string): void {
	if (new Set(values).size !== values.length) throw fieldError(field, "duplicates", "must not contain duplicates");
}
