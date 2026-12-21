import { isNullish, isRecord } from "@/utils/types/type.utils";

const SENSITIVE_LOG_KEY = /(authorization|cookie|password|secret|token|api[-_]?key|access[-_]?token|refresh[-_]?token|storage[-_]?key)/i;

/**
 * Key names that are a credential on their own. Matched per camelCase/separator
 * segment ("profilePin", "pin_hash") so ordinary words that merely contain the
 * letters ("mapping", "spinner") stay readable.
 */
const SENSITIVE_LOG_SEGMENTS = new Set(["pin", "passphrase", "credential", "credentials", "signature", "privatekey"]);

/** Splits a key into its camelCase and separator-delimited words. */
const KEY_SEGMENT_SEPARATOR = /[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/;

/** The separator run between those words, matched in place by the prefilter. */
const KEY_SEPARATOR_RUN = "[^A-Za-z0-9]*";

/** One word as case-insensitive ASCII letter classes, with the separator run allowed between them. */
function toSeparatedLetters(word: string): string {
	const letters: string[] = [];
	for (const letter of word) letters.push(`[${letter}${letter.toUpperCase()}]`);

	return letters.join(KEY_SEPARATOR_RUN);
}

/**
 * Cheap necessary condition for a segment hit: every hit word, including one
 * split across two adjacent segments, is contiguous once the separators are gone.
 * Each letter matches in either ASCII case between separator runs, so the key is
 * never collapsed or lowercased: unicode lowercase can insert letters
 * (İ → i + combining dot), which would stop a split word from rejoining ("piİn").
 * Derived from the set so a new sensitive word cannot leave the prefilter behind.
 * Ordinary keys reject here without paying for the split below.
 */
const SENSITIVE_LOG_WORD_PREFILTER = new RegExp([...SENSITIVE_LOG_SEGMENTS].map((word) => toSeparatedLetters(word)).join("|"));

// Redaction only rewrites `Bearer <token>` and `kw=<value>` forms. The keyword prefilter is
// case-insensitive so case variants ("PASSWORD=x", "BEARER x") are redacted too; benign
// strings that merely contain the words (e.g. "keyboard") still skip the deep clone because
// the string predicate below requires an actual credential assignment.
const SENSITIVE_KEYWORD_RE = /Bearer|token|password|secret|key/i;
const SENSITIVE_STRING_RE = /Bearer\s+[^\s]+|(?:password|token|secret|api[-_]?key)=[^&\s]+/i;

const BEARER_REDACT = /(Bearer\s+)[^\s]+/gi;
const SECRET_REDACT = /((?:password|token|secret|api[-_]?key)=)[^&\s]+/gi;

const MAX_SANITIZE_DEPTH = 8;

function isSensitiveKey(key: string | undefined): boolean {
	if (key === undefined || key === "") return false;
	if (SENSITIVE_LOG_KEY.test(key)) return true;
	if (!SENSITIVE_LOG_WORD_PREFILTER.test(key)) return false;

	const segments = key
		.split(KEY_SEGMENT_SEPARATOR)
		.filter((segment) => segment.length > 0)
		.map((segment) => segment.toLowerCase());

	return segments.some(
		(segment, index) => SENSITIVE_LOG_SEGMENTS.has(segment) || SENSITIVE_LOG_SEGMENTS.has(segment + (segments[index + 1] ?? "")),
	);
}

/** True only for strings the redaction patterns actually rewrite — benign values like "keyboard" no longer force a clone. */
function isSensitiveString(value: string): boolean {
	return SENSITIVE_KEYWORD_RE.test(value) && SENSITIVE_STRING_RE.test(value);
}

export function sanitizeLogValue<T>(value: T, key?: string): T;

export function sanitizeLogValue(value: unknown, key?: string): unknown {
	if (!needsSanitization(value, key, null, 0)) {
		return value;
	}

	return sanitizeLogValueInner(value, key, new WeakSet(), 0);
}

function needsSanitization(value: unknown, key: string | undefined, seen: WeakSet<object> | null, depth: number): boolean {
	if (isSensitiveKey(key)) return true;

	if (isNullish(value)) return false;

	if (typeof value === "number" || typeof value === "boolean" || typeof value === "symbol" || typeof value === "bigint") return false;

	if (value instanceof Error) return true;

	if (typeof value === "string") {
		return isSensitiveString(value);
	}

	// Past the depth limit the slow path replaces the object with "[MaxDepth]", so it must run
	// here; returning false would log the subtree raw, secrets included.
	if (depth >= MAX_SANITIZE_DEPTH) return true;

	if (Array.isArray(value)) return arrayNeedsSanitization(value, seen, depth);

	if (isRecord(value)) return recordNeedsSanitization(value, seen, depth);

	return false;
}

/** True when any item of the array needs sanitizing. */
function arrayNeedsSanitization(value: readonly unknown[], seen: WeakSet<object> | null, depth: number): boolean {
	const seenSet = seen ?? new WeakSet<object>();
	if (seenSet.has(value)) return false;

	seenSet.add(value);
	for (const item of value) {
		if (needsSanitization(item, undefined, seenSet, depth + 1)) {
			seenSet.delete(value);

			return true;
		}
	}

	seenSet.delete(value);

	return false;
}

/** True when any value of the record needs sanitizing. */
function recordNeedsSanitization(value: Record<string, unknown>, seen: WeakSet<object> | null, depth: number): boolean {
	const seenSet = seen ?? new WeakSet<object>();
	if (seenSet.has(value)) return false;

	seenSet.add(value);

	for (const entryKey of Object.keys(value)) {
		const entryValue: unknown = value[entryKey];
		if (needsSanitization(entryValue, entryKey, seenSet, depth + 1)) {
			seenSet.delete(value);

			return true;
		}
	}

	seenSet.delete(value);

	return false;
}

function sanitizeError(error: Error, seen: WeakSet<object>, depth: number): Record<string, unknown> {
	// The cause chain carries the actionable detail (e.g. the raw SQLite
	// message behind a wrapped DrizzleQueryError) — without it, logged
	// failures stop at "Failed query" and are undiagnosable.
	const cause = "cause" in error ? (error as { cause?: unknown }).cause : undefined;
	const code: unknown = Reflect.get(error, "code");
	const category: unknown = Reflect.get(error, "category");
	const params: unknown = Reflect.get(error, "params");
	const details: unknown = Reflect.get(error, "details");

	return {
		name: error.name,
		message: redactSensitiveText(sanitizeErrorMessage(error)),
		stack: error.stack ? redactSensitiveText(sanitizeErrorStack(error)) : undefined,
		...(typeof code === "string" && { code: redactSensitiveText(code) }),
		...(typeof category === "string" && { category: redactSensitiveText(category) }),
		...(params !== undefined && { params: sanitizeErrorParams(error, params, seen, depth + 1) }),
		...(details !== undefined && { details: sanitizeLogValueInner(details, "details", seen, depth + 1) }),
		...(cause !== undefined && { cause: sanitizeLogValueInner(cause, "cause", seen, depth + 1) }),
	};
}

/** Bound SQL parameters are positional and can be secrets; keep only each value's type and length. */
function summarizeErrorParam(value: unknown): string {
	if (value === null) return "null";
	if (value === undefined) return "undefined";
	if (typeof value === "string") return `string(${value.length})`;
	if (value instanceof Uint8Array) return `bytes(${value.byteLength})`;

	return typeof value;
}

function sanitizeErrorParams(error: Error, params: unknown, seen: WeakSet<object>, depth: number): unknown {
	if (Array.isArray(params)) return params.map((item) => summarizeErrorParam(item));
	// A Drizzle error's params are its bound SQL values; anything else named
	// params (DomainError) is a keyed field record that the generic sanitizer handles.
	if (error.name === "DrizzleQueryError") return "[REDACTED]";

	return sanitizeLogValueInner(params, "params", seen, depth + 1);
}

function sanitizeLogValueInner(value: unknown, key: string | undefined, seen: WeakSet<object>, depth: number): unknown {
	if (isSensitiveKey(key)) return "[REDACTED]";

	if (isNullish(value)) return value;

	if (typeof value === "number" || typeof value === "boolean" || typeof value === "symbol" || typeof value === "bigint") return value;

	if (value instanceof Error) return sanitizeError(value, seen, depth);

	if (typeof value === "string") {
		return redactSensitiveText(value);
	}

	if (depth >= MAX_SANITIZE_DEPTH) return "[MaxDepth]";

	if (Array.isArray(value)) {
		if (seen.has(value)) return "[Circular]";

		seen.add(value);
		const result = value.map((item) => sanitizeLogValueInner(item, undefined, seen, depth + 1));
		seen.delete(value);

		return result;
	}

	if (isRecord(value)) {
		if (seen.has(value)) return "[Circular]";

		seen.add(value);
		const result: Record<string, unknown> = {};
		for (const entryKey of Object.keys(value)) {
			const entryValue: unknown = value[entryKey];
			result[entryKey] = sanitizeLogValueInner(entryValue, entryKey, seen, depth + 1);
		}

		seen.delete(value);

		return result;
	}

	return value;
}

/** Drizzle embeds every bound SQL parameter in the error message; strip that block before logging. */
function sanitizeErrorMessage(error: Error): string {
	if (error.name !== "DrizzleQueryError") return error.message;

	const paramsAt = error.message.indexOf("\nparams:");
	if (paramsAt === -1) return error.message;

	return `${error.message.slice(0, paramsAt)} (params redacted)`;
}

/** The stack begins with the same error message, so a Drizzle params line must be stripped there too. */
function sanitizeErrorStack(error: Error): string {
	const stack = error.stack ?? "";
	if (error.name !== "DrizzleQueryError") return stack;

	const paramsAt = stack.indexOf("\nparams:");
	if (paramsAt === -1) return stack;

	// Bound values may contain newlines (and even stack-like lines), so the
	// whole tail after the params marker is dropped rather than one line.
	return `${stack.slice(0, paramsAt)} (params redacted)`;
}

function redactSensitiveText(value: string): string {
	if (!isSensitiveString(value)) {
		return value;
	}

	return value.replaceAll(BEARER_REDACT, "$1[REDACTED]").replaceAll(SECRET_REDACT, "$1[REDACTED]");
}

/** Redacts the path, query and fragment of a URL (credentials often live there), keeping only its origin. */
export function redactUrlSecret(value: string): string {
	if (value === "") return value;
	try {
		const url = new URL(value);
		const hasSecretPart = (url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "";

		return hasSecretPart ? `${url.origin}/[REDACTED]` : `${url.origin}/`;
	} catch {
		return "[REDACTED]";
	}
}

/** True for the redacted URL shape produced by {@link redactUrlSecret}, which must never be stored as a real value. */
export function isRedactedUrlMarker(value: string): boolean {
	if (value === "[REDACTED]") return true;
	try {
		const url = new URL(value);

		return url.pathname === "/[REDACTED]" && url.search === "" && url.hash === "";
	} catch {
		return false;
	}
}
