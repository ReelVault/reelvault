import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { extractReleaseNotes } from "./release-notes.script";

const tempDirs: string[] = [];
afterEach(() => {
	for (const directory of tempDirs.splice(0)) rmSync(directory, { force: true, recursive: true });
});

const CHANGELOG = `# v1.7.0

### Fixes

- First fix.

# v1.6.1

### Fixes

- Old fix.
`;

describe("extractReleaseNotes", () => {
	test("returns the section under the exact version heading without the next release", () => {
		expect(extractReleaseNotes(CHANGELOG, "1.7.0")).toBe("### Fixes\n\n- First fix.\n");
		expect(extractReleaseNotes(CHANGELOG, "v1.6.1")).toBe("### Fixes\n\n- Old fix.\n");
	});

	test("returns null when the version has no section or only an empty heading", () => {
		expect(extractReleaseNotes(CHANGELOG, "1.5.0")).toBeNull();
		expect(extractReleaseNotes("# v1.7.0\n\n# v1.6.1\n\n- Old\n", "1.7.0")).toBeNull();
	});

	test("does not confuse a version prefix with another release", () => {
		expect(extractReleaseNotes("# v1.7.0-rc.1\n\n- Candidate\n", "1.7.0")).toBeNull();
	});

	test("writes the extracted notes to the output path through the CLI", async () => {
		const directory = mkdtempSync(join(tmpdir(), "rv-release-notes-"));
		tempDirs.push(directory);
		await Bun.write(join(directory, "CHANGELOG.md"), CHANGELOG);
		const output = join(directory, "notes.md");

		const result = Bun.spawnSync(
			[bunExecutable(), join(import.meta.dir, "release-notes.script.ts"), "1.7.0", "--root", directory, "--output", output],
			{ stdout: "pipe", stderr: "pipe" },
		);

		expect(result.exitCode).toBe(0);
		expect(await Bun.file(output).text()).toBe("### Fixes\n\n- First fix.\n");
	});
});

function bunExecutable(): string {
	return process.execPath;
}
