import { describe, expect, test } from "bun:test";
import {
	type CodexStreamState,
	consumeCodexEventLine,
	invokeCodexCli,
	parseSchemaOutputFromMessages,
	selectFinalAgentMessage,
} from "$lib/server/ai/codex-cli.js";

function freshState(): CodexStreamState {
	return { agentMessages: [], isError: false };
}

test("an already-aborted invocation never checks or starts the CLI", async () => {
	const controller = new AbortController();
	controller.abort();
	await expect(
		invokeCodexCli(
			{
				prompt: "unused",
				model: "test-model",
				reasoningEffort: "medium",
				signal: controller.signal,
			},
			0,
		),
	).rejects.toThrow("aborted before start");
});

describe("consumeCodexEventLine sandbox detection", () => {
	test("flags a failed command whose output shows bwrap namespace breakage", () => {
		const state = freshState();
		const event = JSON.stringify({
			type: "item.completed",
			item: {
				type: "command_execution",
				command: "/bin/bash -lc 'cat README.md'",
				aggregated_output: "bwrap: No permissions to create a new namespace\n",
				exit_code: 1,
			},
		});

		consumeCodexEventLine(event, state);
		expect(state.sandboxFailure).toContain("bwrap");
	});

	test("does not flag successful commands", () => {
		const state = freshState();
		const event = JSON.stringify({
			type: "item.completed",
			item: {
				type: "command_execution",
				command: "/bin/bash -lc 'cat README.md'",
				aggregated_output: "# Readme contents",
				exit_code: 0,
			},
		});

		consumeCodexEventLine(event, state);
		expect(state.sandboxFailure).toBeUndefined();
	});

	test("does not flag agent prose that merely mentions bwrap", () => {
		const state = freshState();
		const event = JSON.stringify({
			type: "item.completed",
			item: {
				type: "agent_message",
				text: "The tool bwrap: No permissions to create a new namespace appeared in docs.",
			},
		});

		consumeCodexEventLine(event, state);
		expect(state.sandboxFailure).toBeUndefined();
		expect(state.agentMessages).toHaveLength(1);
	});

	test("does not flag ordinary command failures", () => {
		const state = freshState();
		const event = JSON.stringify({
			type: "item.completed",
			item: {
				type: "command_execution",
				command: "/bin/bash -lc 'cat missing.md'",
				aggregated_output: "cat: missing.md: No such file or directory",
				exit_code: 1,
			},
		});

		consumeCodexEventLine(event, state);
		expect(state.sandboxFailure).toBeUndefined();
	});
});

describe("selectFinalAgentMessage", () => {
	test("returns the last non-empty agent message", () => {
		const messages = ["first", "   ", "", "final payload"];
		expect(selectFinalAgentMessage(messages)).toBe("final payload");
	});

	test("returns empty string when there are no messages", () => {
		expect(selectFinalAgentMessage([])).toBe("");
	});
});

describe("parseSchemaOutputFromMessages", () => {
	test("uses the last valid JSON message when multiple are present", () => {
		const messages = [
			'{"content":"I am drafting this page"}',
			'{"content":"## Final page content"}',
		];

		expect(parseSchemaOutputFromMessages(messages)).toEqual({
			content: "## Final page content",
		});
	});

	test("parses JSON wrapped in markdown fences", () => {
		const messages = ['```json\n{"content":"hello"}\n```'];
		expect(parseSchemaOutputFromMessages(messages)).toEqual({ content: "hello" });
	});

	test("throws when the final message is invalid JSON", () => {
		const messages = ['{"content":"usable payload"}', "{not json"];
		expect(() => parseSchemaOutputFromMessages(messages)).toThrow();
	});

	test("throws if no valid JSON exists in any message", () => {
		expect(() => parseSchemaOutputFromMessages(["not json", "still not json"])).toThrow();
	});
});
