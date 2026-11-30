import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const RULE_PATH = join(import.meta.dir, "detach-provider-call.grit");
const BIN_PATH = join(import.meta.dir, "..", "..", "node_modules", ".bin");

const FIXTURE = `declare function providerCall(): Promise<void>;
declare function checkExists(): Promise<void>;

detach(fetch("https://example.com"));
detach(providerCall());
detach(checkExists());
`;

let directory = "";
let output = "";

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "reelvault-detach-rule-"));
	const config = join(directory, "biome.json");
	const fixture = join(directory, "fixture.ts");
	await writeFile(config, JSON.stringify({ root: true, plugins: [{ path: RULE_PATH, includes: ["**/*.ts"] }] }));
	await writeFile(fixture, FIXTURE);

	const biome = Bun.which("biome", { PATH: `${BIN_PATH}${delimiter}${process.env.PATH ?? ""}` }) ?? "biome";
	const proc = Bun.spawn([biome, "check", "--config-path", config, fixture], { stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	await proc.exited;
	output = `${stdout}${stderr}`;
});

afterAll(async () => {
	if (directory) await rm(directory, { recursive: true, force: true });
});

describe("detach-provider-call grit rule", () => {
	test("reports direct network and provider calls but leaves a total helper alone", () => {
		const diagnostics = output.match(/Do not detach a call that can reject/g) ?? [];

		expect(diagnostics).toHaveLength(2);
		expect(output).toContain('detach(fetch("https://example.com"));');
		expect(output).toContain("detach(providerCall());");
		expect(output).not.toContain("fixture.ts:6:1");
	});
});
