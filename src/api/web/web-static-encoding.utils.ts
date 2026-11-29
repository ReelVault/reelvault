/** Encodings Vite's compression plugin writes as sidecars, in preference order. */
export const STATIC_ENCODING_PREFERENCE = ["br", "gzip"] as const;

export type StaticEncoding = (typeof STATIC_ENCODING_PREFERENCE)[number];

/**
 * Whether an `Accept-Encoding` header allows `encoding`. Tokens with `q=0` are
 * refused; `*` allows anything. The common single-token header takes a fast
 * path without splitting.
 */
export function acceptsStaticEncoding(acceptEncoding: string | null | undefined, encoding: StaticEncoding): boolean {
	if (!acceptEncoding) return false;

	const header = acceptEncoding.trim();
	if (!(header.includes(",") || header.includes(";"))) {
		const token = header.toLowerCase();

		return token === encoding || token === "*";
	}

	for (const part of header.split(",")) {
		const [rawToken, ...params] = part.trim().toLowerCase().split(";");
		const token = rawToken?.trim() ?? "";
		if (token !== encoding && token !== "*") continue;

		const qParam = params.find((param) => param.trim().startsWith("q="));
		const quality = qParam ? Number.parseFloat(qParam.slice(qParam.indexOf("=") + 1)) : 1;
		if (Number.isFinite(quality) && quality > 0) return true;
	}

	return false;
}
