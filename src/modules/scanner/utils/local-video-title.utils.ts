import { parseFileName } from "@/modules/recognition/utils/recognition.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";

const EXTENSION_PATTERN = /\.[^.]+$/;
const SEPARATOR_PATTERN = /[._]+/g;
const TRAILING_SLASH_PATTERN = /\/$/;

/**
 * Name a local video after its containing folder when it lives in one, and
 * after the file itself when it lies directly in a library root. Library roots
 * tell the two apart; a bare file name is the fallback without them.
 */
export function resolveLocalVideoTitle(filePath: string, libraryPaths: readonly string[] = []): string {
	const normalized = normalizePath(filePath);
	const parts = normalized.split("/").filter(Boolean);
	const fileName = parts.at(-1) ?? "";
	const parentFolder = parts.at(-2);
	const parentPath = normalized.slice(0, normalized.lastIndexOf("/"));
	const libraryRoot = findLibraryRoot(normalized, libraryPaths);
	const source = parentFolder !== undefined && parentPath !== libraryRoot && libraryRoot !== undefined ? parentFolder : fileName;

	return parseFileName(source)?.title ?? source.replace(EXTENSION_PATTERN, "").replaceAll(SEPARATOR_PATTERN, " ").trim();
}

function findLibraryRoot(filePath: string, libraryPaths: readonly string[]): string | undefined {
	return libraryPaths
		.map((path) => normalizePath(path).replace(TRAILING_SLASH_PATTERN, ""))
		.filter((path) => filePath.startsWith(`${path}/`))
		.toSorted((left, right) => right.length - left.length)[0];
}
