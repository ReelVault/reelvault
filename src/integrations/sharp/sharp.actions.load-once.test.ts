import { describe, expect, it, mock } from "bun:test";

import { getImageMetadata, optimizeImage } from "@/integrations/sharp/sharp.actions";
import type { SharpImageOptions } from "@/integrations/sharp/sharp.types";

// `loadSharp` destructures `{ default: sharp }` from every `await import("sharp")`,
// so one namespace read of `default` is one dynamic import. The module itself is
// faked: this file pins the import count, not sharp's encoding (sharp.actions.test.ts
// covers that with the real library).
let imports = 0;
function fakeSharp() {
	const chain = {
		rotate: () => chain,
		resize: () => chain,
		webp: () => chain,
		metadata: async () => ({ autoOrient: { width: 2, height: 1 }, format: "png", width: 2, height: 1 }),
		toBuffer: async () => ({ data: Buffer.from("encoded"), info: { format: "webp", width: 1, height: 1, size: 7 } }),
	};

	return chain;
}
// The one-time init runs against this fake too; it only configures libvips.
Object.assign(fakeSharp, { cache: () => undefined, concurrency: () => undefined, simd: () => undefined });
await mock.module("sharp", () => ({
	get default() {
		imports++;
		// The first attempt fails so the retry is observable; later ones load.
		if (imports === 1) throw new Error("sharp unavailable");

		return fakeSharp;
	},
}));

const options: SharpImageOptions = { width: 64, height: null, quality: 60 };

describe("Sharp module loading", () => {
	it("retries a failed sharp load, then imports once across repeated metadata and encode operations", async () => {
		await expect(optimizeImage(Buffer.from("source"), options)).rejects.toThrow("sharp unavailable");

		await optimizeImage(Buffer.from("source"), options);
		await optimizeImage(Buffer.from("source"), options);
		await getImageMetadata("/images/source.png");

		// One failed attempt + one successful load; the operations after it import nothing.
		expect(imports).toBe(2);
	});
});
