/** Encodings Vite's compression plugin writes as sidecars, in preference order. */
export const STATIC_ENCODING_PREFERENCE = ["br", "gzip"] as const;

export type StaticEncoding = (typeof STATIC_ENCODING_PREFERENCE)[number];

/**
 * Whether an `Accept-Encoding` header allows `encoding`. Tokens with `q=0` are
 * refused; `*` allows anything that is not explicitly refused. RFC 9110 says a
 * specific refusal wins over the wildcard, so `gzip;q=0, *` does not allow gzip.
 */
export function acceptsStaticEncoding(acceptEncoding: string | null | undefined, encoding: StaticEncoding): boolean {
	if (!acceptEncoding) return false;

	const header = acceptEncoding.trim();
	if (!(header.includes(",") || header.includes(";"))) {
		const token = header.toLowerCase();

		return token === encoding || token === "*";
	}

	let explicitlyAccepted: boolean | undefined;
	let wildcardAccepted = false;
	for (const part of header.split(",")) {
		const [rawToken, ...params] = part.trim().toLowerCase().split(";");
		const token = rawToken?.trim() ?? "";
		if (token !== encoding && token !== "*") continue;

		const qParam = params.find((param) => param.trim().startsWith("q="));
		const quality = qParam ? Number.parseFloat(qParam.slice(qParam.indexOf("=") + 1)) : 1;
		const accepted = Number.isFinite(quality) && quality > 0;

		if (token === encoding) explicitlyAccepted = accepted;
		else wildcardAccepted = accepted;
	}

	// An explicit token always wins over the wildcard, whether it accepts or refuses.
	if (explicitlyAccepted !== undefined) return explicitlyAccepted;

	return wildcardAccepted;
}
