import { lstat } from "node:fs/promises";
import type { XMLParser } from "fast-xml-parser";
import type { SyntaxValidator } from "fast-xml-validator";
import { KIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { isRecord } from "@/utils/types/type.utils";

export interface XmlDocument {
	readonly values: Readonly<Record<string, unknown>>;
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

const BYTES_PER_MB = 1024 * KIB;

export const MAX_XML_DOCUMENT_BYTES = 2 * BYTES_PER_MB;

/**
 * DTD/entity declarations enable entity-expansion DoS (billion laughs) and XXE.
 * Sidecar `.nfo` files never legitimately need them, so documents declaring any
 * are rejected before parsing.
 */
const DTD_OR_ENTITY_REGEX = /<!DOCTYPE|<!ENTITY/i;

export function assertXmlDocumentSize(documentPath: string, sizeBytes: number | undefined): void {
	if (sizeBytes === undefined || sizeBytes <= MAX_XML_DOCUMENT_BYTES) return;

	throw new DomainError(
		"validation",
		`Sidecar document exceeds the maximum supported size of ${MAX_XML_DOCUMENT_BYTES / BYTES_PER_MB} MB: ${documentPath}`,
		{ code: "sidecar.document_too_large", params: { maxMb: MAX_XML_DOCUMENT_BYTES / BYTES_PER_MB } },
	);
}

/**
 * Reads a sidecar as text. Only a regular file is read, never a link: a library owner can leave a link to a device
 * (`/dev/zero` reports size 0 and would fill memory) or a FIFO (a read never returns), and neither is a
 * document. The read stops at the size cap whatever the reported size says. Null for anything else.
 */
export async function readSidecarText(documentPath: string): Promise<string | null> {
	const stats = await getFileStats(documentPath);
	if (!stats?.isFile() || stats.size > MAX_XML_DOCUMENT_BYTES) return null;
	// A link names a file the library does not hold: any XML the server can read would surface as a title.
	if ((await lstat(documentPath).catch(() => null))?.isSymbolicLink() !== false) return null;

	return await Bun.file(documentPath)
		.slice(0, MAX_XML_DOCUMENT_BYTES + 1)
		.text()
		.catch(() => null);
}

/**
 * Loads a sidecar document from disk, enforcing the size cap first. A caller
 * that already holds the body passes `content` and skips the second read; the
 * cap is still checked.
 */
export async function loadXmlDocumentFile(documentPath: string, content?: string): Promise<XmlDocument | null> {
	if (content === undefined) {
		const stats = await getFileStats(documentPath);
		assertXmlDocumentSize(documentPath, stats?.size);
	}

	const input = content ?? (await readSidecarText(documentPath));
	if (input === null) return null;

	return await readXmlDocument(input);
}

export async function readXmlDocument(input: string): Promise<XmlDocument | null> {
	if (input.length > MAX_XML_DOCUMENT_BYTES) {
		throw new DomainError("validation", `XML document exceeds the maximum supported size of ${MAX_XML_DOCUMENT_BYTES / BYTES_PER_MB} MB`, {
			code: "sidecar.document_too_large",
			params: { maxMb: MAX_XML_DOCUMENT_BYTES / BYTES_PER_MB },
		});
	}

	if (DTD_OR_ENTITY_REGEX.test(input)) return null;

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
