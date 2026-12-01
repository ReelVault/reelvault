import { beforeEach, describe, expect, test } from "bun:test";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { ScanFindingsRepository } from "@/repositories/scan-findings.repository";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";

useTestDatabase();

beforeEach(async () => {
	await databaseFactory
		.getClient()
		.insert(schema.libraries)
		.values([
			{ id: "lib-1", name: "Library One", type: "movies" },
			{ id: "lib-2", name: "Library Two", type: "movies" },
		]);
});

function createRepository(): ScanFindingsRepository {
	return new ScanFindingsRepository(databaseFactory);
}

describe("scanFindingsRepository", () => {
	test("upsert inserts a finding and updates it on conflict without duplicating rows", async () => {
		const repository = createRepository();
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "recognition_failed" });
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "no_metadata_match" });

		expect(await repository.list("lib-1")).toEqual([{ filePath: "/media/a.mkv", fileName: "a.mkv", reason: "no_metadata_match" }]);
	});

	test("list returns only the given library ordered by path", async () => {
		const repository = createRepository();
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/c.mkv", fileName: "c.mkv", reason: "type_mismatch" });
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "type_mismatch" });
		await repository.upsert({ libraryId: "lib-2", filePath: "/media2/b.mkv", fileName: "b.mkv", reason: "type_mismatch" });

		expect(await repository.list("lib-1")).toEqual([
			{ filePath: "/media/a.mkv", fileName: "a.mkv", reason: "type_mismatch" },
			{ filePath: "/media/c.mkv", fileName: "c.mkv", reason: "type_mismatch" },
		]);
		expect(await repository.list("lib-2")).toHaveLength(1);
	});

	test("remove deletes only the finding for the given path", async () => {
		const repository = createRepository();
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "type_mismatch" });
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/b.mkv", fileName: "b.mkv", reason: "type_mismatch" });

		await repository.remove("lib-1", "/media/a.mkv");

		expect(await repository.list("lib-1")).toEqual([{ filePath: "/media/b.mkv", fileName: "b.mkv", reason: "type_mismatch" }]);
	});

	test("removeMany deletes the listed paths in one library and keeps the same paths in another", async () => {
		const repository = createRepository();
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "type_mismatch" });
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/b.mkv", fileName: "b.mkv", reason: "type_mismatch" });
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/c.mkv", fileName: "c.mkv", reason: "type_mismatch" });
		await repository.upsert({ libraryId: "lib-2", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "type_mismatch" });

		await repository.removeMany("lib-1", ["/media/a.mkv", "/media/b.mkv"]);

		expect(await repository.list("lib-1")).toEqual([{ filePath: "/media/c.mkv", fileName: "c.mkv", reason: "type_mismatch" }]);
		expect(await repository.list("lib-2")).toEqual([{ filePath: "/media/a.mkv", fileName: "a.mkv", reason: "type_mismatch" }]);
	});

	test("pruneStale bulk-deletes stale findings inside scanned roots only", async () => {
		const repository = createRepository();
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "type_mismatch" });
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/b.mkv", fileName: "b.mkv", reason: "type_mismatch" });
		await repository.upsert({ libraryId: "lib-1", filePath: "/other/c.mkv", fileName: "c.mkv", reason: "type_mismatch" });

		await repository.pruneStale("lib-1", ["/media/a.mkv"], ["/media"]);

		expect(await repository.list("lib-1")).toEqual([
			{ filePath: "/media/a.mkv", fileName: "a.mkv", reason: "type_mismatch" },
			{ filePath: "/other/c.mkv", fileName: "c.mkv", reason: "type_mismatch" },
		]);
	});

	test("a rescan keeps a finding ignored, and restoring it returns it to the active count", async () => {
		const repository = createRepository();
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "type_mismatch" });
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/b.mkv", fileName: "b.mkv", reason: "type_mismatch" });
		expect(await repository.setIgnored("lib-1", "scan", ["/media/a.mkv"], true)).toEqual(["/media/a.mkv"]);
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "no_metadata_match" });

		expect(await repository.countActiveScanFindings("lib-1")).toBe(1);

		await repository.setIgnored("lib-1", "scan", ["/media/a.mkv"], false);
		expect(await repository.countActiveScanFindings("lib-1")).toBe(2);
	});

	test("setIgnored and findByPath report a missing finding", async () => {
		const repository = createRepository();

		expect(await repository.setIgnored("lib-1", "scan", ["/media/missing.mkv"], true)).toEqual([]);
		expect(await repository.findByPath("lib-1", "/media/missing.mkv")).toBeNull();

		await repository.upsert({ libraryId: "lib-1", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "probe_failed" });
		expect(await repository.findByPath("lib-1", "/media/a.mkv")).toEqual({
			filePath: "/media/a.mkv",
			fileName: "a.mkv",
			reason: "probe_failed",
		});
	});

	test("pruneStale also drops an ignored finding whose file is gone", async () => {
		const repository = createRepository();
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "type_mismatch" });
		await repository.setIgnored("lib-1", "scan", ["/media/a.mkv"], true);

		await repository.pruneStale("lib-1", [], ["/media"]);

		expect(await repository.list("lib-1")).toEqual([]);
	});
});

describe("scanFindingsRepository audit and decode findings", () => {
	const decodeFinding = (libraryId: string, filePath: string, detail: string) => ({
		libraryId,
		filePath,
		fileName: filePath.slice(filePath.lastIndexOf("/") + 1),
		reason: "decode_errors" as const,
		mediaFileId: null,
		detail,
	});

	test("a later run updates the finding and keeps an administrator's ignore", async () => {
		const repository = createRepository();
		await repository.upsertDerived("decode", [decodeFinding("lib-1", "/media/a.mkv", '"first"')]);
		await repository.setIgnored("lib-1", "decode", ["/media/a.mkv"], true);

		await repository.upsertDerived("decode", [decodeFinding("lib-1", "/media/a.mkv", '"second"')]);

		const page = await repository.findCurationPage({ source: "decode", status: "ignored", page: 1, limit: 10 });
		expect(page.data.map((row) => ({ filePath: row.filePath, detail: row.detail, status: row.status }))).toEqual([
			{ filePath: "/media/a.mkv", detail: '"second"', status: "ignored" },
		]);
	});

	test("ingesting a file drops its scan finding and keeps its decode finding", async () => {
		const repository = createRepository();
		await repository.upsert({ libraryId: "lib-1", filePath: "/media/a.mkv", fileName: "a.mkv", reason: "probe_failed" });
		await repository.upsertDerived("decode", [decodeFinding("lib-1", "/media/a.mkv", '"broken"')]);

		await repository.remove("lib-1", "/media/a.mkv");

		const page = await repository.findCurationPage({ page: 1, limit: 10 });
		expect(page.data.map((row) => `${row.source}:${row.filePath}`)).toEqual(["decode:/media/a.mkv"]);
	});

	test("removeUnseen drops only the run's libraries' findings written before the run started", async () => {
		const repository = createRepository();
		await repository.upsertDerived("decode", [
			decodeFinding("lib-1", "/media/a.mkv", '"old"'),
			decodeFinding("lib-2", "/media2/b.mkv", '"old"'),
		]);

		await repository.removeUnseen("decode", new Date(Date.now() - 60_000), ["lib-1"]);
		expect((await repository.findCurationPage({ page: 1, limit: 10 })).total).toBe(2);

		await repository.removeUnseen("decode", new Date(Date.now() + 60_000), ["lib-1"]);
		const page = await repository.findCurationPage({ page: 1, limit: 10 });
		expect(page.data.map((row) => row.filePath)).toEqual(["/media2/b.mkv"]);
	});
});
