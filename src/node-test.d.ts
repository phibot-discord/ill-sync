declare module "node:test" {
	export default function test(
		name: string,
		fn: () => void | Promise<void>,
	): Promise<void>;
}

declare module "node:assert/strict" {
	type Assert = {
		(value: unknown, message?: string): asserts value;
		ok(value: unknown, message?: string): asserts value;
		equal(actual: unknown, expected: unknown, message?: string): void;
		notEqual(actual: unknown, expected: unknown, message?: string): void;
		deepEqual(actual: unknown, expected: unknown, message?: string): void;
		notDeepEqual(actual: unknown, expected: unknown, message?: string): void;
		match(value: string, pattern: RegExp, message?: string): void;
		doesNotMatch(value: string, pattern: RegExp, message?: string): void;
		throws(fn: () => unknown, error?: unknown, message?: string): void;
		doesNotThrow(fn: () => unknown, message?: string): void;
		rejects(
			asyncFn: Promise<unknown> | (() => Promise<unknown>),
			error?: unknown,
			message?: string,
		): Promise<void>;
	};
	const assert: Assert;
	export default assert;
}
