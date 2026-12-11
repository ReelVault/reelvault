import { expect, test } from "bun:test";
import { DomainError } from "@/utils/errors/domain.errors";
import { assertSftpSupported, sftpBinariesAvailable } from "./sftp-target.adapter";

function failureCode(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		if (error instanceof DomainError) return error.code;
	}

	return "no_error";
}

test("reports a stable unsupported code when the host has no SFTP tools", () => {
	expect(failureCode(() => assertSftpSupported("sftp-target", () => null))).toBe("backup.target_unsupported");
});

test("uses the host sftp binary when present", () => {
	expect(sftpBinariesAvailable(() => null)).toBe(false);
	expect(sftpBinariesAvailable((name) => (name === "sftp" ? "/usr/bin/sftp" : null))).toBe(true);
});
