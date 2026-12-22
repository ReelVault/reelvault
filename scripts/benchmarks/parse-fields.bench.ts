/**
 * parseFields A/B: the shipped parser against a faithful local copy of the
 * pre-change three-split implementation, a bounded string->config memo over
 * the shipped parser, and the parse-twice shape the universal-search service
 * used before reusing its first parse.
 *
 *   bun run benchmark parse-fields
 *
 * Every variant must produce the identical parsed config (fields, relations,
 * mask, field set, original string) or no winner is declared.
 */

import { compare, group } from "benchkit";

import { serverConstants } from "@/config/server/server.constants";
import { type ParsedFieldsConfig, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { trimAndFilter, unique } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

export const meta = { optIn: true, description: "parseFields split-once / memo / parse-twice A/B on realistic field strings" };

interface LegacyFieldNode {
	[key: string]: LegacyFieldNode | true;
}

const FORBIDDEN_FIELD_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** The pre-change parser: depth check, forbidden check and mask each split every field again. */
function parseFieldsLegacy(fieldsString: string): ParsedFieldsConfig {
	if (fieldsString.length > serverConstants.database.fields.maxLength) {
		throw new DomainError("validation", `Fields query must not exceed ${serverConstants.database.fields.maxLength} characters`, {
			code: "validation.fields_too_long",
			params: { max: serverConstants.database.fields.maxLength },
		});
	}

	const fields = unique(trimAndFilter(fieldsString.split(",")));

	if (fields.length > serverConstants.database.fields.maxFields) {
		throw new DomainError("validation", `Fields query must not contain more than ${serverConstants.database.fields.maxFields} fields`, {
			code: "validation.fields_too_many",
			params: { max: serverConstants.database.fields.maxFields },
		});
	}

	if (fields.some((field) => field.split(".").length > serverConstants.database.fields.maxDepth)) {
		throw new DomainError("validation", `Fields query must not be nested deeper than ${serverConstants.database.fields.maxDepth} levels`, {
			code: "validation.fields_too_deep",
			params: { max: serverConstants.database.fields.maxDepth },
		});
	}

	if (fields.some((field) => field.split(".").some((part) => FORBIDDEN_FIELD_SEGMENTS.has(part)))) {
		throw new DomainError("validation", "Fields query contains a reserved name", { code: "validation.fields_invalid" });
	}

	const relations: Record<string, string[]> = {};
	const fieldSet = legacyFieldSet(fields);
	for (const field of fields) {
		const dotIndex = field.indexOf(".");
		if (dotIndex !== -1) {
			const parent = field.slice(0, dotIndex);
			const child = field.slice(dotIndex + 1);
			relations[parent] ??= [];
			relations[parent].push(child);
		}
	}

	const mask = legacyFieldMask(fields);

	return { fields, relations, __original: fieldsString, _mask: mask, _fieldSet: fieldSet };
}

function legacyFieldSet(fields: readonly string[]): Set<string> {
	const fieldSet = new Set(fields);
	for (const field of fields) {
		const dotIndex = field.indexOf(".");
		if (dotIndex !== -1) {
			fieldSet.add(`${field.slice(0, dotIndex)}.*`);
		}
	}

	return fieldSet;
}

function legacyFieldMask(fields: string[]): LegacyFieldNode {
	const root: LegacyFieldNode = {};

	for (const field of fields) {
		let current = root;
		const parts = field.split(".");

		for (let i = 0; i < parts.length; i++) {
			const part = parts[i];
			const isLast = i === parts.length - 1;

			if (!part) continue;

			if (isLast) {
				current[part] = true;
			} else {
				if (!current[part] || current[part] === true) {
					current[part] = {};
				}

				current = current[part];
			}
		}
	}

	return root;
}

const MEMO_LIMIT = 128;
const memoized = new Map<string, ParsedFieldsConfig>();

/** Bounded string->config memo over the shipped parser: same string in, same config object out. */
function parseFieldsMemoized(fieldsString: string): ParsedFieldsConfig {
	const cached = memoized.get(fieldsString);
	if (cached) return cached;

	const parsed = parseFields({ fields: fieldsString });
	if (memoized.size >= MEMO_LIMIT) memoized.clear();
	memoized.set(fieldsString, parsed);

	return parsed;
}

/**
 * A request parses a freshly built fields string (URL decoding never interns
 * it), so the memo's hit cost is measured with distinct string objects that
 * carry the same content, cycling through a pre-built pool.
 */
const freshStringPools = new Map<string, string[]>();

function freshPoolFor(fields: string): string[] {
	let pool = freshStringPools.get(fields);
	if (!pool) {
		pool = Array.from({ length: 32 }, () => fields.split("").join(""));
		freshStringPools.set(fields, pool);
	}

	return pool;
}

let freshMemoCursor = 0;

function parseFieldsMemoizedFresh(fields: string): ParsedFieldsConfig {
	const pool = freshPoolFor(fields);
	const candidate = pool[freshMemoCursor++ % pool.length] ?? fields;

	return parseFieldsMemoized(candidate);
}

/** The universal-search service's pre-change shape: parse, then parse the same string again. */
function parseFieldsTwice(fieldsString: string): ParsedFieldsConfig {
	parseFields({ fields: fieldsString });

	return parseFields({ fields: fieldsString });
}

function isParsedConfig(value: unknown): value is ParsedFieldsConfig {
	if (!isRecord(value)) return false;

	return Array.isArray(value.fields) && isRecord(value.relations);
}

function configsEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (!(isParsedConfig(a) && isParsedConfig(b))) return false;

	const left = a;
	const right = b;
	if (left.__original !== right.__original) return false;
	if (left.fields.join("\u0000") !== right.fields.join("\u0000")) return false;
	if (JSON.stringify(left.relations) !== JSON.stringify(right.relations)) return false;
	if (JSON.stringify(left._mask) !== JSON.stringify(right._mask)) return false;

	const leftSet = [...(left._fieldSet ?? [])].toSorted().join("\u0000");
	const rightSet = [...(right._fieldSet ?? [])].toSorted().join("\u0000");

	return leftSet === rightSet;
}

const CASES: ReadonlyArray<{ label: string; fields: string }> = [
	{ label: "browse flat (8 fields)", fields: "id,title,type,releaseDate,overview,popularity,ratingValue,voteCount" },
	{
		label: "browse nested (11 fields)",
		fields: "id,title,releaseDate,images.id,images.type,images.imageId,genres.id,genres.name,credits.id,credits.personId,credits.role",
	},
	{
		label: "playback session (13 fields)",
		fields: "id,filePath,duration,size,bitRate,formatName,sourceMtimeMs,videoStreams,audioStreams,subtitles,isEnabled,metadataId,episodeId",
	},
	{
		label: "deep nested (8 fields, depth 3)",
		fields:
			"id,mediaFiles.id,mediaFiles.videoStreams.id,mediaFiles.audioStreams.id,mediaFiles.subtitles.id,genres.id,keywords.id,collections.id",
	},
	{ label: "search hits (3 fields)", fields: "id,title,contentRating" },
];

group("parseFields (per call)", () => {
	for (const { label, fields } of CASES) {
		compare(`parseFields: ${label}`, {
			variants: [
				{ name: "three-split (before)", fn: () => parseFieldsLegacy(fields) },
				{ name: "shipped parseFields", fn: () => parseFields({ fields }) },
				{ name: "bounded memo (shipped)", fn: () => parseFieldsMemoized(fields) },
				{ name: "bounded memo (fresh strings)", fn: () => parseFieldsMemoizedFresh(fields) },
				{ name: "parse twice (service before)", fn: () => parseFieldsTwice(fields) },
			],
			batch: 128,
			equal: configsEqual,
		});
	}
});

// The memo's miss cost: a string seen once pays the map lookup and insert on
// top of the parse. Pre-built distinct strings cycle through both variants so
// neither pays for string construction inside the timed call.
const nestedBrowseFields = CASES[1]?.fields ?? "";
const distinctStrings = Array.from({ length: 1024 }, (_, index) => `${nestedBrowseFields},extra${index}`);
let distinctCursor = 0;
let distinctMemoCursor = 0;

compare("parseFields memo: distinct string per call (memo miss)", {
	variants: [
		{
			name: "shipped parseFields",
			fn: () => {
				const fields = distinctStrings[distinctCursor++ % distinctStrings.length];

				return parseFields({ fields });
			},
		},
		{
			name: "bounded memo, always missing",
			fn: () => {
				const fields = distinctStrings[distinctMemoCursor++ % distinctStrings.length];

				return parseFieldsMemoized(fields ?? "");
			},
		},
	],
	batch: 128,
});
