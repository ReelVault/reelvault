import { describe, expect, test } from "bun:test";

import { findingsOf } from "./blocking-calls.script";

describe("blocking-calls lint", () => {
	test("reports fflate zip calls and recursive deletes without a justification marker", () => {
		const source = [
			"zipSync(entries, { level: 3 });",
			"unzipSync(data);",
			"rmSync(path, { recursive: true, force: true });",
			"removeTreeSync(path);",
		].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([
			{ file: "fixture.ts", line: 1, text: "zipSync(entries, { level: 3 });" },
			{ file: "fixture.ts", line: 2, text: "unzipSync(data);" },
			{ file: "fixture.ts", line: 3, text: "rmSync(path, { recursive: true, force: true });" },
			{ file: "fixture.ts", line: 4, text: "removeTreeSync(path);" },
		]);
	});

	test("a per-call marker with a reason explains the call below it", () => {
		const source = ["// blocks: ok — the bundle is capped at 2 MiB before zipping", "zipSync(entries);"].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([]);
	});

	test("a marker without a reason explains nothing", () => {
		const source = ["// blocks: ok", "rmSync(path, { recursive: true });"].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([{ file: "fixture.ts", line: 2, text: "rmSync(path, { recursive: true });" }]);
	});

	test("an ok-file marker after the calls it would excuse explains nothing", () => {
		const source = [
			'readFileSync(marker, "utf8");',
			"// blocks: ok-file — reads and writes marker files of a few bytes during an update",
		].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([{ file: "fixture.ts", line: 1, text: 'readFileSync(marker, "utf8");' }]);
	});

	test("an ok-file marker below the first code line does not excuse later calls", () => {
		const source = [
			'readFileSync(marker, "utf8");',
			"// blocks: ok-file — reads and writes marker files of a few bytes during an update",
			"const other = 1;",
			"writeFileSync(marker, version);",
		].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([
			{ file: "fixture.ts", line: 1, text: 'readFileSync(marker, "utf8");' },
			{ file: "fixture.ts", line: 4, text: "writeFileSync(marker, version);" },
		]);
	});

	test("a blank line before the header marker keeps it a header marker", () => {
		const source = [
			"",
			"// blocks: ok-file — reads and writes marker files of a few bytes during an update",
			'readFileSync(marker, "utf8");',
		].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([]);
	});

	test("reports a call through a const alias of a blocking call", () => {
		const source = ["const rf = readFileSync;", "rf(path);"].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([{ file: "fixture.ts", line: 2, text: "rf(path);" }]);
	});

	test("reports calls through import and destructure renames of blocking calls", () => {
		const source = [
			'import { readFileSync as readWhole } from "node:fs";',
			"const { writeFileSync: persist } = nodeFs;",
			"readWhole(path);",
			'persist(path, "data");',
		].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([
			{ file: "fixture.ts", line: 3, text: "readWhole(path);" },
			{ file: "fixture.ts", line: 4, text: 'persist(path, "data");' },
		]);
	});

	test("reports a call through an alias of an alias", () => {
		const source = ["const readWhole = readFileSync;", "const rf = readWhole;", "rf(path);"].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([{ file: "fixture.ts", line: 3, text: "rf(path);" }]);
	});

	test("a per-call marker above an aliased call explains it", () => {
		const source = ["const rf = readFileSync;", "// blocks: ok — the marker file is a few bytes", "rf(path);"].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([]);
	});

	test("an alias that is never called reports nothing", () => {
		const source = ["const rf = readFileSync;", "const other = unwrap(rf);"].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([]);
	});

	test("a file header marker explains every justified call in the file", () => {
		const source = [
			"// blocks: ok-file — reads and writes marker files of a few bytes during an update",
			'readFileSync(marker, "utf8");',
			"writeFileSync(marker, version);",
		].join("\n");

		expect(findingsOf("fixture.ts", source)).toEqual([]);
	});
});
