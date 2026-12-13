import type { Logger } from "@reelvault/sdk/common";

/** A logger that discards every record, for exercising worker handlers directly. */
export function noopLogger(): Logger {
	const noop = () => undefined;

	return {
		trace: noop,
		debug: noop,
		info: noop,
		warn: noop,
		error: noop,
		fatal: noop,
		child: () => noopLogger(),
		time: () => () => undefined,
	};
}
