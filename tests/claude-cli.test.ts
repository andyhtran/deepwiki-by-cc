import { expect, test } from "bun:test";
import { invokeClaudeCli } from "$lib/server/ai/claude-cli.js";

test("an already-aborted invocation never checks or starts the CLI", async () => {
	const controller = new AbortController();
	controller.abort();
	await expect(
		invokeClaudeCli(
			{
				prompt: "unused",
				model: "test-model",
				signal: controller.signal,
			},
			0,
		),
	).rejects.toThrow("aborted before start");
});
