import { type ChildProcess, execSync, spawn as nodeSpawn } from "node:child_process";
import { log } from "../logger.js";
import { sleep } from "./sleep.js";
import { markCliTransportError } from "./transport-error.js";

// Track active claude child processes so they can be killed on cancellation.
const activeProcesses = new Set<ChildProcess>();

/** Kill all currently running claude child processes (used for job cancellation). */
export function killActiveClaudeProcesses(): void {
	for (const proc of activeProcesses) {
		proc.kill();
	}
}

interface ClaudeCliOptions {
	prompt: string;
	systemPrompt?: string;
	model?: string;
	timeoutMs?: number;
	jsonSchema?: Record<string, unknown>;
	/** Working directory for the CLI process — the root the agent's tools see. */
	cwd?: string;
	/**
	 * Agentic mode: restrict the CLI to exactly these tools (e.g. Read, Grep,
	 * Glob) and auto-approve them. When omitted, the CLI runs as a one-shot
	 * text generator with permissions skipped (legacy behavior).
	 */
	tools?: readonly string[];
	/** Spend cap for one invocation (only honored in print mode). */
	maxBudgetUsd?: number;
	/** Job cancellation signal — stops the retry loop from respawning after a kill. */
	signal?: AbortSignal;
}

interface ClaudeCliResult {
	text: string;
	structuredOutput?: unknown;
	costUsd?: number;
	durationMs?: number;
	inputTokens?: number;
	outputTokens?: number;
}

interface ClaudeStreamEvent {
	type: string;
	subtype?: string;
	session_id?: string;
	message?: {
		content: { type: string; text?: string }[];
		usage?: {
			input_tokens?: number;
			output_tokens?: number;
			cache_creation_input_tokens?: number;
			cache_read_input_tokens?: number;
		};
	};
	result?: string;
	structured_output?: unknown;
	total_cost_usd?: number;
	duration_api_ms?: number;
	is_error?: boolean;
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		cache_creation_input_tokens?: number;
		cache_read_input_tokens?: number;
	};
}

// The CLI's usage.input_tokens counts only uncached tokens; most of a request's
// input arrives as cache creation/reads. Sum all three so token stats reflect
// what was actually submitted.
function totalInputTokens(usage: {
	input_tokens?: number;
	cache_creation_input_tokens?: number;
	cache_read_input_tokens?: number;
}): number {
	return (
		(usage.input_tokens ?? 0) +
		(usage.cache_creation_input_tokens ?? 0) +
		(usage.cache_read_input_tokens ?? 0)
	);
}

function checkClaudeInstalled(): void {
	try {
		execSync("claude --version", { timeout: 5000, stdio: "pipe" });
	} catch {
		throw new Error(
			"Claude CLI is not installed or not in PATH. Install it from https://docs.anthropic.com/en/docs/claude-code",
		);
	}
}

let _checked = false;

export async function invokeClaudeCli(
	options: ClaudeCliOptions,
	maxRetries = 3,
): Promise<ClaudeCliResult> {
	if (options.signal?.aborted) {
		throw markCliTransportError(new Error("Claude CLI aborted before start"));
	}
	if (!_checked) {
		checkClaudeInstalled();
		_checked = true;
	}

	let lastError: Error | null = null;

	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		if (options.signal?.aborted) {
			throw markCliTransportError(lastError ?? new Error("Claude CLI aborted before start"));
		}
		try {
			return await spawnClaude(options);
		} catch (error: unknown) {
			lastError = error instanceof Error ? error : new Error(String(error));

			// Cancellation kills the in-flight process, which surfaces here as a
			// retryable SIGTERM/"exit code" error. Without this guard the driver
			// would respawn a fresh CLI after the job was already cancelled.
			if (options.signal?.aborted) throw markCliTransportError(lastError);

			const isRetryable =
				lastError.message.includes("rate limit") ||
				lastError.message.includes("overloaded") ||
				lastError.message.includes("SIGTERM") ||
				lastError.message.includes("exit code");

			if (attempt < maxRetries && isRetryable) {
				const delay = 2 ** attempt * 2000;
				log.cli.warn(
					{
						attempt: attempt + 1,
						maxAttempts: maxRetries + 1,
						delayMs: delay,
						err: lastError.message,
					},
					"retrying",
				);
				await sleep(delay, options.signal);
				continue;
			}

			throw lastError;
		}
	}

	throw lastError;
}

async function spawnClaude(options: ClaudeCliOptions): Promise<ClaudeCliResult> {
	const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;

	// No prompt argument after -p: print mode then reads the prompt from
	// stdin, which avoids E2BIG (argument list too long) for prompts larger
	// than the OS per-argument limit (~128KB on Linux). Same pattern as the
	// Codex driver.
	const args = ["-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence"];

	if (options.tools && options.tools.length > 0) {
		// --tools removes everything else from the tool set (hard boundary);
		// --allowedTools pre-approves the survivors so print mode never blocks
		// on a permission prompt.
		const toolList = options.tools.join(",");
		args.push("--tools", toolList, "--allowedTools", toolList);
		if (options.maxBudgetUsd) {
			args.push("--max-budget-usd", String(options.maxBudgetUsd));
		}
	} else {
		args.push("--dangerously-skip-permissions");
	}

	if (options.model) {
		args.push("--model", options.model);
	}

	if (options.systemPrompt) {
		args.push("--system-prompt", options.systemPrompt);
	}

	if (options.jsonSchema) {
		args.push("--json-schema", JSON.stringify(options.jsonSchema));
	}

	const model = options.model || "default";
	const promptLen = options.prompt.length;
	log.cli.info(
		{ model, promptChars: promptLen, cwd: options.cwd, tools: options.tools?.join(",") },
		"spawning claude",
	);

	const env = { ...process.env };
	delete env.CLAUDECODE;

	return new Promise<ClaudeCliResult>((resolve, reject) => {
		const proc = nodeSpawn("claude", args, {
			stdio: ["pipe", "pipe", "pipe"],
			env,
			cwd: options.cwd,
		});
		// EPIPE fires when the process exits before draining stdin; the close
		// handler reports the real failure, so the write error is noise.
		proc.stdin?.on("error", () => {});
		proc.stdin?.end(options.prompt);
		activeProcesses.add(proc);
		const abortProcess = () => proc.kill();
		options.signal?.addEventListener("abort", abortProcess, { once: true });
		if (options.signal?.aborted) abortProcess();

		const timeoutId = setTimeout(() => {
			proc.kill();
			reject(markCliTransportError(new Error("Claude CLI timed out")));
		}, timeoutMs);

		let textParts: string[] = [];
		let structuredOutput: unknown | undefined;
		let costUsd: number | undefined;
		let durationMs: number | undefined;
		let inputTokens: number | undefined;
		let outputTokens: number | undefined;
		let isError = false;
		let errorResult: string | undefined;
		let buffer = "";
		const stderrChunks: Buffer[] = [];

		proc.stdout.on("data", (chunk: Buffer) => {
			buffer += chunk.toString();
			const lines = buffer.split("\n");
			buffer = lines.pop() || "";

			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed) continue;

				let event: ClaudeStreamEvent;
				try {
					event = JSON.parse(trimmed);
				} catch {
					continue;
				}

				if (event.type === "assistant" && event.message?.content) {
					for (const block of event.message.content) {
						if (block.type === "text" && block.text) {
							textParts.push(block.text);
						}
					}
					if (event.message.usage) {
						inputTokens = totalInputTokens(event.message.usage);
						outputTokens = event.message.usage.output_tokens;
					}
				}

				if (event.type === "result") {
					if (event.result) {
						textParts = [event.result];
					}
					if (event.structured_output !== undefined) {
						structuredOutput = event.structured_output;
					}
					costUsd = event.total_cost_usd;
					durationMs = event.duration_api_ms;
					isError = event.is_error === true;
					if (isError) {
						errorResult = event.result;
					}
					if (event.usage) {
						inputTokens = totalInputTokens(event.usage);
						outputTokens = event.usage.output_tokens;
					}
				}
			}
		});

		proc.stderr.on("data", (chunk: Buffer) => {
			stderrChunks.push(chunk);
		});

		proc.on("error", (err) => {
			clearTimeout(timeoutId);
			options.signal?.removeEventListener("abort", abortProcess);
			activeProcesses.delete(proc);
			reject(markCliTransportError(new Error(`Failed to spawn Claude CLI: ${err.message}`)));
		});

		proc.on("close", (exitCode) => {
			clearTimeout(timeoutId);
			options.signal?.removeEventListener("abort", abortProcess);
			activeProcesses.delete(proc);
			const stderr = Buffer.concat(stderrChunks).toString();

			if (exitCode !== 0) {
				reject(
					markCliTransportError(
						new Error(
							`Claude CLI exit code ${exitCode}: ${stderr || errorResult || "unknown error"}`,
						),
					),
				);
				return;
			}

			if (isError) {
				reject(
					markCliTransportError(new Error(`Claude CLI error: ${errorResult || "unknown error"}`)),
				);
				return;
			}

			// Not transport-tagged: an empty response is a model-output failure,
			// which a fresh outer attempt often clears.
			const text = textParts.join("");
			if (!text && !structuredOutput) {
				reject(new Error("Claude CLI returned empty response"));
				return;
			}

			const tokensIn = inputTokens ?? 0;
			const tokensOut = outputTokens ?? 0;
			log.cli.info({ tokensIn, tokensOut, durationMs, costUsd }, "request complete");

			resolve({ text, structuredOutput, costUsd, durationMs, inputTokens, outputTokens });
		});
	});
}
