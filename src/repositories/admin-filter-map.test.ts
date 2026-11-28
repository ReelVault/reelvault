import { expect, test } from "bun:test";
import {
	AdminAuditQuerySchema,
	AdminDownloadJobsQuerySchema,
	AdminUsersQuerySchema,
	AdminWorkerJobsQuerySchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { checkQueryMapCompleteness } from "../../tests/helpers/filter-map.helper";
import { adminAuditQueryMap } from "./admin-audit.repository";
import { downloadJobQueryMap } from "./downloads.repository";
import { adminUsersQueryMap } from "./users.repository";
import { workerJobQueryMap } from "./worker-jobs/intake.repository";

const CONTROLS = ["page", "limit", "fields", "sortBy", "sortOrder"] as const;
const AUDIT_CONTROLS = ["fields", "sortBy", "sortOrder"] as const;

test("the user query map covers every filter and sort the SDK contract declares", () => {
	const gaps = checkQueryMapCompleteness({
		filters: t.Omit(AdminUsersQuerySchema, [...CONTROLS]),
		sorting: t.Pick(AdminUsersQuerySchema, ["sortBy", "sortOrder"]),
		queryMap: adminUsersQueryMap,
	});

	expect(gaps).toEqual({ missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] });
});

test("the worker job query map covers every filter and sort the SDK contract declares", () => {
	const gaps = checkQueryMapCompleteness({
		filters: t.Omit(AdminWorkerJobsQuerySchema, [...CONTROLS]),
		sorting: t.Pick(AdminWorkerJobsQuerySchema, ["sortBy", "sortOrder"]),
		queryMap: workerJobQueryMap,
	});

	expect(gaps).toEqual({ missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] });
});

test("the audit query map covers the SDK filters and this route's two legacy filters", () => {
	const gaps = checkQueryMapCompleteness({
		filters: t.Object({
			...t.Omit(AdminAuditQuerySchema, [...AUDIT_CONTROLS]).properties,
			ipAddress: t.Optional(t.String()),
			requestId: t.Optional(t.String()),
		}),
		sorting: t.Pick(AdminAuditQuerySchema, ["sortBy", "sortOrder"]),
		queryMap: adminAuditQueryMap,
	});

	expect(gaps).toEqual({ missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] });
});

test("the download query map covers every filter and sort the SDK contract declares", () => {
	const gaps = checkQueryMapCompleteness({
		filters: t.Omit(AdminDownloadJobsQuerySchema, [...CONTROLS]),
		sorting: t.Pick(AdminDownloadJobsQuerySchema, ["sortBy", "sortOrder"]),
		queryMap: downloadJobQueryMap,
	});

	expect(gaps).toEqual({ missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] });
});
