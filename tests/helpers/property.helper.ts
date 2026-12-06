/**
 * Deterministic property testing: a seeded generator, a runner that reports the
 * seed and the failing case, and a greedy shrinker so a counterexample comes
 * back small. No dependency; the generators are the few shapes the suite needs.
 */
import { seededRandom } from "./random.helper";

export interface Arbitrary<T> {
	generate(random: () => number): T;
	/** Smaller candidates tried, in order, after `value` fails the property. */
	shrink?: ((value: T) => T[]) | undefined;
}

function arbitrary<T>(generate: (random: () => number) => T, shrink?: (value: T) => T[]): Arbitrary<T> {
	return { generate, shrink };
}

export function custom<T>(generate: (random: () => number) => T, shrink?: (value: T) => T[]): Arbitrary<T> {
	return arbitrary(generate, shrink);
}

export function constant<T>(value: T): Arbitrary<T> {
	return arbitrary(() => value);
}

export function oneOf<T>(...choices: Array<Arbitrary<T>>): Arbitrary<T> {
	return arbitrary(
		(random) => {
			const choice = choices[Math.floor(random() * choices.length)];
			if (!choice) throw new Error("oneOf needs at least one choice");

			return choice.generate(random);
		},
		(value) => choices.flatMap((choice) => choice.shrink?.(value) ?? []),
	);
}

export interface CollectionOptions {
	minLength?: number;
	maxLength?: number;
}

export function arrayOf<T>(element: Arbitrary<T>, options: CollectionOptions = {}): Arbitrary<T[]> {
	const minLength = options.minLength ?? 0;
	const maxLength = options.maxLength ?? 8;

	return arbitrary(
		(random) => {
			const length = minLength + Math.floor(random() * (maxLength - minLength + 1));
			return Array.from({ length }, () => element.generate(random));
		},
		(value) => {
			const candidates: T[][] = [];
			if (value.length > minLength) {
				candidates.push(value.slice(0, -1));
				candidates.push(value.slice(1));
				for (let index = 0; index < value.length; index++) {
					candidates.push([...value.slice(0, index), ...value.slice(index + 1)]);
				}
			}
			for (const [index, item] of value.entries()) {
				for (const smaller of element.shrink?.(item) ?? []) {
					candidates.push([...value.slice(0, index), smaller, ...value.slice(index + 1)]);
				}
			}

			return candidates;
		},
	);
}

const PRINTABLE_ASCII = Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index)).join("");

export function stringOf(characters: string = PRINTABLE_ASCII, options: CollectionOptions = {}): Arbitrary<string> {
	const character = oneOf(...characters.split("").map((value) => constant(value)));
	const charactersArbitrary = arrayOf(character, options);

	return arbitrary((random) => charactersArbitrary.generate(random).join(""));
}

export interface PropertyOptions {
	/** Cases to generate. @default 100 */
	runs?: number;
	/** Fixed seed; a failure is reproduced by keeping it. @default 0x50524f50 */
	seed?: number;
}

function describeValue(value: unknown): string {
	try {
		const json = JSON.stringify(value);

		return json ?? String(value);
	} catch {
		return String(value);
	}
}

/**
 * Runs `predicate` over generated values. A thrown assertion is a failure; the
 * error carries the seed, the run index and the shrunk counterexample, so the
 * same case is replayed with `seed`.
 */
export function checkProperty<T>(generator: Arbitrary<T>, predicate: (value: T) => void, options: PropertyOptions = {}): void {
	const runs = options.runs ?? 100;
	const seed = options.seed ?? 0x50524f50;
	const random = seededRandom(seed);

	for (let run = 0; run < runs; run++) {
		const generated = generator.generate(random);
		let counterexample = generated;
		let failure: unknown;

		try {
			predicate(generated);
			continue;
		} catch (error) {
			failure = error;
		}

		let shrunk = true;
		while (shrunk && generator.shrink) {
			shrunk = false;
			for (const candidate of generator.shrink(counterexample)) {
				try {
					predicate(candidate);
				} catch (error) {
					counterexample = candidate;
					failure = error;
					shrunk = true;
					break;
				}
			}
		}

		const detail = failure instanceof Error ? failure.message : String(failure);
		throw new Error(
			`Property failed on run ${run} (seed 0x${seed.toString(16)}): ${detail}\nCounterexample: ${describeValue(counterexample)}`,
		);
	}
}

/** Async `checkProperty`, for properties that await the subject. */
export async function checkPropertyAsync<T>(
	generator: Arbitrary<T>,
	predicate: (value: T) => Promise<void>,
	options: PropertyOptions = {},
): Promise<void> {
	const runs = options.runs ?? 100;
	const seed = options.seed ?? 0x50524f50;
	const random = seededRandom(seed);

	for (let run = 0; run < runs; run++) {
		const generated = generator.generate(random);
		let counterexample = generated;
		let failure: unknown;

		try {
			await predicate(generated);
			continue;
		} catch (error) {
			failure = error;
		}

		let shrunk = true;
		while (shrunk && generator.shrink) {
			shrunk = false;
			for (const candidate of generator.shrink(counterexample)) {
				try {
					await predicate(candidate);
				} catch (error) {
					counterexample = candidate;
					failure = error;
					shrunk = true;
					break;
				}
			}
		}

		const detail = failure instanceof Error ? failure.message : String(failure);
		throw new Error(
			`Property failed on run ${run} (seed 0x${seed.toString(16)}): ${detail}\nCounterexample: ${describeValue(counterexample)}`,
		);
	}
}
