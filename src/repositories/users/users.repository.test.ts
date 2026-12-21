import { expect, test } from "bun:test";

import { checkPropertyAsync, custom } from "../../../tests/helpers/property.helper";
import { insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { usersRepository } from "./users.repository";

const db = useTestDatabase();

const STORED_EMAIL = "ada.lovelace@example.test";

test("finds a user by any casing or surrounding space of the stored e-mail", async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Ada", email: STORED_EMAIL, emailVerified: true });

	await checkPropertyAsync(
		custom((random) => {
			const variant = STORED_EMAIL.split("")
				.map((character) => (random() < 0.5 ? character.toUpperCase() : character))
				.join("");

			return random() < 0.3 ? ` ${variant} ` : variant;
		}),
		async (variant) => {
			expect((await usersRepository.findByEmail(variant))?.id).toBe("user-1");
		},
		{ runs: 100, seed: 0x454d4149 },
	);
});
