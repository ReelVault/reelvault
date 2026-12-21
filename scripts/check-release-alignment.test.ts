import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { checkServerAlignment, contractForRelease, isSdkPinAligned } from "./check-release-alignment";

const SCRIPT = resolve(import.meta.dir, "check-release-alignment.ts");

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * Stands in for the shipped version constants, which re-export the SDK's contract literal:
 * what the gate reads is the exported value, so the fixture derives it from its package version.
 */
const DERIVED_CONSTANTS = `import pkg from "../../package.json";

export const SERVER_VERSION: string = pkg.version;

export function contractVersionOf(release: string): string {
	const [major = "0", minor = "0"] = release.split(".");

	return \`\${major}.\${minor}.0\`;
}

export const API_CONTRACT_VERSION = contractVersionOf(pkg.version);
`;

function manifest(version: string, sdk: string): string {
	return JSON.stringify({ name: "fixture-server", version, engines: { bun: ">=1.4.4" }, dependencies: { "@reelvault/sdk": sdk } }, null, 2);
}

/** Writes a fixture checkout and returns its root. Every test gets its own directory, so module caches never mix. */
async function fixture(files: { version: string; sdk: string; constants?: string }): Promise<string> {
	const root = mkdtempSync(join(tmpdir(), "release-alignment-server-"));
	roots.push(root);
	const write = async (path: string, content: string) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		await Bun.write(join(root, path), content);
	};
	await write("package.json", manifest(files.version, files.sdk));
	await write("src/config/version.constants.ts", files.constants ?? DERIVED_CONSTANTS);
	return root;
}

describe("contractForRelease", () => {
	test("maps a release to the contract of its minor line", () => {
		expect(contractForRelease("1.5.1")).toBe("1.5.0");
		expect(contractForRelease("2.0.7")).toBe("2.0.0");
		expect(contractForRelease("1.6.0-rc.1")).toBe("1.6.0");
	});

	test("rejects values that are not release versions", () => {
		expect(contractForRelease("1.5")).toBeNull();
		expect(contractForRelease("latest")).toBeNull();
	});
});

describe("isSdkPinAligned", () => {
	test("accepts any patch on the contract's minor line", () => {
		expect(isSdkPinAligned("^1.6.0", "1.6.0")).toBe(true);
		expect(isSdkPinAligned("^1.6.1", "1.6.0")).toBe(true);
		expect(isSdkPinAligned("^1.6.42", "1.6.0")).toBe(true);
		expect(isSdkPinAligned("^1.5.9", "1.5.0")).toBe(true);
	});

	test("refuses pins on another line and pins without a caret", () => {
		expect(isSdkPinAligned("^1.5.9", "1.6.0")).toBe(false);
		expect(isSdkPinAligned("^1.7.0", "1.6.0")).toBe(false);
		expect(isSdkPinAligned("^2.6.0", "1.6.0")).toBe(false);
		expect(isSdkPinAligned("1.6.1", "1.6.0")).toBe(false);
		expect(isSdkPinAligned("~1.6.1", "1.6.0")).toBe(false);
		expect(isSdkPinAligned("^1.6", "1.6.0")).toBe(false);
		expect(isSdkPinAligned("^1.6.1-beta.1", "1.6.0")).toBe(false);
		expect(isSdkPinAligned(undefined, "1.6.0")).toBe(false);
	});
});

describe("checkServerAlignment", () => {
	test("passes when package.json, the contract and the SDK pin all agree with the release", async () => {
		const root = await fixture({ version: "1.5.1", sdk: "^1.5.0" });

		expect(await checkServerAlignment(root, "1.5.1")).toEqual([]);
	});

	test("passes when the SDK pin is a later patch on the release line", async () => {
		const root = await fixture({ version: "1.6.0", sdk: "^1.6.1" });

		expect(await checkServerAlignment(root, "1.6.0")).toEqual([]);
	});

	test("passes for a tag-driven pre-release when the package, contract and SDK pin align", async () => {
		const root = await fixture({ version: "1.6.0-rc.1", sdk: "^1.6.0" });

		expect(await checkServerAlignment(root, "1.6.0-rc.1")).toEqual([]);
	});

	test("fails when the API contract constant does not follow the release line", async () => {
		const root = await fixture({
			version: "1.5.1",
			sdk: "^1.5.0",
			constants: `export const API_CONTRACT_VERSION = "1.4.0";\n`,
		});

		const problems = await checkServerAlignment(root, "1.5.1");

		expect(problems).toEqual([{ check: "api contract", message: "API_CONTRACT_VERSION is 1.4.0, release 1.5.1 needs 1.5.0" }]);
	});

	test("fails when package.json names a different version than the release", async () => {
		const root = await fixture({ version: "1.5.2", sdk: "^1.5.0" });

		const problems = await checkServerAlignment(root, "1.5.1");

		expect(problems.map((problem) => problem.check)).toEqual(["package version"]);
	});

	test("fails when the SDK is pinned to another line or to an exact version", async () => {
		const otherLine = await fixture({ version: "1.5.1", sdk: "^1.4.0" });
		const nextLine = await fixture({ version: "1.5.1", sdk: "^1.6.0" });
		const exact = await fixture({ version: "1.5.1", sdk: "1.5.0" });

		expect((await checkServerAlignment(otherLine, "1.5.1")).map((problem) => problem.check)).toEqual(["sdk pin"]);
		expect((await checkServerAlignment(nextLine, "1.5.1")).map((problem) => problem.check)).toEqual(["sdk pin"]);
		expect((await checkServerAlignment(exact, "1.5.1")).map((problem) => problem.check)).toEqual(["sdk pin"]);
	});

	test("fails when the constants file cannot be loaded", async () => {
		const root = await fixture({ version: "1.5.1", sdk: "^1.5.0", constants: "export const API_CONTRACT_VERSION = ;\n" });

		const problems = await checkServerAlignment(root, "1.5.1");

		expect(problems.map((problem) => problem.check)).toEqual(["api contract"]);
	});

	test("refuses a value that is not a release version", async () => {
		const root = await fixture({ version: "1.5.1", sdk: "^1.5.0" });

		expect((await checkServerAlignment(root, "1.5")).map((problem) => problem.check)).toEqual(["release"]);
	});
});

describe("bun scripts/check-release-alignment.ts", () => {
	async function run(args: string[]): Promise<{ exitCode: number; stderr: string }> {
		const child = Bun.spawn(["bun", SCRIPT, ...args], { stdout: "pipe", stderr: "pipe" });
		const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
		return { exitCode, stderr };
	}

	test("exits 0 on a matching checkout", async () => {
		const root = await fixture({ version: "1.5.1", sdk: "^1.5.0" });

		expect((await run(["1.5.1", "--root", root])).exitCode).toBe(0);
	});

	test("exits 1 and names the drift on a mismatched checkout", async () => {
		const root = await fixture({ version: "1.5.1", sdk: "^1.4.0", constants: `export const API_CONTRACT_VERSION = "1.4.0";\n` });

		const result = await run(["v1.5.1", "--root", root]);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("[api contract]");
		expect(result.stderr).toContain("[sdk pin]");
	});

	test("never rewrites package.json, even on drift", async () => {
		const root = await fixture({ version: "1.5.2", sdk: "^1.4.0" });
		const before = await Bun.file(join(root, "package.json")).text();

		await run(["1.5.1", "--root", root]);

		expect(await Bun.file(join(root, "package.json")).text()).toBe(before);
	});
});
