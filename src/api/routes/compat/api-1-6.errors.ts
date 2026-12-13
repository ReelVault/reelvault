/** A route read `parts.body`/`parts.bodyText` from parts built without the caller's bytes: load them and build the parts again. */
export class OuterBodyRequiredError extends Error {
	override name = "OuterBodyRequiredError";
}
