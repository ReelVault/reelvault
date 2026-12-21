import { describe, expect, spyOn, test } from "bun:test";

import { serializeFullRowDates, serializeRowDates, toIsoTimestamp, toWireImage } from "./wire-serialization.utils";

describe("toIsoTimestamp", () => {
	test("serializes a stored Date as its ISO string", () => {
		expect(toIsoTimestamp(new Date("2026-01-02T03:04:05.006Z"))).toBe("2026-01-02T03:04:05.006Z");
	});

	test("keeps an already serialized timestamp unchanged", () => {
		expect(toIsoTimestamp("2026-01-02T03:04:05.006Z")).toBe("2026-01-02T03:04:05.006Z");
	});

	test("fills a projected-away timestamp with the epoch placeholder", () => {
		expect(toIsoTimestamp(undefined)).toBe("1970-01-01T00:00:00.000Z");
	});

	test("returns the epoch placeholder without rebuilding a Date per call", () => {
		const isoSpy = spyOn(Date.prototype, "toISOString");
		try {
			expect(toIsoTimestamp(undefined)).toBe("1970-01-01T00:00:00.000Z");
			expect(toIsoTimestamp(null)).toBe("1970-01-01T00:00:00.000Z");
			expect(isoSpy).not.toHaveBeenCalled();

			// The spy is live: a real Date still serializes through toISOString.
			expect(toIsoTimestamp(new Date("2026-01-02T03:04:05.006Z"))).toBe("2026-01-02T03:04:05.006Z");
			expect(isoSpy).toHaveBeenCalledTimes(1);
		} finally {
			isoSpy.mockRestore();
		}
	});
});

describe("serializeFullRowDates", () => {
	test("serializes both timestamps and keeps every other field", () => {
		const row = {
			id: "person-1",
			name: "Ada",
			createdAt: new Date("2026-01-02T03:04:05.006Z"),
			updatedAt: new Date("2026-02-03T04:05:06.007Z"),
		};

		expect(serializeFullRowDates(row)).toEqual({
			id: "person-1",
			name: "Ada",
			createdAt: "2026-01-02T03:04:05.006Z",
			updatedAt: "2026-02-03T04:05:06.007Z",
		});
	});
});

describe("serializeRowDates", () => {
	test("serializes the timestamps a projection kept and leaves dropped ones absent", () => {
		const row = { id: "movie-1", createdAt: new Date("2026-01-02T03:04:05.006Z") };

		expect(serializeRowDates(row)).toEqual({ id: "movie-1", createdAt: "2026-01-02T03:04:05.006Z" });
	});

	test("serializes a kept timestamp that is already a string", () => {
		const row = { id: "movie-1", updatedAt: "2026-02-03T04:05:06.007Z" };

		expect(serializeRowDates(row)).toEqual({ id: "movie-1", updatedAt: "2026-02-03T04:05:06.007Z" });
	});
});

describe("toWireImage", () => {
	test("serializes the image timestamps and keeps every other field", () => {
		const image = {
			id: "image-1",
			localPath: "/images/poster.webp",
			createdAt: new Date("2026-01-02T03:04:05.006Z"),
			updatedAt: new Date("2026-02-03T04:05:06.007Z"),
		};

		expect(toWireImage(image)).toEqual({
			id: "image-1",
			localPath: "/images/poster.webp",
			createdAt: "2026-01-02T03:04:05.006Z",
			updatedAt: "2026-02-03T04:05:06.007Z",
		});
	});
});
