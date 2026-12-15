// A second TypeBox copy (the SDK's, symlinked into this repo) throws its own
// error classes: same shape and constructor names, different class identity,
// so `instanceof` against the server's copy is false. One factory stamps the
// constructor name each foreign class carries.
function foreignTransformError(name: string, message: string, fields: Record<string, unknown>): Error {
	const cls = class ForeignTransformError extends Error {
		constructor(errorMessage: string, errorFields: Record<string, unknown>) {
			super(errorMessage);
			this.name = "ForeignTransformError";
			Object.assign(this, errorFields);
		}
	};
	Object.defineProperty(cls, "name", { value: name });

	return new cls(message, fields);
}

export const VALUE_ERROR = { type: 27, schema: { type: "integer", minimum: 1 }, path: "", value: 0, message: "Expected integer >= 1" };

export function foreignDecodeCheckError(): Error {
	return foreignTransformError("TransformDecodeCheckError", "Unable to decode value as it does not match the expected schema", {
		schema: { type: "integer", minimum: 1 },
		value: 0,
		error: VALUE_ERROR,
	});
}

export function foreignEncodeCheckError(): Error {
	return foreignTransformError("TransformEncodeCheckError", "The encoded value does not match the expected schema", {
		schema: { type: "integer", minimum: 1 },
		value: 0,
		error: VALUE_ERROR,
	});
}

export function foreignDecodeWrapper(inner: Error): Error {
	return foreignTransformError("TransformDecodeError", "Unable to decode value as it does not match the expected schema", {
		schema: { type: "integer", minimum: 1 },
		path: "/page",
		value: "0",
		error: inner,
	});
}
