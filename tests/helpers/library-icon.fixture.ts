/** A 1x1 PNG file, the bytes a browser uploads for a library icon. */
export const PNG_ICON = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
	"base64",
);

/** A plain SVG document with no active content. */
export const SAFE_SVG_ICON = Buffer.from(
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>',
	"utf8",
);

/** An SVG that runs script when it is opened directly. */
export const SCRIPT_SVG_ICON = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");
