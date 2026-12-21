import type { XMLParser } from "fast-xml-parser";
import type { SyntaxValidator } from "fast-xml-validator";

import { createRetryableLoader } from "@/utils/async/loader.utils";
import { isRecord } from "@/utils/types/type.utils";

export interface XmlDocument {
	readonly values: Readonly<Record<string, unknown>>;
}

/** One parse job for a pooled worker; `id` matches the reply so concurrent callers cannot cross answers. */
export interface XmlParseWorkerRequest {
	readonly id: number;
	readonly input: string;
}

/**
 * The parse worker's reply. The document travels as a JSON string (`json`,
 * null when the document was rejected): structured-cloning a ~2 MiB values
 * tree costs about twice this round-trip, measured. The pool parses and
 * validates the string before anything trusts it.
 */
export type XmlParseWorkerResponse =
	| { readonly id: number; readonly ok: true; readonly json: string | null }
	| { readonly id: number; readonly ok: false; readonly error: string };

/** A worker reply with its pool `id` stripped, as seen by the reader. */
export type XmlParseWorkerResult =
	{ readonly ok: true; readonly document: XmlDocument | null } | { readonly ok: false; readonly error: string };

/**
 * Resolves the document carried by a worker reply payload: the JSON string
 * (`json`) parsed, an object `document` passed through, `json: null` kept
 * null. Undefined when the carried value is neither — callers treat that as
 * a malformed reply. The result is untrusted and still needs validation.
 */
export function workerReplyDocument(payload: Readonly<Record<string, unknown>>): unknown {
	let document: unknown = payload.document;
	const json: unknown = payload.json;
	if (json !== undefined) {
		if (json === null) {
			document = null;
		} else if (typeof json === "string") {
			try {
				document = JSON.parse(json);
			} catch {
				return undefined;
			}
		} else {
			return undefined;
		}
	}

	return document;
}

interface XmlReaderTools {
	readonly validator: typeof SyntaxValidator;
}

// Loaded on the first document Bun's native parser rejects and shared after that, so boot and
// the normal path do not pay for the XML package. A failed load is retried by the next read
// instead of being cached for the process lifetime.
const loadXmlReaderTools = createRetryableLoader(createXmlReaderTools);

async function createXmlReaderTools(): Promise<XmlReaderTools> {
	const validatorModule = await import("fast-xml-validator");

	return { validator: validatorModule.SyntaxValidator };
}

/**
 * The pre-native parser, kept only for documents Bun's strict XML processor
 * rejects but the validator and the old parser accepted - most visibly a text
 * node with an undeclared entity (`&nbsp;`), which the old parser kept
 * literal. Loaded on the first such document, never on the normal path.
 */
const loadLenientXmlParser = createRetryableLoader(createLenientXmlParser);

async function createLenientXmlParser(): Promise<XMLParser> {
	const parserModule = await import("fast-xml-parser");

	return new parserModule.XMLParser({
		ignoreAttributes: false,
		// The reader's attribute lookup is `@name` (Bun.XML's spelling): the
		// fallback must produce the same tree, or attributes vanish exactly
		// on the documents it exists to preserve.
		attributeNamePrefix: "@",
		parseAttributeValue: false,
		parseTagValue: false,
		processEntities: true,
		trimValues: true,
	});
}

/**
 * DTD/entity declarations enable entity-expansion DoS (billion laughs) and XXE.
 * Sidecar `.nfo` files never legitimately need them, so documents declaring any
 * are rejected before parsing.
 */
const DTD_OR_ENTITY_REGEX = /<!DOCTYPE|<!ENTITY/i;

/** True when the DTD/entity guard rejects the document before any parsing. */
export function hasForbiddenXmlDeclaration(input: string): boolean {
	// Both alternatives start with the literal `<!`, so its absence is an exact
	// and much cheaper rejection than the whole-document regex scan.
	return input.includes("<!") && DTD_OR_ENTITY_REGEX.test(input);
}

/**
 * The one inline parse, shared by the main thread (small documents) and the
 * parse worker (large ones) so the two paths can never drift. Null for a
 * guarded or malformed document.
 */
export async function parseXmlDocumentInline(input: string): Promise<XmlDocument | null> {
	if (hasForbiddenXmlDeclaration(input)) return null;

	try {
		// Bun's native XML parser is strict and conforming: it throws on
		// malformed input and on unrepresentable nesting (the guard above
		// already refused DTD/entity declarations).
		const values: unknown = Bun.XML.parse(input);

		return isRecord(values) ? { values } : null;
	} catch {
		// Only a native rejection reaches the JS validator: it decides whether
		// the document is still worth the lenient parse below.
		const { validator } = await loadXmlReaderTools();
		try {
			// Throws on malformed input (caught below); a valid document falls through.
			validator.validate(input);
		} catch {
			return null;
		}

		try {
			// The validator is more lenient than Bun, and the old parser was too: an
			// undeclared entity (a real NFO with `&nbsp;`) used to keep its literal
			// text. Fall back exactly once so such documents keep their old result
			// instead of silently losing every field.
			const values: unknown = (await loadLenientXmlParser()).parse(input);

			return isRecord(values) ? { values } : null;
		} catch {
			return null;
		}
	}
}
