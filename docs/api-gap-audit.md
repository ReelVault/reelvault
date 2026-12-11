# API gap audit (1.7.0, baseline)

Measured 2026-12-11 on `main` at `93a6b052` (SDK 1.6.1). Static counts; run again after each step of the 1.7.0 plan. The audit precedes the core freeze in [`api-design.md`](./api-design.md): a core can only be narrowed later, so it is fixed after these gaps are closed.

| Measure                                                            | Count                                   | Target                               |
| ------------------------------------------------------------------ | --------------------------------------- | ------------------------------------ |
| Schema constants in `sdk/common`                                   | 638                                     | all exported (K2)                    |
| `t.Object(` in `sdk/common`                                        | 617                                     | every named object has `$id`         |
| Schemas with a `$id` in `sdk/common`                               | **0**                                   | all named schemas (K1)               |
| Nested inline `t.Object(` (indented) in `sdk/common`               | 42                                      | 0, each gets a name and a type (K1)  |
| Schema constants that are not exported                             | 12                                      | 0 (K2)                               |
| Anonymous `Promise<{ ... }>` returns in `sdk/client`               | 79 (one is internal transport)          | 0, generated from `operationId` (K3) |
| Inline `t.Object(` in server `*.routes.ts`                         | 137                                     | 0, shared named schemas (K1)         |
| Indexed-access picks (`X["field"][number]`) in website and app     | 54                                      | 0, exported element types (K5)       |
| `ReturnType`/`Awaited`/`Parameters` of SDK or hooks in the website | to separate from timer and library uses | 0 on SDK types (K5)                  |

Notes:

- The earlier figure of 147 type workarounds mixed in `ReturnType<typeof setTimeout>` and library types. Only picks that rebuild a missing SDK type count; the lint rule of step 7 will enforce that.
- No schema has a `$id`, so OpenAPI cannot emit `$ref` components and every generated type would be anonymous. Naming comes first; the generator choice depends on it.
- The 79 anonymous returns concentrated in `sdk/client/resources/admin.ts` (worker, job and operation actions returning `{ success }`). All are named now and a test keeps it so (`sdk/client/named-returns.test.ts`); K4 (return the changed resource instead of `{ success }`) is still open per route.
