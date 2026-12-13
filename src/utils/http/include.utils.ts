import { DomainError } from "@/utils/errors/domain.errors";

/** The value of an `include` query parameter: comma-separated, repeated, or absent. */
export type IncludeQueryValue = string | string[] | undefined;

/**
 * The `include` names the caller asked for, validated against the allowed set; an unknown name is
 * refused rather than silently ignored.
 */
export function parseIncludes(include: IncludeQueryValue, allowed: ReadonlySet<string>): ReadonlySet<string> {
	const names = (Array.isArray(include) ? include : (include ?? "").split(","))
		.map((name) => name.trim())
		.filter((name) => name.length > 0);
	for (const name of names) {
		if (!allowed.has(name)) {
			throw new DomainError("validation", "Unknown include", { code: "validation.invalid_include", params: { include: name } });
		}
	}

	return new Set(names);
}
