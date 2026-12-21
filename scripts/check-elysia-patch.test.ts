import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { checkElysiaPatch } from "./check-elysia-patch";

const SCRIPT = resolve(import.meta.dir, "check-elysia-patch.ts");
const PATCHED_SCHEMA = [
	"if (schema.anyOf) {",
	'  if (expectedProperty === "default") return expectedProperty in schema;',
	"}",
	'} else if (property.anyOf && expectedProperty !== "default") {',
].join("\n");
const UNPATCHED_SCHEMA = ["if (schema.anyOf)", "  return schema.anyOf.some(", "} else if (property.anyOf) {"].join("\n");
const PATCHED_COMPOSE = [
	'if(r.method==="HEAD"&&!router.find("HEAD",p)){',
	"if(_res.status<200||_res.status===204||_res.status===304)return new Response(null,{status:_res.status});",
	"if(_ht.status<200||_ht.status===204||_ht.status===304)return new Response(null,{status:_ht.status});",
].join("\n");
const UNPATCHED_COMPOSE = 'if(r.method==="HEAD"){';

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface FixtureOptions {
	keyVersion?: string;
	lockedVersion?: string;
	patchFile?: boolean;
	installedVersion?: string;
	mjs?: string;
	js?: string;
	composeMjs?: string;
	composeJs?: string;
	installed?: boolean;
}

/** Writes a fixture checkout whose patch, lock and installed Elysia agree unless an option drifts them. */
async function fixture(options?: FixtureOptions): Promise<string> {
	const root = mkdtempSync(join(tmpdir(), "elysia-patch-server-"));
	roots.push(root);
	const keyVersion = options?.keyVersion ?? "1.4.32";
	const write = async (path: string, content: string) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		await Bun.write(join(root, path), content);
	};

	await write(
		"package.json",
		JSON.stringify({ patchedDependencies: { [`elysia@${keyVersion}`]: `patches/elysia@${keyVersion}.patch` } }, null, 2),
	);
	await write(
		"bun.lock",
		`{\n  "packages": {\n    "elysia": ["elysia@${options?.lockedVersion ?? "1.4.32"}", "", {}, "sha512-fixture"],\n  },\n}\n`,
	);
	if (options?.patchFile !== false) await write(`patches/elysia@${keyVersion}.patch`, `${PATCHED_SCHEMA}\n${PATCHED_COMPOSE}\n`);
	if (options?.installed !== false) {
		await write("node_modules/elysia/package.json", JSON.stringify({ version: options?.installedVersion ?? keyVersion }));
		await write("node_modules/elysia/dist/schema.mjs", options?.mjs ?? PATCHED_SCHEMA);
		await write("node_modules/elysia/dist/schema.js", options?.js ?? PATCHED_SCHEMA);
		await write("node_modules/elysia/dist/compose.mjs", options?.composeMjs ?? PATCHED_COMPOSE);
		await write("node_modules/elysia/dist/compose.js", options?.composeJs ?? PATCHED_COMPOSE);
	}
	return root;
}

describe("checkElysiaPatch", () => {
	test("passes when the patch key, the lock, the patch file and both installed builds agree", async () => {
		const root = await fixture();

		expect(await checkElysiaPatch(root)).toEqual([]);
	});

	test("passes source-only without an installed elysia", async () => {
		const root = await fixture({ installed: false });

		expect(await checkElysiaPatch(root, { sourceOnly: true })).toEqual([]);
	});

	test("fails when the patch file named by patchedDependencies does not exist", async () => {
		const root = await fixture({ patchFile: false });

		expect((await checkElysiaPatch(root)).map((problem) => problem.check)).toEqual(["patch file"]);
	});

	test("fails when the patch key version does not match the locked version", async () => {
		const root = await fixture({ keyVersion: "1.4.33" });

		expect((await checkElysiaPatch(root)).map((problem) => problem.check)).toEqual(["patch key"]);
	});

	test("fails when the installed ESM schema lost the patch markers", async () => {
		const root = await fixture({ mjs: UNPATCHED_SCHEMA });

		expect((await checkElysiaPatch(root)).map((problem) => problem.check)).toEqual(["patch marker", "patch marker"]);
	});

	test("fails when the installed CJS schema lost the patch markers", async () => {
		const root = await fixture({ js: UNPATCHED_SCHEMA });

		expect((await checkElysiaPatch(root)).map((problem) => problem.check)).toEqual(["patch marker", "patch marker"]);
	});

	test("fails when the installed ESM compose lost the HEAD wrapper markers", async () => {
		const root = await fixture({ composeMjs: UNPATCHED_COMPOSE });

		expect((await checkElysiaPatch(root)).map((problem) => problem.check)).toEqual(["patch marker", "patch marker", "patch marker"]);
	});

	test("fails when the installed CJS compose lost the HEAD wrapper markers", async () => {
		const root = await fixture({ composeJs: UNPATCHED_COMPOSE });

		expect((await checkElysiaPatch(root)).map((problem) => problem.check)).toEqual(["patch marker", "patch marker", "patch marker"]);
	});

	test("fails when no elysia patch is declared", async () => {
		const root = await fixture({ installed: false });
		await Bun.write(join(root, "package.json"), JSON.stringify({ patchedDependencies: {} }));

		expect((await checkElysiaPatch(root, { sourceOnly: true })).map((problem) => problem.check)).toEqual(["patchedDependencies"]);
	});
});

describe("bun scripts/check-elysia-patch.ts", () => {
	async function run(args: string[]): Promise<{ exitCode: number; stderr: string }> {
		const child = Bun.spawn(["bun", SCRIPT, ...args], { stdout: "pipe", stderr: "pipe" });
		const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
		return { exitCode, stderr };
	}

	test("exits 0 on a matching checkout", async () => {
		const root = await fixture();

		expect((await run(["--root", root])).exitCode).toBe(0);
	});

	test("exits 1 and names the drift on a mismatched checkout", async () => {
		const root = await fixture({ js: UNPATCHED_SCHEMA });

		const result = await run(["--root", root]);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("[patch marker]");
		expect(result.stderr).toContain("dist/schema.js");
	});
});
