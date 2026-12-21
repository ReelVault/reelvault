import { describe, expect, test } from "bun:test";

import { explainQueryPlan } from "../../../tests/helpers/query-plan.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { dueDeliveriesExistsQuery, dueDeliveriesQuery, pendingGroupDeliveriesQuery } from "./notification-deliveries.repository";

const db = useTestDatabase();
const NOW = new Date(2026, 0, 1, 12, 0, 0);

describe("notification delivery page plans", () => {
	/**
	 * Pins the ordered scan under `listDue`. Mutation: dropping `id` from
	 * `notification_deliveries_status_next_idx` makes the last ORDER BY term sort
	 * in a temp B-tree, so the plan gains USE TEMP B-TREE and this test fails.
	 */
	test("lists due deliveries in index order without a temp B-tree", () => {
		const query = dueDeliveriesQuery(db.client(), NOW, ["push", "webhook", "digest", "queue"], 50).toSQL();
		const plan = explainQueryPlan(db.sqlite(), query.sql, query.params);

		expect(plan).toContain("USING INDEX notification_deliveries_status_next_idx");
		expect(plan).not.toContain("USE TEMP B-TREE");
	});

	/**
	 * Pins the idle-tick probe under `hasDue`. Mutation: dropping the status term
	 * makes SQLite scan the table instead of seeking the index, so this fails.
	 */
	test("probes due deliveries with a seek on the status/next-attempt index", () => {
		const query = dueDeliveriesExistsQuery(db.client(), NOW).toSQL();
		const plan = explainQueryPlan(db.sqlite(), query.sql, query.params);

		expect(plan).toContain("SEARCH notification_deliveries USING");
		expect(plan).toContain("notification_deliveries_status_next_idx");
	});

	/**
	 * Pins the ordered scan under `listPendingForGroup`. Mutation: dropping
	 * `created_at`/`id` from `notification_deliveries_channel_target_idx` makes the
	 * ORDER BY sort in a temp B-tree, so the plan gains USE TEMP B-TREE and this
	 * test fails.
	 */
	test("lists one delayed group in index order without a temp B-tree", () => {
		const query = pendingGroupDeliveriesQuery(db.client(), "digest", "group-1", 1_000).toSQL();
		const plan = explainQueryPlan(db.sqlite(), query.sql, query.params);

		expect(plan).toContain("USING INDEX notification_deliveries_channel_target_idx");
		expect(plan).not.toContain("USE TEMP B-TREE");
	});
});
