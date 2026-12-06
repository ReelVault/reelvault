/** Hosts GitHub serves one repository from: its web, API, archive and raw-content endpoints. */
const GITHUB_HOSTS = new Set(["github.com", "api.github.com", "codeload.github.com", "raw.githubusercontent.com"]);

function hostOf(url: string): string | null {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return null;
	}
}

/**
 * Whether a repository's bearer token may be sent with a request for `downloadUrl`. A catalog manifest chooses its
 * download URLs, so a compromised or careless manifest must not be able to collect the token on a third-party host.
 * The token goes to the repository's own origin, and between GitHub's own endpoints.
 */
export function tokenMayAccompany(repositoryUrl: string, downloadUrl: string): boolean {
	try {
		if (new URL(repositoryUrl).origin === new URL(downloadUrl).origin) return true;
	} catch {
		return false;
	}
	const repositoryHost = hostOf(repositoryUrl);
	const downloadHost = hostOf(downloadUrl);

	return repositoryHost !== null && downloadHost !== null && GITHUB_HOSTS.has(repositoryHost) && GITHUB_HOSTS.has(downloadHost);
}
