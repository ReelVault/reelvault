import { join } from "node:path";

import type { XMLParser } from "fast-xml-parser";
import type { SyntaxValidator } from "fast-xml-validator";

import { serverConfig } from "@/config/server/server.config";
import { detectImageFormat } from "@/modules/images/image-format.utils";
import { KIB } from "@/utils/bytes/bytes.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

/** Largest uploaded library icon. The HTTP route refuses anything bigger before the service runs. */
export const LIBRARY_ICON_MAX_BYTES = 256 * KIB;

/** Longest stored icon value, prefix included. */
export const LIBRARY_ICON_MAX_LENGTH = 64;

/** A built-in icon: `lucide:` followed by a kebab-case lucide name. */
export const LUCIDE_ICON_PATTERN = /^lucide:[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type LibraryIconExtension = "png" | "webp" | "jpeg" | "svg";

export interface LibraryIconFormat {
	readonly extension: LibraryIconExtension;
	readonly contentType: string;
}

/** Stored file format per extension. The raster keys are the names `detectImageFormat` returns. */
const FORMATS: Readonly<Record<LibraryIconExtension, LibraryIconFormat>> = {
	png: { extension: "png", contentType: "image/png" },
	webp: { extension: "webp", contentType: "image/webp" },
	jpeg: { extension: "jpeg", contentType: "image/jpeg" },
	svg: { extension: "svg", contentType: "image/svg+xml" },
};

/** Every extension an icon file can carry; one library keeps at most one of them on disk. */
export const LIBRARY_ICON_EXTENSIONS: readonly LibraryIconExtension[] = ["png", "webp", "jpeg", "svg"];

/** Markup that can run script or load active content when the SVG is opened directly. */
const UNSAFE_SVG_PATTERNS: readonly RegExp[] = [/<script/i, /\son[a-z]+\s*=/i, /javascript:/i, /<foreignObject/i];

/** DTD and entity declarations enable entity expansion and external entity reads. */
const DTD_OR_ENTITY_PATTERN = /<!DOCTYPE|<!ENTITY/i;

interface LibraryIconXmlTools {
	readonly parser: XMLParser;
	readonly validator: typeof SyntaxValidator;
}

// Loaded on the first SVG icon and shared after that, so boot does not pay for the XML packages.
let libraryIconXmlTools: Promise<LibraryIconXmlTools> | undefined;

function loadLibraryIconXmlTools(): Promise<LibraryIconXmlTools> {
	libraryIconXmlTools ??= createLibraryIconXmlTools();

	return libraryIconXmlTools;
}

async function createLibraryIconXmlTools(): Promise<LibraryIconXmlTools> {
	const [parserModule, validatorModule] = await Promise.all([import("fast-xml-parser"), import("fast-xml-validator")]);

	return { parser: new parserModule.XMLParser(), validator: validatorModule.SyntaxValidator };
}

/** Whether a stored `icon` value names an uploaded file. */
export function isUploadedIcon(icon: string | null | undefined): boolean {
	return icon?.startsWith("upload:") === true;
}

function unsupportedIcon(cause?: unknown): DomainError {
	return new DomainError("validation", "Library icon must be a PNG, WebP, JPEG or SVG image", { code: "library.icon_unsupported", cause });
}

/**
 * Identifies an uploaded icon by its leading bytes (PNG, WebP, JPEG) or by a
 * well-formed SVG root. The declared content type is never consulted.
 */
export async function describeLibraryIcon(source: Buffer): Promise<LibraryIconFormat> {
	if (source.byteLength > LIBRARY_ICON_MAX_BYTES) {
		throw new DomainError("validation", `Library icon exceeds the ${LIBRARY_ICON_MAX_BYTES / KIB} KB limit`, {
			code: "library.icon_too_large",
			params: { maxBytes: LIBRARY_ICON_MAX_BYTES, size: source.byteLength },
		});
	}

	const raster = detectImageFormat(source);
	if (raster === "png" || raster === "webp" || raster === "jpeg") return FORMATS[raster];
	// A known raster format outside the allowlist (GIF, AVIF) is refused without trying the SVG parser.
	if (raster !== undefined) throw unsupportedIcon();

	await assertSafeSvg(source);

	return FORMATS.svg;
}

async function assertSafeSvg(source: Buffer): Promise<void> {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(source);
	} catch (error) {
		throw unsupportedIcon(error);
	}

	if (DTD_OR_ENTITY_PATTERN.test(text)) {
		throw new DomainError("validation", "Library icon SVG must not declare a DOCTYPE or entities", { code: "library.icon_svg_unsafe" });
	}
	const { parser, validator } = await loadLibraryIconXmlTools();
	try {
		new validator().validate(text);
	} catch (error) {
		throw unsupportedIcon(error);
	}

	let parsed: unknown;
	try {
		parsed = parser.parse(text);
	} catch (error) {
		throw unsupportedIcon(error);
	}
	const roots = isRecord(parsed) ? Object.keys(parsed).filter((key) => !key.startsWith("?")) : [];
	if (roots.length !== 1 || roots[0] !== "svg") throw unsupportedIcon();

	if (UNSAFE_SVG_PATTERNS.some((pattern) => pattern.test(text))) {
		throw new DomainError("validation", "Library icon SVG contains script or active content", { code: "library.icon_svg_unsafe" });
	}
}

/** The managed file of one library's icon in one format. One file per library and format; an upload replaces the old one. */
export function libraryIconPath(libraryId: string, extension: LibraryIconExtension): string {
	return join(serverConfig.paths.libraryIcons, `${libraryId}.${extension}`);
}

/** The stored format of an extension, for serving the file with its content type. */
export function libraryIconFormat(extension: LibraryIconExtension): LibraryIconFormat {
	return FORMATS[extension];
}
