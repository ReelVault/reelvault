/**
 * `bun lint` plugin: the rules that used to live in Biome Grit plugins under `scripts/lint/`.
 *
 * Each rule keeps the intent and the message of its Grit original. Visitors use enter/exit
 * stacks instead of parent pointers, so no rule depends on the AST carrying `parent`.
 */

interface Node {
	type: string;
	[key: string]: unknown;
}

interface RuleContext {
	sourceCode: { getText(node: Node): string };
	report(descriptor: { node: Node; messageId: string }): void;
}

interface RuleMeta {
	type: "problem";
	docs: { description: string };
	schema: [];
	messages: Record<string, string>;
}

function isNode(value: unknown): value is Node {
	return typeof value === "object" && value !== null && "type" in value && typeof (value as { type?: unknown }).type === "string";
}

function childOf(node: Node, key: string): Node | undefined {
	const value = node[key];
	return isNode(value) ? value : undefined;
}

function childNodes(node: Node): Node[] {
	const result: Node[] = [];
	for (const [key, value] of Object.entries(node)) {
		if (key === "parent") continue;
		if (Array.isArray(value)) {
			for (const item of value) if (isNode(item)) result.push(item);
		} else if (isNode(value)) result.push(value);
	}
	return result;
}

function contains(node: Node, predicate: (candidate: Node) => boolean, seen: Set<Node> = new Set()): boolean {
	if (seen.has(node)) return false;
	seen.add(node);
	if (predicate(node)) return true;
	for (const child of childNodes(node)) if (contains(child, predicate, seen)) return true;
	return false;
}

function textOf(context: RuleContext, node: Node | undefined): string {
	return node === undefined ? "" : context.sourceCode.getText(node);
}

/** The comma-joined text of a function node's parameters, like the Grit `parameters` match. */
function parameterText(context: RuleContext, node: Node): string {
	const parameters = node.params;
	if (!Array.isArray(parameters)) return "";
	return parameters
		.filter((parameter) => isNode(parameter))
		.map((parameter) => (isNode(parameter) ? context.sourceCode.getText(parameter) : ""))
		.join(",");
}

function ruleMeta(messageId: string, message: string): RuleMeta {
	return { type: "problem", docs: { description: message }, schema: [], messages: { [messageId]: message } };
}

const DETACH_CALLEE = /^(?:[A-Za-z_$][\w$]*\.)?(?:fetch|request|invoke|call|[A-Za-z_$][\w$]*(?:fetch|request|invoke|call|provider|api))$/i;
const TRANSACTION_PARAMETER = /\b(?:tx|\w+Tx|DatabaseTransaction)\b/;
const TRANSACTION_OPENER = /\b(?:transaction|runInTransaction|runTransaction|unitOfWorkRepository\.run)\b/;
const TEST_FUNCTIONS = new Set(["test", "it", "describe"]);

function createDetachProviderCall(context: RuleContext) {
	return {
		CallExpression(node: unknown) {
			if (!isNode(node)) return;
			const callee = childOf(node, "callee");
			if (callee?.type !== "Identifier" || callee.name !== "detach") return;
			const args = node.arguments;
			if (!Array.isArray(args) || args.length !== 1 || !isNode(args[0]) || args[0].type !== "CallExpression") return;
			const innerCallee = childOf(args[0], "callee");
			if (innerCallee !== undefined && DETACH_CALLEE.test(textOf(context, innerCallee)))
				context.report({ node, messageId: "detachProvider" });
		},
	};
}

function createElseIfChain(context: RuleContext) {
	const elseBranches = new WeakSet<Node>();

	return {
		IfStatement(node: unknown) {
			if (!isNode(node)) return;
			const alternate = childOf(node, "alternate");
			if (alternate?.type === "IfStatement") elseBranches.add(alternate);
			if (elseBranches.has(node)) return;

			const rootTest = childOf(node, "test");
			if (rootTest?.type !== "BinaryExpression") return;
			const subject = textOf(context, childOf(rootTest, "left"));

			let level: Node | undefined = node;
			let depth = 0;
			while (level?.type === "IfStatement") {
				const test = childOf(level, "test");
				if (test?.type !== "BinaryExpression" || textOf(context, childOf(test, "left")) !== subject) break;
				depth++;
				level = childOf(level, "alternate");
			}

			if (depth >= 3 && textOf(context, node).includes("===")) context.report({ node, messageId: "elseIfChain" });
		},
	};
}

function createLongTernary(context: RuleContext) {
	return {
		ConditionalExpression(node: unknown) {
			if (!isNode(node)) return;
			for (const key of ["consequent", "alternate"]) {
				const branch = childOf(node, key);
				if (branch === undefined) continue;
				const longWithCall = textOf(context, branch).length >= 80 && contains(branch, (candidate) => candidate.type === "CallExpression");
				const awaits = contains(branch, (candidate) => candidate.type === "AwaitExpression");
				if (!longWithCall && !awaits) continue;
				context.report({ node, messageId: "longTernary" });
				return;
			}
		},
	};
}

function createNoLostErrorCause(context: RuleContext) {
	let catchDepth = 0;

	return {
		CatchClause() {
			catchDepth++;
		},
		"CatchClause:exit"() {
			catchDepth--;
		},
		NewExpression(node: unknown) {
			if (!isNode(node) || catchDepth === 0) return;
			if (!textOf(context, childOf(node, "callee")).includes("DomainError")) return;
			if (textOf(context, node).includes("cause")) return;
			context.report({ node, messageId: "lostCause" });
		},
	};
}

function createNoNamespaceObject(context: RuleContext) {
	const exportedDeclarations = new WeakSet<Node>();

	return {
		ExportNamedDeclaration(node: unknown) {
			if (!isNode(node)) return;
			const declaration = childOf(node, "declaration");
			if (declaration?.type === "VariableDeclaration") exportedDeclarations.add(declaration);
		},
		VariableDeclaration(node: unknown) {
			if (!isNode(node) || node.kind !== "const" || !exportedDeclarations.has(node)) return;
			const declarations = node.declarations;
			if (!Array.isArray(declarations)) return;
			for (const declarator of declarations) {
				if (!isNode(declarator)) continue;
				const id = childOf(declarator, "id");
				if (id?.type === "Identifier" && typeof id.name === "string" && id.name.endsWith("Utils"))
					context.report({ node: declarator, messageId: "namespaceObject" });
			}
		},
	};
}

/** The dotted name path of a callee (`unitOfWorkRepository.run`), or undefined when it is not a plain name chain. */
function calleePath(node: Node | undefined): string | undefined {
	if (node === undefined) return undefined;
	if (node.type === "Identifier" && typeof node.name === "string") return node.name;
	if (node.type !== "MemberExpression") return undefined;
	const object = calleePath(childOf(node, "object"));
	const property = childOf(node, "property");
	const name = property?.type === "Identifier" && typeof property.name === "string" ? property.name : undefined;
	if (object === undefined || name === undefined) return undefined;
	return `${object}.${name}`;
}

function createNoPromiseAllInTransaction(context: RuleContext) {
	const functionStack: Node[] = [];
	const calleeStack: Array<string | undefined> = [];

	function enterFunction(node: unknown): void {
		if (isNode(node)) functionStack.push(node);
	}
	function exitFunction(): void {
		functionStack.pop();
	}

	return {
		FunctionDeclaration: enterFunction,
		FunctionExpression: enterFunction,
		ArrowFunctionExpression: enterFunction,
		"FunctionDeclaration:exit": exitFunction,
		"FunctionExpression:exit": exitFunction,
		"ArrowFunctionExpression:exit": exitFunction,
		CallExpression(node: unknown) {
			if (!isNode(node)) return;
			const callee = childOf(node, "callee");
			const object = callee === undefined ? undefined : childOf(callee, "object");
			const property = callee === undefined ? undefined : childOf(callee, "property");
			const isPromiseAll =
				callee?.type === "MemberExpression" &&
				object?.type === "Identifier" &&
				object.name === "Promise" &&
				property?.type === "Identifier" &&
				property.name === "all";

			const inTransactionFunction = functionStack.some((fn) => TRANSACTION_PARAMETER.test(parameterText(context, fn)));
			const inTransactionOpener = calleeStack.some((path) => path !== undefined && TRANSACTION_OPENER.test(path));
			if (isPromiseAll && (inTransactionFunction || inTransactionOpener)) context.report({ node, messageId: "promiseAllInTx" });

			calleeStack.push(calleePath(callee));
		},
		"CallExpression:exit"() {
			calleeStack.pop();
		},
	};
}

function createNoTodoTest(context: RuleContext) {
	return {
		CallExpression(node: unknown) {
			if (!isNode(node)) return;
			const callee = childOf(node, "callee");
			if (callee?.type !== "MemberExpression") return;
			const object = childOf(callee, "object");
			const property = childOf(callee, "property");
			if (object?.type !== "Identifier" || typeof object.name !== "string" || !TEST_FUNCTIONS.has(object.name)) return;
			if (property?.type !== "Identifier" || property.name !== "todo") return;
			context.report({ node, messageId: "todoTest" });
		},
	};
}

export default {
	meta: { name: "reelvault" },
	rules: {
		"detach-provider-call": {
			meta: ruleMeta(
				"detachProvider",
				"Do not detach a call that can reject: wrap it in detachCatching or a helper that handles its own errors.",
			),
			create: createDetachProviderCall,
		},
		"else-if-chain": { meta: ruleMeta("elseIfChain", "if/else-if chain on one value. Use a switch."), create: createElseIfChain },
		"long-ternary": {
			meta: ruleMeta(
				"longTernary",
				"Long ternary branch with a call, or an await inside a branch. Use if/else (or an early return) instead.",
			),
			create: createLongTernary,
		},
		"no-lost-error-cause": {
			meta: ruleMeta(
				"lostCause",
				"A DomainError raised in a catch clause must keep the original error as `cause`. Bind the caught error and pass it along.",
			),
			create: createNoLostErrorCause,
		},
		"no-namespace-object": {
			meta: ruleMeta("namespaceObject", "Do not group helpers in an export const *Utils object. Export named functions."),
			create: createNoNamespaceObject,
		},
		"no-promise-all-in-transaction": {
			meta: ruleMeta(
				"promiseAllInTx",
				"Promise.all inside a transaction: await the statements one after another, so a failed write cannot leave a sibling committed after the rollback.",
			),
			create: createNoPromiseAllInTransaction,
		},
		"no-todo-test": {
			meta: ruleMeta("todoTest", "A todo test never runs. Write the assertion or delete the test."),
			create: createNoTodoTest,
		},
	},
};
