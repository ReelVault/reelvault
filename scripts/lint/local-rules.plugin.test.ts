import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PLUGIN_PATH = join(import.meta.dir, "local-rules.plugin.ts");

const FIXTURE = `declare function detach<T>(work: T): T;
declare function providerCall(): Promise<void>;
declare function checkExists(): Promise<void>;

detach(fetch("https://example.com"));
detach(providerCall());
detach(checkExists());
`;

const BUNFIG = `[lint]
plugins = ["./local-rules.plugin.ts"]

[lint.rules]
"reelvault/detach-provider-call" = "error"
`;

let directory = "";
let output = "";
let exitCode = 0;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "reelvault-detach-rule-"));
	await writeFile(join(directory, "bunfig.toml"), BUNFIG);
	await writeFile(join(directory, "local-rules.plugin.ts"), await readFile(PLUGIN_PATH, "utf8"));
	await writeFile(join(directory, "fixture.ts"), FIXTURE);

	const proc = Bun.spawn([process.execPath, "lint", "--no-script", "fixture.ts"], {
		cwd: directory,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	exitCode = await proc.exited;
	output = `${stdout}${stderr}`;
});

afterAll(async () => {
	if (directory) await rm(directory, { recursive: true, force: true });
});

describe("detach-provider-call local rule", () => {
	test("reports direct network and provider calls but leaves a total helper alone", () => {
		const annotations = [...output.matchAll(/::error file=[^,\n]*fixture\.ts,line=(\d+)/g)].map((match) => Number(match[1]));
		const reportedLines =
			annotations.length > 0
				? annotations
				: [...output.matchAll(/<error file="(?:[^"]*\/)?fixture\.ts" line="(\d+)"/g)].map((match) => Number(match[1]));

		if (exitCode !== 1 || reportedLines.length !== 2) throw new Error(`bun lint exit ${exitCode}: ${output}`);

		// Lines 5 and 6 are detach(fetch(...)) and detach(providerCall()); line 7 is the total helper.
		expect(reportedLines).toEqual([5, 6]);
	});
});
