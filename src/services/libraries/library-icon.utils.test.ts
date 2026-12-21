import { describe, expect, test } from "bun:test";

import { PNG_ICON, SAFE_SVG_ICON, SCRIPT_SVG_ICON } from "../../../tests/helpers/library-icon.fixture";
import { describeLibraryIcon, LIBRARY_ICON_MAX_BYTES } from "./library-icon.utils";

describe("describeLibraryIcon", () => {
	test("identifies a PNG by its signature and stores it as image/png", async () => {
		expect(await describeLibraryIcon(PNG_ICON)).toEqual({ extension: "png", contentType: "image/png" });
	});

	test("accepts a file of exactly 256 KB and refuses one byte more", async () => {
		const padded = (size: number) => Buffer.concat([PNG_ICON, Buffer.alloc(size - PNG_ICON.byteLength)]);

		expect((await describeLibraryIcon(padded(LIBRARY_ICON_MAX_BYTES))).extension).toBe("png");
		await expect(describeLibraryIcon(padded(LIBRARY_ICON_MAX_BYTES + 1))).rejects.toThrow(
			expect.objectContaining({ category: "validation", code: "library.icon_too_large" }),
		);
	});

	test("refuses a GIF, a raster format the icon allowlist does not name", async () => {
		const gif = Buffer.from("GIF89a\u0001\u0000\u0001\u0000", "latin1");

		await expect(describeLibraryIcon(gif)).rejects.toThrow(
			expect.objectContaining({ category: "validation", code: "library.icon_unsupported" }),
		);
	});

	test("accepts a plain SVG document and stores it as image/svg+xml", async () => {
		expect(await describeLibraryIcon(SAFE_SVG_ICON)).toEqual({ extension: "svg", contentType: "image/svg+xml" });
	});

	test("refuses an SVG that carries script or active content", async () => {
		const unsafe = [
			SCRIPT_SVG_ICON.toString("utf8"),
			'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
			'<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect/></a></svg>',
			'<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>',
		].map((markup) => Buffer.from(markup, "utf8"));

		for (const source of unsafe) {
			await expect(describeLibraryIcon(source)).rejects.toThrow(
				expect.objectContaining({ category: "validation", code: "library.icon_svg_unsafe" }),
			);
		}
	});

	test("refuses an SVG that declares a DOCTYPE, because entity expansion is not allowed", async () => {
		const source = Buffer.from('<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg"/>', "utf8");

		await expect(describeLibraryIcon(source)).rejects.toThrow(
			expect.objectContaining({ category: "validation", code: "library.icon_svg_unsafe" }),
		);
	});

	test("refuses an SVG nested deeply enough for the XML parser to reject it", async () => {
		const nested = `<svg xmlns="http://www.w3.org/2000/svg">${"<g>".repeat(1000)}${"</g>".repeat(1000)}</svg>`;
		const source = Buffer.from(nested, "utf8");

		await expect(describeLibraryIcon(source)).rejects.toMatchObject({
			category: "validation",
			code: "library.icon_unsupported",
		});
	});

	test("refuses text whose root is not an svg element", async () => {
		const source = Buffer.from("<html><body>not an icon</body></html>", "utf8");

		await expect(describeLibraryIcon(source)).rejects.toThrow(
			expect.objectContaining({ category: "validation", code: "library.icon_unsupported" }),
		);
	});
});
