import type { XMLParser } from "fast-xml-parser";
import type { SyntaxValidator } from "fast-xml-validator";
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
	| { readonly ok: true; readonly document: XmlDocument | null }
	| { readonly ok: false; readonly error: string };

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
	readonly parser: XMLParser;
	readonly validator: typeof SyntaxValidator;
}

// Loaded on the first sidecar read and shared after that, so boot does not pay for the XML packages.
let xmlReaderTools: Promise<XmlReaderTools> | undefined;

function loadXmlReaderTools(): Promise<XmlReaderTools> {
	xmlReaderTools ??= createXmlReaderTools();

	return xmlReaderTools;
}

async function createXmlReaderTools(): Promise<XmlReaderTools> {
	const [parserModule, validatorModule] = await Promise.all([import("fast-xml-parser"), import("fast-xml-validator")]);

	return {
		parser: new parserModule.XMLParser({
			ignoreAttributes: false,
			parseAttributeValue: false,
			parseTagValue: false,
			processEntities: true,
			trimValues: true,
		}),
		validator: validatorModule.SyntaxValidator,
	};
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

	const { parser, validator } = await loadXmlReaderTools();
	try {
		// Throws on malformed input (caught below); a valid document falls through.
		validator.validate(input);

		const values: unknown = parser.parse(input);
		if (!isRecord(values)) return null;

		return { values };
	} catch {
		return null;
	}
}
