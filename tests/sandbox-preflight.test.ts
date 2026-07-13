import { beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface ProviderOptions {
	prompt: string;
	cwd?: string;
}

let providerCalls = 0;
let behavior: (options: ProviderOptions) => {
	text: string;
	inputTokens?: number;
	outputTokens?: number;
};

mock.module("$lib/server/ai/provider.js", () => ({
	invokeGenerationModel: async (options: ProviderOptions) => {
		providerCalls++;
		return behavior(options);
	},
}));

import {
	preflightAgenticSandbox,
	resetSandboxPreflightCache,
} from "$lib/server/ai/sandbox-preflight.js";

const readsProbeFile = (options: ProviderOptions) => ({
	text: readFileSync(join(options.cwd ?? "", "marker.txt"), "utf-8").trim(),
	inputTokens: 3,
	outputTokens: 2,
});

beforeEach(() => {
	resetSandboxPreflightCache();
	providerCalls = 0;
	behavior = readsProbeFile;
});

describe("preflightAgenticSandbox", () => {
	test("an aborted Codex preflight stops before creating a probe invocation", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(preflightAgenticSandbox("gpt-5.5", controller.signal)).rejects.toThrow(
			"preflight cancelled",
		);
		expect(providerCalls).toBe(0);
	});

	test("skips non-Codex providers entirely", async () => {
		expect(await preflightAgenticSandbox("claude-sonnet-4-6")).toBeNull();
		expect(providerCalls).toBe(0);
	});

	test("passes when the model reads the probe nonce, and caches the pass", async () => {
		const usage = await preflightAgenticSandbox("gpt-5.5");
		expect(usage?.promptTokens).toBe(3);
		expect(providerCalls).toBe(1);

		// Second job within the TTL: no new probe spend.
		expect(await preflightAgenticSandbox("gpt-5.5")).toBeNull();
		expect(providerCalls).toBe(1);
	});

	test("fails on a nonce mismatch, attaches usage, and never caches failures", async () => {
		behavior = () => ({ text: "I read a file and it said hello", inputTokens: 3, outputTokens: 2 });

		const failure = await preflightAgenticSandbox("gpt-5.5").catch((error) => error);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain("preflight failed");
		expect((failure as Error & { usage?: { promptTokens: number } }).usage?.promptTokens).toBe(3);

		// The failed probe is not cached: the next job re-probes.
		behavior = readsProbeFile;
		expect(await preflightAgenticSandbox("gpt-5.5")).not.toBeNull();
		expect(providerCalls).toBe(2);
	});
});
