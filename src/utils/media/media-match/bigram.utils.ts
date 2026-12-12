// Reusable open-addressing table for bigram frequencies — synchronous and never
// re-entered, so no Map hashing or per-comparison allocation is needed.
const HASH_LOAD_FACTOR = 4;
let hashCapacity = 256;
let hashKeys = new Int32Array(hashCapacity);
let hashCounts = new Int32Array(hashCapacity);
/**
 * Epoch stamp of each slot: a slot belongs to the current comparison only when
 * its stamp equals `hashEpoch`. This replaces the per-comparison `hashUsed.fill(0)`,
 * which touched every slot even when the comparison used only a handful.
 */
let hashEpochs = new Uint32Array(hashCapacity);
let hashEpoch = 1;

/** Encodes adjacent non-space code-unit pairs into 32-bit codes, without substring allocation. */
export function writeBigramCodes(value: string, out: number[]): void {
	out.length = 0;
	let previous = -1;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code === 32) continue;

		if (previous >= 0) out.push((previous << 16) | code);

		previous = code;
	}

	// Mirror the old single-character fallback with a distinct marker code, so two
	// one-character titles still match each other (and neither matches a real bigram).
	if (out.length === 0 && previous >= 0) out.push(-1 - previous);
}

/** Sørensen–Dice coefficient over two bigram code lists, returns 0..1. */
export function bigramDice(codesA: readonly number[], codesB: readonly number[]): number {
	const lengthA = codesA.length;
	const lengthB = codesB.length;
	if (lengthA === 0 || lengthB === 0) return 0;

	const total = lengthA + lengthB;
	ensureHashCapacity(total);
	const mask = hashCapacity - 1;
	nextHashEpoch();

	fillBigramHash(codesB, mask);
	const matches = consumeBigramHash(codesA, mask);

	return (2 * matches) / total;
}

function ensureHashCapacity(needed: number): void {
	if (needed * HASH_LOAD_FACTOR <= hashCapacity) return;

	let capacity = hashCapacity;
	while (capacity < needed * HASH_LOAD_FACTOR) capacity <<= 1;

	hashCapacity = capacity;
	hashKeys = new Int32Array(capacity);
	hashCounts = new Int32Array(capacity);
	// A fresh table has all-zero stamps, so the epoch restarts from one.
	hashEpochs = new Uint32Array(capacity);
	hashEpoch = 1;
}

/** Advances the generation, clearing stale stamps only when the 32-bit epoch would wrap. */
function nextHashEpoch(): void {
	if (hashEpoch === 0xffffffff) {
		hashEpochs.fill(0);
		hashEpoch = 1;
		return;
	}

	hashEpoch += 1;
}

/**
 * Inserts every code of one list into the hash table.
 *
 * The traversals are indexed loops (not `for…of`, which pays the iterator
 * protocol per comparison) and the module-level table is snapshotted into
 * locals once per comparison (not re-loaded from module scope per code), so
 * the probe stays monomorphic on the typed arrays. The snapshot cannot go
 * stale: this runs synchronously and never re-enters `bigramDice`.
 */
function fillBigramHash(codes: readonly number[], mask: number): void {
	const keys = hashKeys;
	const counts = hashCounts;
	const epochs = hashEpochs;
	const epoch = hashEpoch;
	const length = codes.length;

	for (let index = 0; index < length; index++) {
		const code = codes[index] ?? 0;
		let slot = (Math.imul(code, 2654435761) >>> 0) & mask;
		for (;;) {
			if (epochs[slot] !== epoch) {
				epochs[slot] = epoch;
				keys[slot] = code;
				counts[slot] = 1;
				break;
			}

			if (keys[slot] === code) {
				counts[slot] = (counts[slot] ?? 0) + 1;
				break;
			}

			slot = (slot + 1) & mask;
		}
	}
}

/** Counts how many codes of one list are present in the hash table, consuming one occurrence each. */
function consumeBigramHash(codes: readonly number[], mask: number) {
	const keys = hashKeys;
	const counts = hashCounts;
	const epochs = hashEpochs;
	const epoch = hashEpoch;
	const length = codes.length;

	let matches = 0;
	for (let index = 0; index < length; index++) {
		const code = codes[index] ?? 0;
		let slot = (Math.imul(code, 2654435761) >>> 0) & mask;
		for (;;) {
			if (epochs[slot] !== epoch) break;

			if (keys[slot] === code) {
				const count = counts[slot] ?? 0;
				if (count > 0) {
					counts[slot] = count - 1;
					matches += 1;
				}
				break;
			}

			slot = (slot + 1) & mask;
		}
	}

	return matches;
}
