import { SmartPlayResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

/** Smart play keeps its SDK shape and adds the title's specials count. */
export const SmartPlayWithSpecialsResponseSchema = t.Composite([SmartPlayResponseSchema, t.Object({ specialsCount: t.Integer() })]);
