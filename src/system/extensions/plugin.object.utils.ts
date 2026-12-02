/**
 * Recursively freezes an object graph so plugin hooks cannot mutate the candidate they were handed.
 * A plugin replacement may carry a reference cycle, so each object is frozen once and never revisited.
 */
export function deepFreeze<T>(value: T): Readonly<T> {
	const visited = new WeakSet<object>();
	freezeGraph(value, visited);

	return value;
}

function freezeGraph(value: unknown, visited: WeakSet<object>): void {
	if (!value || typeof value !== "object" || visited.has(value)) return;

	visited.add(value);
	Object.freeze(value);
	for (const nested of Object.values(value)) freezeGraph(nested, visited);
}
