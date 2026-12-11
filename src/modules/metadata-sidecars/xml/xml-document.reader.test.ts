import { describe, expect, test } from "bun:test";
import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { checkProperty, checkPropertyAsync, custom } from "../../../../tests/helpers/property.helper";
import {
	assertXmlDocumentSize,
	loadXmlDocumentFile,
	MAX_XML_DOCUMENT_BYTES,
	readSidecarText,
	readXmlDocument,
} from "./xml-document.reader";

describe("loadXmlDocumentFile", () => {
	test("parses a document from disk and reports a missing file as null", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-xml-reader-"));
		const documentPath = join(directory, "movie.nfo");
		try {
			await writeFile(documentPath, "<movie><title>From disk</title></movie>");

			const document = await loadXmlDocumentFile(documentPath);
			expect(document?.values).toEqual({ movie: { title: "From disk" } });
			expect(await loadXmlDocumentFile(join(directory, "missing.nfo"))).toBeNull();
		} finally {
			await removeTree(directory);
		}
	});

	test("reads a regular file only: a FIFO, a link to a device and a link to a file are no document", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-xml-reader-"));
		try {
			const fifoPath = join(directory, "fifo.nfo");
			await Bun.spawn(["mkfifo", fifoPath]).exited;
			const deviceLink = join(directory, "device.nfo");
			await symlink("/dev/zero", deviceLink);

			const outside = join(directory, "outside.xml");
			await writeFile(outside, "<movie><title>Private</title></movie>");
			const fileLink = join(directory, "file-link.nfo");
			await symlink(outside, fileLink);

			expect(await loadXmlDocumentFile(fifoPath)).toBeNull();
			expect(await loadXmlDocumentFile(fileLink)).toBeNull();
			expect((await loadXmlDocumentFile(outside))?.values).toEqual({ movie: { title: "Private" } });
			expect(await loadXmlDocumentFile(deviceLink)).toBeNull();
		} finally {
			await removeTree(directory);
		}
	});

	test("uses the supplied body without reading the path again", async () => {
		const document = await loadXmlDocumentFile("/does/not/exist.nfo", "<movie><title>Supplied</title></movie>");

		expect(document?.values).toEqual({ movie: { title: "Supplied" } });
	});
});

describe("readXmlDocument", () => {
	test("parses a normal sidecar document and decodes predefined entities", async () => {
		const document = await readXmlDocument("<movie><title>Hello &amp; World</title></movie>");
		expect(document?.values).toEqual({ movie: { title: "Hello & World" } });
	});

	test("rejects documents declaring a DTD or custom entity", async () => {
		expect(await readXmlDocument(`<!DOCTYPE foo [<!ENTITY x "y">]><foo>&x;</foo>`)).toBeNull();
		expect(await readXmlDocument(`<!ENTITY x "y"><foo>&x;</foo>`)).toBeNull();
	});

	test("rejects malformed XML", async () => {
		expect(await readXmlDocument("<movie><title>oops</movie>")).toBeNull();
	});
});

function randomText(random: () => number, maxLength: number): string {
	const characters = ["a", "Z", " ", "\n", "é", "ż", "😀", "<", ">", "&"];
	return Array.from({ length: Math.floor(random() * maxLength) }, () => characters[Math.floor(random() * characters.length)] ?? "a").join(
		"",
	);
}

function sizeError(size: number | undefined): unknown {
	try {
		assertXmlDocumentSize("movie.nfo", size);
	} catch (error) {
		return error;
	}

	return undefined;
}

test("assertXmlDocumentSize accepts a missing size and the exact cap, and refuses one byte more", () => {
	expect(sizeError(undefined)).toBeUndefined();
	expect(sizeError(MAX_XML_DOCUMENT_BYTES)).toBeUndefined();

	checkProperty(
		custom((random) => MAX_XML_DOCUMENT_BYTES + 1 + Math.floor(random() * MAX_XML_DOCUMENT_BYTES)),
		(size) => {
			expect(sizeError(size)).toMatchObject({
				category: "validation",
				code: "sidecar.document_too_large",
				params: { maxMb: 2 },
			});
		},
	);
});

test("readSidecarText returns any regular file's text unchanged up to the cap", async () => {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-xml-bound-"));
	let index = 0;
	try {
		await checkPropertyAsync(
			custom((random) => randomText(random, 4000)),
			async (content) => {
				const documentPath = join(directory, `content-${index++}.nfo`);
				await writeFile(documentPath, content);

				expect(await readSidecarText(documentPath)).toBe(content);
			},
			{ runs: 20, seed: 0x584d4c42 },
		);

		const oversized = join(directory, "oversized.nfo");
		await writeFile(oversized, "x".repeat(MAX_XML_DOCUMENT_BYTES + 1));
		expect(await readSidecarText(oversized)).toBeNull();
	} finally {
		await removeTree(directory);
	}
});
