import { fmtMs, metric, printTable, summarizeLatencies, task } from "benchkit";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { notificationDeliveriesRepository } from "@/repositories/notifications/notification-deliveries.repository";

/**
 * Terminal completes at the end of one outbox drain batch: the old per-row
 * `complete([id], now, code)` calls (one autocommit UPDATE per row) against
 * `completeGrouped`, which issues one UPDATE per `lastErrorCode` group with the
 * same rows, SET values and `now`. Both arms run against the same seeded rows
 * (reset to pending between rounds, untimed) with interleaved order, and the
 * final table snapshot must stay identical between arms.
 */
export const meta = {
	description: "Notification outbox terminal completes: per-row complete() vs grouped completeGrouped() (500-row drain)",
};

/** One drain pass of the delivery worker (`DRAIN_BATCH_SIZE`). */
const ROWS = 500;
const ROUNDS = 15;
const SEED_MS = 1_735_000_000_000;
const NOW = new Date(SEED_MS + 600_000);
const CODES: Array<string | null> = [null, null, null, "DeviceNotRegistered", "InvalidCredentials"];

const entries = Array.from({ length: ROWS }, (_, index) => ({
	id: `bench-delivery-${String(index).padStart(4, "0")}`,
	lastErrorCode: CODES[index % CODES.length] ?? null,
}));

console.log("[notification-deliveries] migrating isolated benchmark database...");
databaseFactory.migrate();
const db = databaseFactory.sqlite;

const insertNotification = db.prepare(
	"INSERT INTO notifications (id, userId, type, title, data, created_at, updated_at) VALUES (?, 'user-bench', 'new_episode', 'Episode', '{}', ?, ?)",
);
const insertDelivery = db.prepare(
	"INSERT INTO notification_deliveries (id, notification_id, channel, target, payload, attempt, next_attempt_at, status, last_error_code, created_at, updated_at) VALUES (?, ?, 'push', ?, NULL, ?, ?, 'pending', 'prior-code', ?, ?)",
);
db.run("PRAGMA foreign_keys = OFF");
db.run("BEGIN");
for (let index = 0; index < ROWS; index++) {
	const entry = entries[index];
	if (!entry) continue;
	insertNotification.run(`bench-notification-${index}`, SEED_MS + index, SEED_MS + index);
	insertDelivery.run(
		entry.id,
		`bench-notification-${index}`,
		`bench-device-${index}`,
		index % 3,
		SEED_MS - 60_000,
		SEED_MS + index,
		SEED_MS + index,
	);
}
db.run("COMMIT");
db.run("PRAGMA foreign_keys = ON");

const resetDelivery = db.prepare(
	"UPDATE notification_deliveries SET status = 'pending', attempt = ?, next_attempt_at = ?, last_error_code = 'prior-code', updated_at = ? WHERE id = ?",
);

/** Restores every seeded row to its pending starting state (untimed, outside both arms). */
function resetRows(): void {
	db.run("BEGIN");
	for (let index = 0; index < ROWS; index++) {
		const entry = entries[index];
		if (!entry) continue;
		resetDelivery.run(index % 3, SEED_MS - 60_000, SEED_MS + index, entry.id);
	}
	db.run("COMMIT");
}

function snapshot(): string {
	return JSON.stringify(
		db
			.prepare(
				"SELECT id, notification_id, channel, target, attempt, next_attempt_at, status, last_error_code, created_at, updated_at FROM notification_deliveries ORDER BY id",
			)
			.all(),
	);
}

async function runPerRow(): Promise<void> {
	for (const entry of entries) {
		await notificationDeliveriesRepository.complete([entry.id], NOW, entry.lastErrorCode);
	}
}

async function runGrouped(): Promise<void> {
	const failures = await notificationDeliveriesRepository.completeGrouped(entries, NOW);
	if (failures.length > 0) throw new Error(`completeGrouped left ${failures.length} row(s) incomplete`);
}

task("notification-deliveries: terminal completes per-row vs grouped", async () => {
	// Untimed warm-up rounds: hot statement cache and JIT before the timed rounds.
	let parity = true;
	for (let round = 0; round < 2; round++) {
		resetRows();
		await runPerRow();
		const perRowSnapshot = snapshot();
		resetRows();
		await runGrouped();
		if (snapshot() !== perRowSnapshot) parity = false;
	}

	const perRowTimes: number[] = [];
	const groupedTimes: number[] = [];
	for (let round = 0; round < ROUNDS; round++) {
		const arms = round % 2 === 0 ? ["per-row", "grouped"] : ["grouped", "per-row"];
		const snapshots: string[] = [];
		for (const arm of arms) {
			resetRows();
			const startedAt = performance.now();
			if (arm === "per-row") await runPerRow();
			else await runGrouped();
			const elapsedMs = performance.now() - startedAt;
			if (arm === "per-row") perRowTimes.push(elapsedMs);
			else groupedTimes.push(elapsedMs);
			snapshots.push(snapshot());
		}
		if (snapshots[0] !== snapshots[1]) parity = false;
	}

	const perRow = summarizeLatencies(perRowTimes);
	const grouped = summarizeLatencies(groupedTimes);
	const groups = new Set(entries.map((entry) => entry.lastErrorCode)).size;
	printTable(
		`Terminal completes (${ROWS} rows, median of ${ROUNDS} interleaved rounds)`,
		["arm", "statements", "median", "range"],
		[
			[
				"per-row complete([id])",
				String(ROWS),
				fmtMs(perRow.p50Ms),
				`${fmtMs(Math.min(...perRowTimes))} - ${fmtMs(Math.max(...perRowTimes))}`,
			],
			[
				"grouped completeGrouped()",
				String(groups),
				fmtMs(grouped.p50Ms),
				`${fmtMs(Math.min(...groupedTimes))} - ${fmtMs(Math.max(...groupedTimes))}`,
			],
		],
	);
	console.log(`  final rows identical between arms: ${parity ? "yes" : "NO"}`);

	return {
		ok: parity,
		data: {
			metrics: {
				"per-row complete total ms": metric(perRow.p50Ms, false),
				"grouped completeGrouped total ms": metric(grouped.p50Ms, false),
			},
		},
	};
});

/**
 * The idle poll the worker runs between drains: `hasDue` must be cheap on an
 * empty outbox and still true exactly when a delivery is due. Measured last,
 * because it rewrites the seeded rows' status.
 */
task("notification-deliveries: idle outbox poll", async () => {
	db.run("UPDATE notification_deliveries SET status = 'completed'");
	const idleTimes: number[] = [];
	for (let index = 0; index < 200; index++) {
		const startedAt = performance.now();
		const due = await notificationDeliveriesRepository.hasDue(NOW);
		idleTimes.push(performance.now() - startedAt);
		if (due) throw new Error("empty outbox reported a due delivery");
	}

	const first = entries[0];
	if (!first) throw new Error("no seeded delivery to make due");
	// `next_attempt_at` is a Drizzle `timestamp` (seconds), so make the row due in that unit.
	db.prepare("UPDATE notification_deliveries SET status = 'pending', next_attempt_at = ? WHERE id = ?").run(
		Math.floor(SEED_MS / 1000),
		first.id,
	);
	const dueTimes: number[] = [];
	for (let index = 0; index < 200; index++) {
		const startedAt = performance.now();
		const due = await notificationDeliveriesRepository.hasDue(NOW);
		dueTimes.push(performance.now() - startedAt);
		if (!due) throw new Error("due delivery not reported");
	}

	const idle = summarizeLatencies(idleTimes);
	const due = summarizeLatencies(dueTimes);
	printTable(
		"Outbox poll (hasDue, 200 probes each)",
		["state", "p50", "p95", "max"],
		[
			["empty", fmtMs(idle.p50Ms), fmtMs(idle.p95Ms), fmtMs(idle.maxMs)],
			["one due row", fmtMs(due.p50Ms), fmtMs(due.p95Ms), fmtMs(due.maxMs)],
		],
	);

	return {
		ok: true,
		data: {
			metrics: {
				"hasDue empty p50 ms": metric(idle.p50Ms, false),
				"hasDue empty p95 ms": metric(idle.p95Ms, false),
				"hasDue due p50 ms": metric(due.p50Ms, false),
				"hasDue due p95 ms": metric(due.p95Ms, false),
			},
		},
	};
});
