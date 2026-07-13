import { CodexSandboxError } from "../ai/codex-cli.js";
import type { GenerationUsage } from "../ai/generator.js";
import { isCliTransportError } from "../ai/transport-error.js";
import { log } from "../logger.js";

/** Thrown when a job is cancelled mid-flight via the abort signal. */
export class JobCancelledError extends Error {
	constructor() {
		super("Job cancelled");
		this.name = "JobCancelledError";
	}
}

/** Throws if the signal has been aborted (i.e. the job was cancelled). */
export function throwIfCancelled(signal?: AbortSignal): void {
	if (signal?.aborted) throw new JobCancelledError();
}

const GENERATION_ATTEMPTS = 2;

export interface GenerationRetryOptions {
	/**
	 * Invoked once per attempt (success or failure) with that attempt's token
	 * usage, when the attempt produced any. Lets callers count spend from failed
	 * and retried attempts, not only the final successful one.
	 */
	onAttemptUsage?: (usage: GenerationUsage) => void;
}

function reportUsage(value: unknown, opts: GenerationRetryOptions | undefined): void {
	const usage = (value as { usage?: GenerationUsage } | null | undefined)?.usage;
	if (usage && opts?.onAttemptUsage) opts.onAttemptUsage(usage);
}

/**
 * Retry wrapper for one generation unit (a page or the outline). Model output
 * is stochastic, so a fresh attempt often clears validation failures, parse
 * failures, and empty responses. Three error classes do NOT retry here:
 * cancellation and sandbox breakage are permanent for the job, and CLI
 * transport errors were already exhausted inside the driver — re-driving them
 * would only multiply cost. Transport errors are recognized by their typed
 * marker, never by message text, because validation errors quote
 * model-generated content that can contain transport-looking phrases.
 */
export async function withGenerationRetry<T>(
	label: string,
	signal: AbortSignal | undefined,
	fn: () => Promise<T>,
	opts?: GenerationRetryOptions,
): Promise<T> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= GENERATION_ATTEMPTS; attempt++) {
		throwIfCancelled(signal);
		try {
			const result = await fn();
			reportUsage(result, opts);
			return result;
		} catch (error) {
			if (error instanceof JobCancelledError || error instanceof CodexSandboxError) {
				throw error;
			}
			// The attempt spent tokens even if validation then rejected it.
			reportUsage(error, opts);
			// A kill mid-call surfaces as a transport error; prefer the cancel signal.
			throwIfCancelled(signal);
			if (isCliTransportError(error)) throw error;
			lastError = error;
			if (attempt < GENERATION_ATTEMPTS) {
				log.generation.warn(
					{
						task: label,
						attempt,
						err: error instanceof Error ? error.message : String(error),
					},
					"generation attempt failed; retrying once",
				);
			}
		}
	}
	throw lastError;
}
