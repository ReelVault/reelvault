import { isAbsolute, resolve } from "node:path";

import { DomainError } from "@/utils/errors/domain.errors";
import { isSubpath } from "@/utils/filesystem/path.utils";
import { isNullish } from "@/utils/types/type.utils";

/** An explicit library-root mapping: rows under `from` are rewritten to start at `to`. */
export interface LibraryPathMapping {
	from: string;
	to: string;
}

export interface PathRemapPlan {
	mappings: LibraryPathMapping[];
	unmappedRoots: string[];
}

const PATH_SEPARATOR = /[\\/]/;

function reject(reason: "not_absolute" | "traversal" | "collision" | "overlap", path: string): never {
	throw new DomainError("validation", "Invalid library path mapping", {
		code: "database.restore_invalid_path_mapping",
		params: { reason, path },
	});
}

/** Accepts only normalized absolute roots; `..` and relative paths can never name a library root. */
function normalizeRoot(value: string): string {
	if (value.includes("\0") || value.split(PATH_SEPARATOR).includes("..")) reject("traversal", value);
	if (!isAbsolute(value)) reject("not_absolute", value);

	return resolve(value);
}

function overlaps(first: string, second: string): boolean {
	return isSubpath(first, second) || isSubpath(second, first);
}

function assertUniqueRoots(mappings: readonly LibraryPathMapping[]): void {
	const froms = mappings.map((mapping) => mapping.from);
	const tos = mappings.map((mapping) => mapping.to);
	for (const [index, mapping] of mappings.entries()) {
		if (mapping.from === mapping.to) reject("collision", mapping.from);
		if (froms.indexOf(mapping.from) !== index || tos.indexOf(mapping.to) !== index) reject("collision", mapping.from);
	}
}

function assertNoOverlaps(mappings: readonly LibraryPathMapping[]): void {
	for (let i = 0; i < mappings.length; i += 1) {
		for (let j = i + 1; j < mappings.length; j += 1) {
			const first = mappings[i];
			const second = mappings[j];
			if (isNullish(first) || isNullish(second)) continue;

			if (overlaps(first.from, second.from)) reject("overlap", second.from);
			if (overlaps(first.to, second.to)) reject("overlap", second.to);
			if (overlaps(first.from, second.to) || overlaps(first.to, second.from)) reject("overlap", second.to);
		}
	}
}

/**
 * Validates a caller-supplied remap and orders it most-specific first. Two mappings may not name the
 * same root or one another's ancestor — either would make the rewrite ambiguous.
 */
export function validatePathRemap(mappings: readonly LibraryPathMapping[]): LibraryPathMapping[] {
	const normalized = mappings.map((mapping) => ({ from: normalizeRoot(mapping.from), to: normalizeRoot(mapping.to) }));
	assertUniqueRoots(normalized);
	assertNoOverlaps(normalized);

	return normalized.toSorted((a, b) => b.from.length - a.from.length);
}

function isMapped(root: string, mappings: readonly LibraryPathMapping[]): boolean {
	return mappings.some((mapping) => root === mapping.from || isSubpath(root, mapping.from));
}

/** Library roots left pointing at their old location once the mapping is applied. */
export function planPathRemap(roots: readonly string[], mappings: readonly LibraryPathMapping[]): PathRemapPlan {
	if (mappings.length === 0) return { mappings: [], unmappedRoots: [] };

	return { mappings: [...mappings], unmappedRoots: [...new Set(roots.filter((root) => !isMapped(root, mappings)))] };
}
