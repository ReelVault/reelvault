import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const SCANNED_ROOTS = ["src", "scripts"] as const;
const COMPAT_SDK_IMPORT = /(?:from|import\s*\()\s*["']@reelvault\/sdk\/compat(?:[/"'])/;

function sourceFiles(directory: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist") continue;
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...sourceFiles(path));
			continue;
		}
		if (entry.name.endsWith(".ts")) files.push(path);
	}

	return files;
}

test("the server source imports no compat SDK entry", () => {
	const files: string[] = [];
	const offenders: string[] = [];
	for (const root of SCANNED_ROOTS) {
		for (const file of sourceFiles(join(ROOT, root))) {
			files.push(relative(ROOT, file));
			if (COMPAT_SDK_IMPORT.test(readFileSync(file, "utf8"))) offenders.push(relative(ROOT, file));
		}
	}

	expect(files).toContain("src/api/routes/compat/api-1-6.routes.ts");
	expect(offenders).toEqual([]);
});
