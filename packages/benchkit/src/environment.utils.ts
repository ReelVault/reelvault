import { readFileSync } from "node:fs";
import { arch, cpus, loadavg, platform, release, totalmem } from "node:os";

/**
 * What a measurement was taken on. Saved next to every baseline and result
 * artifact so a comparison can refuse a different host instead of silently
 * mixing numbers from two machines.
 */
export interface EnvironmentFingerprint {
	platform: string;
	arch: string;
	kernelRelease: string;
	cpuModel: string;
	cpuCount: number;
	totalMemoryBytes: number;
	bunVersion: string;
	/** Three load averages at collection time — context for the run, never a refusal reason. */
	loadAverage: [number, number, number];
	/** Linux cpufreq governor when readable; it changes the absolute numbers, not the A/B order. */
	cpuGovernor?: string;
}

const GOVERNOR_PATH = "/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor";

function readGovernor(): string | undefined {
	try {
		return readFileSync(GOVERNOR_PATH, "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Reads the host facts that make two benchmark runs comparable. */
export function collectEnvironment(): EnvironmentFingerprint {
	const [one, five, fifteen] = loadavg();
	const cpuList = cpus();
	const cpuGovernor = readGovernor();

	return {
		platform: platform(),
		arch: arch(),
		kernelRelease: release(),
		cpuModel: cpuList[0]?.model.trim() ?? "unknown",
		cpuCount: cpuList.length,
		totalMemoryBytes: totalmem(),
		bunVersion: globalThis.Bun.version,
		loadAverage: [one ?? 0, five ?? 0, fifteen ?? 0],
		...(cpuGovernor === undefined ? {} : { cpuGovernor }),
	};
}

/**
 * The fields a comparison must not cross: another CPU, a different core count,
 * another memory size, Bun version or OS family makes deltas meaningless.
 * Kernel release, load average and governor are reported but never refuse a run.
 */
export function environmentMismatches(current: EnvironmentFingerprint, saved: EnvironmentFingerprint): string[] {
	const mismatches: string[] = [];
	const compare = (field: string, currentValue: string | number, savedValue: string | number): void => {
		if (currentValue !== savedValue) mismatches.push(`${field}: saved ${String(savedValue)}, current ${String(currentValue)}`);
	};

	compare("platform", current.platform, saved.platform);
	compare("arch", current.arch, saved.arch);
	compare("cpuModel", current.cpuModel, saved.cpuModel);
	compare("cpuCount", current.cpuCount, saved.cpuCount);
	compare("totalMemoryBytes", current.totalMemoryBytes, saved.totalMemoryBytes);
	compare("bunVersion", current.bunVersion, saved.bunVersion);

	return mismatches;
}

/** One human-readable line for a log header. */
export function describeEnvironment(environment: EnvironmentFingerprint): string {
	const memoryGb = (environment.totalMemoryBytes / 1024 ** 3).toFixed(1);
	const governor = environment.cpuGovernor ? `, governor ${environment.cpuGovernor}` : "";
	const load = environment.loadAverage.map((value) => value.toFixed(2)).join("/");

	return `${environment.cpuModel} ×${environment.cpuCount}, ${memoryGb} GiB, ${environment.platform}/${environment.arch}, Bun ${environment.bunVersion}${governor}, load ${load}`;
}
