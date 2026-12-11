import { isRecord } from "@/utils/types/type.utils";

const SENSITIVE_KEY = /(?:token|secret|password|credential|cookie|authorization|api[_-]?key)/i;
const PATH_KEY = /^(?:binaryPath|driDevice|device|path|filePath|file|filename|root|rootDir|logFile)$/;
const PATH_SEPARATOR = /[\\/]/;

const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const BEARER_PATTERN = /(\bBearer\s+)\S+/gi;
const KEY_VALUE_PATTERN =
	/\b(authorization|cookie|set-cookie|x-api-key|x-setup-token|setup[_-]?token|better[_-]?auth[_-]?secret|github[_-]?token|api[_-]?key|password|secret|token)\b\s*[:=]\s*"?([^\s",;}]+)/gi;
const HOME_PATH_PATTERN = /\/(?:home|Users|root)\/[^\s"'\\,)]+/g;
const WINDOWS_HOME_PATH_PATTERN = /\b[A-Za-z]:\\(?:Users|home)\\[^\s"',)]+/gi;

/** Keeps the informative file name while dropping the user directory around it. */
export function redactPath(value: string): string {
	const segments = value.split(PATH_SEPARATOR).filter(Boolean);

	return segments.at(-1) ?? "<path>";
}

/** Redacts the secret and path forms that appear in pino log lines and free-text details. */
export function redactText(text: string): string {
	return text
		.replaceAll(JWT_PATTERN, "<redacted>")
		.replaceAll(BEARER_PATTERN, "$1<redacted>")
		.replaceAll(KEY_VALUE_PATTERN, "$1=<redacted>")
		.replaceAll(HOME_PATH_PATTERN, "<path>")
		.replaceAll(WINDOWS_HOME_PATH_PATTERN, "<path>");
}

/** Redacts structured data by key first, then by value, so a secret never reaches the JSON serializer. */
export function redactValue(value: unknown): unknown {
	if (typeof value === "string") return redactText(value);
	if (Array.isArray(value)) return value.map((item) => redactValue(item));
	if (!isRecord(value)) return value;

	const result: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		if (SENSITIVE_KEY.test(key)) {
			result[key] = "<redacted>";
		} else if (PATH_KEY.test(key) && typeof item === "string") {
			result[key] = redactPath(item);
		} else {
			result[key] = redactValue(item);
		}
	}

	return result;
}
