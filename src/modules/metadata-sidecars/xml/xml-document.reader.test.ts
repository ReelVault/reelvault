import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { systemResourcesService } from "@/config/system-resources.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { registerStorageHealthPort } from "@/utils/storage/storage-health.ports";
import { isRecord } from "@/utils/types/type.utils";

import { checkProperty, checkPropertyAsync, custom } from "../../../../tests/helpers/property.helper";
import { hasForbiddenXmlDeclaration, parseXmlDocumentInline } from "./xml-document.parser";
import {
	assertXmlDocumentSize,
	loadXmlDocumentFile,
	MAX_XML_DOCUMENT_BYTES,
	readSidecarText,
	readXmlDocument,
	resolveXmlParseWorkerThresholdBytes,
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

	test("reports no document for a directory, a dangling link or a link to a file", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-xml-reader-"));
		try {
			const dangling = join(directory, "dangling.nfo");
			await symlink(join(directory, "no-such-target.nfo"), dangling);
			const target = join(directory, "target.nfo");
			await writeFile(target, "<movie><title>Linked</title></movie>");
			const fileLink = join(directory, "file-link.nfo");
			await symlink(target, fileLink);

			expect(await readSidecarText(directory)).toBeNull();
			expect(await loadXmlDocumentFile(directory)).toBeNull();
			expect(await readSidecarText(dangling)).toBeNull();
			expect(await loadXmlDocumentFile(dangling)).toBeNull();
			expect(await readSidecarText(fileLink)).toBeNull();
		} finally {
			await removeTree(directory);
		}
	});

	test("refuses an oversized document from disk, directly or through a link, with document_too_large", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-xml-reader-"));
		try {
			const oversized = join(directory, "oversized.nfo");
			await writeFile(oversized, "x".repeat(MAX_XML_DOCUMENT_BYTES + 1));
			const oversizedLink = join(directory, "oversized-link.nfo");
			await symlink(oversized, oversizedLink);

			await expect(loadXmlDocumentFile(oversized)).rejects.toMatchObject({
				category: "validation",
				code: "sidecar.document_too_large",
				params: { maxMb: 2 },
			});
			await expect(loadXmlDocumentFile(oversizedLink)).rejects.toMatchObject({
				category: "validation",
				code: "sidecar.document_too_large",
				params: { maxMb: 2 },
			});
		} finally {
			await removeTree(directory);
		}
	});

	test("raises storage.unavailable on a degraded root instead of reporting no document", async () => {
		const root = "/reelvault-no-such-mount";
		registerStorageHealthPort({
			getRootForPath: () => root,
			isRootDegraded: () => true,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		});
		const documentPath = join(root, "movie.nfo");
		try {
			await expect(readSidecarText(documentPath)).rejects.toMatchObject({ category: "internal", code: "storage.unavailable" });
			await expect(loadXmlDocumentFile(documentPath)).rejects.toMatchObject({ category: "internal", code: "storage.unavailable" });
		} finally {
			registerStorageHealthPort(undefined);
		}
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

	test("keeps an undeclared entity literal by falling back to the lenient parser", async () => {
		// The validator accepts `&nbsp;` and the old parser kept it literal; Bun is
		// strict, so without the fallback the whole document would read as null.
		const document = await readXmlDocument("<movie><title>A&nbsp;B</title></movie>");

		expect(document?.values).toEqual({ movie: { title: "A&nbsp;B" } });
	});

	test("parses a document under the worker threshold without spawning a worker", async () => {
		let workerCalls = 0;
		const document = await readXmlDocument("<movie><title>Small</title></movie>", {
			thresholdBytes: 1024,
			parseInWorker: () => {
				workerCalls++;
				return Promise.resolve(null);
			},
		});

		expect(workerCalls).toBe(0);
		expect(document?.values).toEqual({ movie: { title: "Small" } });
	});

	test("returns the worker-parsed document for a sidecar over the threshold", async () => {
		let workerCalls = 0;
		const document = await readXmlDocument("<movie><title>Large enough</title></movie>", {
			thresholdBytes: 8,
			parseInWorker: async (input) => {
				workerCalls++;
				return { ok: true, document: await parseXmlDocumentInline(input) };
			},
		});

		expect(workerCalls).toBe(1);
		expect(document?.values).toEqual({ movie: { title: "Large enough" } });
	});

	test("falls back to inline parsing when the worker fails", async () => {
		const document = await readXmlDocument("<movie><title>Fallback</title></movie>", {
			thresholdBytes: 8,
			parseInWorker: () => Promise.reject(new Error("worker exploded")),
		});

		expect(document?.values).toEqual({ movie: { title: "Fallback" } });
	});

	test("a JSON-string worker reply parses to the same document as an object reply", async () => {
		const objectDocument = await readXmlDocument("<movie><title>Same</title></movie>", {
			thresholdBytes: 8,
			parseInWorker: async (input) => {
				return { ok: true, document: await parseXmlDocumentInline(input) };
			},
		});
		const jsonDocument = await readXmlDocument("<movie><title>Same</title></movie>", {
			thresholdBytes: 8,
			parseInWorker: () => Promise.resolve({ ok: true, json: JSON.stringify({ values: { movie: { title: "Same" } } }) }),
		});

		expect(objectDocument?.values).toEqual({ movie: { title: "Same" } });
		expect(jsonDocument?.values).toEqual({ movie: { title: "Same" } });
	});

	test("falls back to inline parsing when the worker returns a JSON reply that does not parse", async () => {
		const document = await readXmlDocument("<movie><title>Fallback</title></movie>", {
			thresholdBytes: 8,
			parseInWorker: () => Promise.resolve({ ok: true, json: "{not json" }),
		});

		expect(document?.values).toEqual({ movie: { title: "Fallback" } });
	});

	test("falls back to inline parsing when the worker returns a malformed response", async () => {
		const document = await readXmlDocument("<movie><title>Fallback</title></movie>", {
			thresholdBytes: 8,
			parseInWorker: () => Promise.resolve({ ok: true, document: { values: "not-a-record" } }),
		});

		expect(document?.values).toEqual({ movie: { title: "Fallback" } });
	});

	test("rejects with the worker timeout when the worker misses its deadline", async () => {
		const parse = readXmlDocument("<movie><title>Fallback</title></movie>", {
			thresholdBytes: 8,
			workerTimeoutMs: 10,
			parseInWorker: (_input, signal) =>
				new Promise<unknown>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("worker deadline exceeded")), { once: true });
				}),
		});

		await expect(parse).rejects.toMatchObject({ category: "timeout", code: "sidecar.xml_parse_worker_timeout" });
	});

	test("refuses a document over the size cap before any parsing", async () => {
		let workerCalls = 0;
		const parse = readXmlDocument("x".repeat(MAX_XML_DOCUMENT_BYTES + 1), {
			thresholdBytes: 8,
			parseInWorker: () => {
				workerCalls++;
				return Promise.resolve(null);
			},
		});

		await expect(parse).rejects.toMatchObject({
			category: "validation",
			code: "sidecar.document_too_large",
			params: { maxMb: 2 },
		});
		expect(workerCalls).toBe(0);
	});

	test("parses a sidecar over the threshold in a real worker", async () => {
		const input = "<movie><title>Real worker</title></movie>";
		const inline = await readXmlDocument(input, { thresholdBytes: input.length });
		const document = await readXmlDocument(input, { thresholdBytes: 8 });

		expect(document).toEqual(inline);
		expect(document?.values).toEqual({ movie: { title: "Real worker" } });
	});
});

describe("readXmlDocument threshold", () => {
	test("the same document parses identically just below and just above the threshold", async () => {
		const documents = [
			`<movie><title>Boundary &amp; friends</title>${"<genre>Drama</genre>".repeat(200)}</movie>`,
			`<movie><title>Unicode ż 😀</title>${"<tag><![CDATA[raw <text>]]></tag>".repeat(100)}</movie>`,
			`<movie><title>Malformed</title>${"<tag>open".repeat(100)}</movie>`,
		];
		let pooledCalls = 0;
		const parseInWorker = async (text: string) => {
			pooledCalls++;
			return { ok: true, document: await parseXmlDocumentInline(text) };
		};
		for (const input of documents) {
			// Same bytes: at the threshold the document parses inline, one byte over it in the pool.
			const inline = await readXmlDocument(input, { thresholdBytes: input.length });
			const pooled = await readXmlDocument(input, { thresholdBytes: input.length - 1, parseInWorker });

			expect(pooled).toEqual(inline);
		}
		// Pins the routing, not just the equality: every document really took the pooled path.
		expect(pooledCalls).toBe(documents.length);
	});

	test("the default threshold shrinks on a slower core so the inline stall stays bounded", async () => {
		const input = `<movie><title>Scaled</title>${"<tag>value</tag>".repeat(12_000)}</movie>`;
		// 0.35 x 512 KiB = 183,501 bytes: the document is above the slow-core threshold and below the modern-core one.
		expect(input.length).toBeGreaterThan(183_501);
		expect(input.length).toBeLessThan(524_288);

		const speed = spyOn(systemResourcesService, "getSpeedFactor").mockReturnValue(0.35);
		try {
			let workerCalls = 0;
			await readXmlDocument(input, {
				parseInWorker: async (text) => {
					workerCalls++;
					return { ok: true, document: await parseXmlDocumentInline(text) };
				},
			});
			expect(workerCalls).toBe(1);

			speed.mockReturnValue(1);
			workerCalls = 0;
			await readXmlDocument(input, {
				parseInWorker: () => {
					workerCalls++;
					return Promise.resolve(null);
				},
			});
			expect(workerCalls).toBe(0);
		} finally {
			speed.mockRestore();
		}
	});
});

describe("readXmlDocument pool overload", () => {
	test("waits for pool capacity when the queue is full and returns the worker document", async () => {
		let workerCalls = 0;
		const document = await readXmlDocument("<movie><title>Inline title</title></movie>", {
			thresholdBytes: 8,
			parseInWorker: () => {
				workerCalls++;
				if (workerCalls < 3) return Promise.reject(queueFullFailure());

				return Promise.resolve({ ok: true, document: { values: { movie: { title: "Worker title" } } } });
			},
		});

		expect(document?.values).toEqual({ movie: { title: "Worker title" } });
		expect(workerCalls).toBe(3);
	});

	test("rejects with queue-full when pool capacity never frees within the queue wait budget", async () => {
		const parse = readXmlDocument("<movie><title>Never admitted</title></movie>", {
			thresholdBytes: 8,
			workerTimeoutMs: 60,
			parseInWorker: () => Promise.reject(queueFullFailure()),
		});

		await expect(parse).rejects.toMatchObject({ category: "internal", code: "sidecar.xml_parse_worker_queue_full" });
	});

	test("settles as cancelled when the caller aborts while waiting for pool capacity", async () => {
		const controller = new AbortController();
		let workerCalls = 0;
		const parse = readXmlDocument("<movie><title>Waiting</title></movie>", {
			thresholdBytes: 8,
			workerTimeoutMs: 5_000,
			signal: controller.signal,
			parseInWorker: () => {
				workerCalls++;
				if (workerCalls === 1) setTimeout(() => controller.abort(), 5);

				return Promise.reject(queueFullFailure());
			},
		});

		await expect(parse).rejects.toMatchObject({ name: "CancellationError" });
	});
});

describe("hasForbiddenXmlDeclaration", () => {
	test("rejects a DTD or entity declaration whatever its case", () => {
		expect(hasForbiddenXmlDeclaration(`<!DOCTYPE foo [<!ENTITY x "y">]><foo>&x;</foo>`)).toBe(true);
		expect(hasForbiddenXmlDeclaration("<!doctype foo><foo/>")).toBe(true);
		expect(hasForbiddenXmlDeclaration(`<!Entity x "y"><foo>&x;</foo>`)).toBe(true);
		expect(hasForbiddenXmlDeclaration("<movie><title>Plain</title></movie>")).toBe(false);
		// A `<!` that is not a declaration passes: pins the regex, not just the pre-gate.
		expect(hasForbiddenXmlDeclaration("<!-- comment --><foo/>")).toBe(false);
		expect(hasForbiddenXmlDeclaration("<![CDATA[plain]]><foo/>")).toBe(false);
	});

	test("a document without '<!' never runs the DTD/entity regex", () => {
		const regexTest = spyOn(RegExp.prototype, "test");
		let verdict = true;
		let regexCalls = -1;
		try {
			verdict = hasForbiddenXmlDeclaration("<movie><title>No declarations</title></movie>");
			regexCalls = regexTest.mock.calls.length;
		} finally {
			regexTest.mockRestore();
		}

		expect(verdict).toBe(false);
		expect(regexCalls).toBe(0);
	});
});

function queueFullFailure(): DomainError {
	return new DomainError("internal", "XML parse worker queue is full", { code: "sidecar.xml_parse_worker_queue_full" });
}

function randomText(random: () => number, maxLength: number): string {
	const characters = ["a", "Z", " ", "\n", "é", "ż", "😀", "<", ">", "&"];
	return Array.from({ length: Math.floor(random() * maxLength) }, () => characters[Math.floor(random() * characters.length)] ?? "a").join(
		"",
	);
}

/** Text as a hostile sidecar can carry it: markup metacharacters, controls, quotes and non-ASCII. */
const ARBITRARY_XML_CHARS = [
	...Array.from("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<>/&;=\"'?![]- \n\r\t\\", (char) => char),
	"\u0000",
	"\u0001",
	"é",
	"ż",
	"😀",
	"<!DOCTYPE",
	"<!ENTITY",
];

function randomArbitraryXmlText(random: () => number, maxLength: number): string {
	return Array.from(
		{ length: Math.floor(random() * maxLength) },
		() => ARBITRARY_XML_CHARS[Math.floor(random() * ARBITRARY_XML_CHARS.length)] ?? "a",
	).join("");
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

test("the worker threshold scales with the speed factor between the measured cap and floor", () => {
	expect(resolveXmlParseWorkerThresholdBytes(1)).toBe(512 * 1024);
	// A faster host keeps the measured ceiling - more inline work is still cheap there.
	expect(resolveXmlParseWorkerThresholdBytes(1.5)).toBe(512 * 1024);
	expect(resolveXmlParseWorkerThresholdBytes(0.5)).toBe(256 * 1024);
	// The slowest factor the boot measurement reports, and anything below it, takes the floor.
	expect(resolveXmlParseWorkerThresholdBytes(0.35)).toBe(183_501);
	expect(resolveXmlParseWorkerThresholdBytes(0.1)).toBe(183_501);
});

test("readXmlDocument survives arbitrary bytes: never rejects, guards DTD/entity input, and is deterministic", async () => {
	await checkPropertyAsync(
		custom((random) => randomArbitraryXmlText(random, 200)),
		async (input) => {
			const first = await readXmlDocument(input, { thresholdBytes: MAX_XML_DOCUMENT_BYTES });
			const second = await readXmlDocument(input, { thresholdBytes: MAX_XML_DOCUMENT_BYTES });

			expect(second).toEqual(first);
			if (hasForbiddenXmlDeclaration(input)) expect(first).toBeNull();
			if (first !== null) expect(isRecord(first.values)).toBe(true);
		},
		{ runs: 250, seed: 0x584d4c46 },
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
