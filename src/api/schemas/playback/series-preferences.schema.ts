import { SmartPlayResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

/** Smart play keeps its SDK shape and makes the title's specials count required. */
export const SmartPlayWithSpecialsResponseSchema = t.Object({
	...SmartPlayResponseSchema.properties,
	specialsCount: t.Integer(),
});
