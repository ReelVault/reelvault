/** Where a benchmark run came from; optional because a project may not be a git checkout. */
export interface GitInfo {
	commit: string;
	branch: string;
	dirty: boolean;
	filesChanged: number;
}

async function runGit(args: readonly string[], cwd: string): Promise<string | undefined> {
	try {
		const child = Bun.spawn({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "ignore" });
		const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);

		return code === 0 ? text.trim() : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Commit, branch and dirty state of the checkout. Returns undefined outside a
 * git repository or without git on PATH, so it never fails a run.
 */
export async function collectGitInfo(cwd = process.cwd()): Promise<GitInfo | undefined> {
	const [commit, branch, status] = await Promise.all([
		runGit(["rev-parse", "--short", "HEAD"], cwd),
		runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd),
		// Untracked files are excluded: on a big dirty tree they make status slow
		// and they say nothing about the measured code.
		runGit(["status", "--porcelain", "--untracked-files=no"], cwd),
	]);
	if (!commit) return undefined;
	const files = status ? status.split("\n").filter((line) => line.length > 0) : [];

	return { commit, branch: branch ?? "HEAD", dirty: files.length > 0, filesChanged: files.length };
}

/** One-line description for a report header. */
export function describeGit(git: GitInfo | undefined): string {
	if (!git) return "not a git checkout";

	return `${git.branch}@${git.commit}${git.dirty ? ` (dirty: ${git.filesChanged} file(s))` : ""}`;
}
