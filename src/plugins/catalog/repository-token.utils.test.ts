import { expect, test } from "bun:test";
import { tokenMayAccompany } from "./repository-token.utils";

test.each([
	["https://plugins.example.com/catalog.json", "https://plugins.example.com/dl/a.tgz", true],
	["https://raw.githubusercontent.com/org/repo/main/catalog.json", "https://api.github.com/repos/org/repo/tarball/v1", true],
	["https://plugins.example.com/catalog.json", "https://evil.example.net/a.tgz", false],
	["https://plugins.example.com/catalog.json", "https://plugins.example.com.evil.net/a.tgz", false],
	["https://plugins.example.com/catalog.json", "https://api.github.com/repos/org/repo/tarball/v1", false],
	["https://plugins.example.com/catalog.json", "not a url", false],
])("sends the repository token for %s to %s: %p", (repositoryUrl, downloadUrl, expected) => {
	expect(tokenMayAccompany(repositoryUrl, downloadUrl)).toBe(expected);
});
