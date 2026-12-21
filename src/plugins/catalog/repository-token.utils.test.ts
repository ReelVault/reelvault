import { expect, test } from "bun:test";

import { checkProperty, custom } from "../../../tests/helpers/property.helper";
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

const GITHUB_HOSTS = ["github.com", "api.github.com", "codeload.github.com", "raw.githubusercontent.com"];

function randomLabel(random: () => number): string {
	return Array.from({ length: 1 + Math.floor(random() * 6) }, () => String.fromCharCode(97 + Math.floor(random() * 26))).join("");
}

test("a token accompanies exactly the repository's own origin or another GitHub endpoint", () => {
	checkProperty(
		custom((random) => {
			const host = `${randomLabel(random)}.${randomLabel(random)}.test`;
			const scheme = random() < 0.5 ? "https" : "http";
			const port = random() < 0.5 ? "" : `:${1000 + Math.floor(random() * 5000)}`;
			const otherScheme = scheme === "https" ? "http" : "https";
			const roll = random();
			let download: string;
			if (roll < 0.4) download = `${scheme}://${host}${port}/dl/a.tgz`;
			else if (roll < 0.65) download = `${otherScheme}://${host}${port}/dl/a.tgz`;
			else download = `https://${randomLabel(random)}.${randomLabel(random)}.test/dl/a.tgz`;

			return { repository: `${scheme}://${host}${port}/catalog.json`, download };
		}),
		({ repository, download }) => {
			const repositoryUrl = new URL(repository);
			const downloadUrl = new URL(download);
			const sameOrigin = repositoryUrl.origin === downloadUrl.origin;
			const bothGithub = GITHUB_HOSTS.includes(repositoryUrl.hostname) && GITHUB_HOSTS.includes(downloadUrl.hostname);

			expect(tokenMayAccompany(repository, download)).toBe(sameOrigin || bothGithub);
		},
		{ runs: 300, seed: 0x544f4b45 },
	);
});

test("GitHub endpoints share the token and lookalike hosts do not", () => {
	checkProperty(
		custom((random) => ({
			repositoryHost: GITHUB_HOSTS[Math.floor(random() * GITHUB_HOSTS.length)] ?? "github.com",
			downloadHost:
				random() < 0.5
					? (GITHUB_HOSTS[Math.floor(random() * GITHUB_HOSTS.length)] ?? "github.com")
					: `evil${GITHUB_HOSTS[Math.floor(random() * GITHUB_HOSTS.length)] ?? "github.com"}`,
		})),
		({ repositoryHost, downloadHost }) => {
			expect(tokenMayAccompany(`https://${repositoryHost}/catalog.json`, `https://${downloadHost}/dl.tgz`)).toBe(
				GITHUB_HOSTS.includes(downloadHost),
			);
		},
		{ runs: 300, seed: 0x47495448 },
	);
});
