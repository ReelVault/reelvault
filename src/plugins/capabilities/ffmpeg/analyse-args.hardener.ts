import { isAbsolute, resolve } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { getEffectiveHwaccel } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import { hardwareDecodeArgs } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
import { activeLibraryRootPaths } from "@/services/libraries/libraries.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isSubpath, resolveConfinedRealPath } from "@/utils/filesystem/path.utils";

/** Flags that read a caller-supplied local file outside the media input. */
const BANNED_ANALYSE_FLAGS = new Set([
	"-attach",
	"-dump_attachment",
	"-filter_script",
	"-filter_complex_script",
	// These write a file named by their value, so they can reach a path outside the output root.
	"-passlogfile",
	"-sdp_file",
	"-vstats_file",
]);
/**
 * ffmpeg options that take no value. Together with VALUE_OPTIONS this is the whole allow-list: an option in neither set is refused,
 * because the token after it could be its value or the output, and the hardener must not guess which. A stream specifier
 * (`-c:a`, `-filter:v`) is matched by its base name.
 */
const BOOLEAN_OPTIONS = new Set([
	"-accurate_seek",
	"-an",
	"-autorotate",
	"-benchmark",
	"-bitexact",
	"-copyts",
	"-debug_ts",
	"-dn",
	"-fix_sub_duration",
	"-hide_banner",
	"-ignore_unknown",
	"-n",
	"-noaccurate_seek",
	"-noautorotate",
	"-nostats",
	"-nostdin",
	"-re",
	"-shortest",
	"-sn",
	"-stats",
	"-stdin",
	"-vn",
	"-xerror",
	"-y",
]);
/**
 * ffmpeg options that take one value: the token after one of them is consumed as that value. `-i` is here too; its value is an
 * input, not an output. Options that name a file to write (`-progress`, `-report`, `-vstats`) are deliberately absent.
 */
const VALUE_OPTIONS = new Set([
	"-acodec",
	"-ab",
	"-ac",
	"-af",
	"-analyzeduration",
	"-aframes",
	"-ar",
	"-async",
	"-atag",
	"-b",
	"-bf",
	"-bufsize",
	"-c",
	"-channel_layout",
	"-codec",
	"-crf",
	"-discard",
	"-disposition",
	"-err_detect",
	"-f",
	"-fflags",
	"-filter",
	"-filter_complex",
	"-filter_complex_threads",
	"-filter_threads",
	"-fps_mode",
	"-frames",
	"-g",
	"-hwaccel",
	"-hwaccel_device",
	"-hwaccel_output_format",
	"-i",
	"-itsoffset",
	"-lavfi",
	"-loglevel",
	"-map",
	"-map_chapters",
	"-map_metadata",
	"-max_muxing_queue_size",
	"-maxrate",
	"-metadata",
	"-pix_fmt",
	"-preset",
	"-probesize",
	"-profile",
	"-r",
	"-s",
	"-sample_fmt",
	"-scodec",
	"-skip_frame",
	"-ss",
	"-stream_loop",
	"-sws_flags",
	"-t",
	"-threads",
	"-to",
	"-tune",
	"-v",
	"-vcodec",
	"-vframes",
	"-vf",
	"-vsync",
	"-vtag",
]);
/**
 * Filter constructs that open arbitrary files: source filters (`movie=`, `amovie=`), subtitle renderers (`subtitles=`, `ass=`)
 * and any option that names a file (`textfile=`, `fontfile=`, `lut3d=file=`, `filename=`).
 */
const BANNED_FILTER_TOKENS_RE = /movie=|subtitles=|ass=|file(?:name)?=/i;
/** Demuxers that read a list of files (arbitrary local file read via a crafted list). */
const BANNED_INPUT_FORMATS = new Set(["data", "concat"]);

/** Prefers captured stderr; falls back to the exit code when stderr is empty or missing. */
export function processFailureDetail(stderr: string | null, exitCode: number | null, label: string): string {
	if (stderr !== null && stderr !== "") return stderr;

	return `${label} exited with code ${exitCode ?? "unknown"}`;
}

function refusal(message: string): DomainError {
	return new DomainError("validation", message, { code: "plugin.ffmpeg.security_violation" });
}

/** The number of tokens an option takes after it, or undefined when the allow-list does not know the option. */
function optionArity(arg: string): 0 | 1 | undefined {
	const name = arg.split(":")[0] ?? arg;
	if (BOOLEAN_OPTIONS.has(name)) return 0;
	if (VALUE_OPTIONS.has(name)) return 1;

	return undefined;
}

interface AnalyseArgs {
	/** The value of every `-i`. */
	readonly inputs: string[];
	/** Every positional token that is not an option value. `-` is the pipe and is not a file. */
	readonly outputs: string[];
}

/** Clamps a `-threads` value to the machine-wide ffmpeg budget; values at or under it (including `0` for auto) pass through. */
function clampThreadsValue(value: string, budget: number): string {
	const requested = Number(value);
	if (!Number.isFinite(requested) || requested <= budget) return value;

	return String(budget);
}

/** Splits an argv into its inputs and outputs, refusing any option the allow-list does not know. */
function parseAnalyseArgs(args: string[]): AnalyseArgs {
	const inputs: string[] = [];
	const outputs: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === undefined || arg === "-") continue;

		if (!arg.startsWith("-")) {
			outputs.push(arg);
			continue;
		}

		const arity = optionArity(arg);
		if (arity === undefined) throw refusal(`runAnalyse does not allow the ${arg} option`);
		if (arity === 0) continue;

		const value = args[index + 1];
		if (value === undefined) throw refusal(`runAnalyse option ${arg} needs a value`);
		if (arg === "-i") inputs.push(value);
		index += 1;
	}

	return { inputs, outputs };
}

/** The directories a plugin analysis may write to; inputs may also be read from them. */
function managedRoots(): string[] {
	return [serverConfig.paths.transcodes, serverConfig.paths.subtitles].map((root) => resolve(root));
}

const OUTSIDE_INPUT_MESSAGE = "runAnalyse input must be a file inside a library or a server-managed directory";

/**
 * Every input must be an absolute path to a file inside an active library or a managed directory. The real path is checked, so a
 * symbolic link planted in a library cannot name a file outside it.
 */
async function assertInputsConfined(inputs: readonly string[]): Promise<void> {
	if (inputs.length === 0) return;

	const roots = [...(await activeLibraryRootPaths()).map((root) => resolve(root)), ...managedRoots()];
	for (const input of inputs) {
		if (!isAbsolute(input)) throw refusal(OUTSIDE_INPUT_MESSAGE);

		const confined = await resolveConfinedRealPath(input, roots);
		if (confined.status !== "confined") throw refusal(OUTSIDE_INPUT_MESSAGE);
	}
}

/** Rejects the banned flags, input formats and filter tokens. */
function assertAnalyseArgsAllowed(args: string[]): void {
	if (args.includes("-protocol_whitelist")) {
		throw new DomainError("validation", "runAnalyse manages -protocol_whitelist itself", { code: "plugin.ffmpeg.security_violation" });
	}

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === undefined) continue;

		if (BANNED_ANALYSE_FLAGS.has(arg)) {
			throw new DomainError("validation", `runAnalyse does not allow ${arg}`, { code: "plugin.ffmpeg.security_violation" });
		}

		if (arg === "-f" && BANNED_INPUT_FORMATS.has(args[index + 1] ?? "")) {
			throw new DomainError("validation", `runAnalyse does not allow the '${args[index + 1] ?? "unknown"}' input format`, {
				code: "plugin.ffmpeg.security_violation",
			});
		}

		if (BANNED_FILTER_TOKENS_RE.test(arg)) {
			throw new DomainError("validation", "runAnalyse does not allow filters that open files", {
				code: "plugin.ffmpeg.security_violation",
			});
		}
	}
}

/**
 * Hardens plugin-supplied analysis argv: rejects banned flags/filters/formats and
 * options the allow-list does not know, confines every input to an active library
 * or a managed directory, restricts inputs to a local-file protocol whitelist
 * (blocks http/rtsp/… SSRF), clamps `-threads` to the machine's ffmpeg thread
 * budget, optionally adds hardware decode args, and requires every output to
 * stay inside server-managed directories.
 */
export async function hardenAnalyseArgs(args: string[], hardwareDecode: boolean): Promise<string[]> {
	assertAnalyseArgsAllowed(args);
	const parsed = parseAnalyseArgs(args);
	await assertInputsConfined(parsed.inputs);

	const hwArgs = hardwareDecode ? hardwareDecodeArgs(getEffectiveHwaccel()) : [];
	const threadBudget = systemResourcesService.getFfmpegThreads();
	const hardened: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === undefined) continue;

		if (arg === "-i") {
			// Per-input options: restrict every input to local files (blocks http/rtsp/… SSRF),
			// optionally decode with the server-configured hardware accelerator.
			hardened.push("-protocol_whitelist", "file,crypto");
			hardened.push(...hwArgs);
		}

		hardened.push(arg);
		if (optionArity(arg) === 1) {
			const value = args[index + 1];
			if (value === undefined) continue;
			// A plugin must not claim more threads than the machine-wide ffmpeg budget: analyses run concurrently
			// against the heavy-subprocess budget, so an unbounded `-threads` oversubscribes every core several
			// times over. Values at or under the budget (and `0`, ffmpeg's auto choice) pass through unchanged.
			hardened.push(arg.split(":")[0] === "-threads" ? clampThreadsValue(value, threadBudget) : value);
			index += 1;
		}
	}

	const allowedRoots = managedRoots();
	for (const output of parsed.outputs) {
		const outputPath = resolve(output);
		if (!allowedRoots.some((root) => isSubpath(outputPath, root))) {
			throw refusal("runAnalyse output must stay inside server-managed temporary directories");
		}
	}

	return hardened;
}
