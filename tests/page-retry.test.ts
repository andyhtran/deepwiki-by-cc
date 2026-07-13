import { describe, expect, test } from "bun:test";
import { CodexSandboxError } from "$lib/server/ai/codex-cli.js";
import { markCliTransportError } from "$lib/server/ai/transport-error.js";
import { JobCancelledError, withGenerationRetry } from "$lib/server/queue/retry.js";

describe("withGenerationRetry", () => {
	test("returns the first successful result without retrying", async () => {
		let calls = 0;
		const result = await withGenerationRetry("Page", undefined, async () => {
			calls++;
			return "content";
		});

		expect(result).toBe("content");
		expect(calls).toBe(1);
	});

	test("retries once after a stochastic failure", async () => {
		let calls = 0;
		const result = await withGenerationRetry("Page", undefined, async () => {
			calls++;
			if (calls === 1) throw new Error("Generated page failed validation");
			return "content";
		});

		expect(result).toBe("content");
		expect(calls).toBe(2);
	});

	test("throws the last error after exhausting attempts", async () => {
		let calls = 0;
		await expect(
			withGenerationRetry("Page", undefined, async () => {
				calls++;
				throw new Error(`attempt ${calls} failed`);
			}),
		).rejects.toThrow("attempt 2 failed");
		expect(calls).toBe(2);
	});

	test("does not retry sandbox errors", async () => {
		let calls = 0;
		await expect(
			withGenerationRetry("Page", undefined, async () => {
				calls++;
				throw new CodexSandboxError("bwrap: No permissions to create a new namespace");
			}),
		).rejects.toBeInstanceOf(CodexSandboxError);
		expect(calls).toBe(1);
	});

	test("does not retry cancellation", async () => {
		let calls = 0;
		await expect(
			withGenerationRetry("Page", undefined, async () => {
				calls++;
				throw new JobCancelledError();
			}),
		).rejects.toBeInstanceOf(JobCancelledError);
		expect(calls).toBe(1);
	});

	test("stops retrying when the job is cancelled between attempts", async () => {
		const controller = new AbortController();
		let calls = 0;
		await expect(
			withGenerationRetry("Page", controller.signal, async () => {
				calls++;
				controller.abort();
				throw new Error("transient failure");
			}),
		).rejects.toBeInstanceOf(JobCancelledError);
		expect(calls).toBe(1);
	});

	test("does not re-drive transport errors the CLI driver already exhausted", async () => {
		let calls = 0;
		await expect(
			withGenerationRetry("Page", undefined, async () => {
				calls++;
				throw markCliTransportError(new Error("Codex CLI exit code 1: rate limit"));
			}),
		).rejects.toThrow("exit code");
		expect(calls).toBe(1);
	});

	test("classifies by the transport marker, not by message text", async () => {
		// A validation error quoting model content that merely LOOKS like a
		// transport failure must still get its fresh attempt.
		let calls = 0;
		const result = await withGenerationRetry("Page", undefined, async () => {
			calls++;
			if (calls === 1) {
				throw new Error('Generated page failed validation: quotes "exit code 1: timed out"');
			}
			return "content";
		});

		expect(result).toBe("content");
		expect(calls).toBe(2);
	});

	test("reports usage for every attempt, including a failed one", async () => {
		const promptTokens: number[] = [];
		let calls = 0;
		const result = await withGenerationRetry(
			"Page",
			undefined,
			async () => {
				calls++;
				if (calls === 1) {
					const err = new Error("Generated page failed validation") as Error & {
						usage?: { promptTokens: number; completionTokens: number; modelId: string };
					};
					err.usage = { promptTokens: 1, completionTokens: 2, modelId: "m" };
					throw err;
				}
				return {
					content: "ok",
					usage: { promptTokens: 3, completionTokens: 4, modelId: "m" },
				};
			},
			{ onAttemptUsage: (u) => promptTokens.push(u.promptTokens) },
		);

		expect((result as { content: string }).content).toBe("ok");
		expect(promptTokens).toEqual([1, 3]);
	});

	test("reports usage when every attempt fails", async () => {
		const promptTokens: number[] = [];
		let calls = 0;
		await expect(
			withGenerationRetry(
				"Page",
				undefined,
				async () => {
					calls++;
					const err = new Error(`validation attempt ${calls}`) as Error & {
						usage?: { promptTokens: number; completionTokens: number; modelId: string };
					};
					err.usage = { promptTokens: calls, completionTokens: calls + 1, modelId: "m" };
					throw err;
				},
				{ onAttemptUsage: (usage) => promptTokens.push(usage.promptTokens) },
			),
		).rejects.toThrow("validation attempt 2");
		expect(promptTokens).toEqual([1, 2]);
	});
});
