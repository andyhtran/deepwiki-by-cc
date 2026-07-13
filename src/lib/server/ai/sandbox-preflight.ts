import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getGenerationModel } from "../config.js";
import { log } from "../logger.js";
import type { GenerationUsage } from "./generator.js";
import { invokeGenerationModel } from "./provider.js";

const PREFLIGHT_TIMEOUT_MS = 3 * 60 * 1000;

// Sandbox health is a host property, not a per-job one — once a probe passes,
// re-probing every job only adds latency and token spend. The TTL bounds how
// long a runtime regression (e.g. a container restarted with a bad seccomp
// profile — which also restarts this process and clears the cache) can hide.
// Failures are never cached: a failed preflight fails the job, and the next
// job must re-probe.
const PREFLIGHT_PASS_TTL_MS = 30 * 60 * 1000;
let lastPassAt: number | null = null;

/** Test hook: forget a previous preflight pass. */
export function resetSandboxPreflightCache(): void {
	lastPassAt = null;
}

/**
 * Prove the agentic runtime can actually read files before a job spends real
 * money on outline + pages. The probe file holds a random nonce that never
 * appears in the prompt, so the model can only answer correctly by reading it
 * through the sandbox — a plausible-sounding hallucination cannot pass.
 *
 * Claude runs Read/Grep/Glob in-process, so only Codex's bwrap-backed shell
 * needs this runtime check.
 */
export async function preflightAgenticSandbox(
	modelId: string,
	signal?: AbortSignal,
): Promise<GenerationUsage | null> {
	if (getGenerationModel(modelId)?.provider !== "codex-cli") return null;
	if (signal?.aborted) throw new Error("Agent sandbox preflight cancelled");
	if (lastPassAt !== null && Date.now() - lastPassAt < PREFLIGHT_PASS_TTL_MS) {
		return null;
	}

	const nonce = `deepwiki-preflight-${randomUUID()}`;
	const probeDir = mkdtempSync(join(tmpdir(), "deepwiki-preflight-"));
	try {
		writeFileSync(join(probeDir, "marker.txt"), `${nonce}\n`, "utf-8");

		const result = await invokeGenerationModel({
			prompt:
				"Read the file marker.txt in the current directory using the available tools and reply with only its exact contents.",
			modelId,
			cwd: probeDir,
			timeoutMs: PREFLIGHT_TIMEOUT_MS,
			signal,
		});
		const usage: GenerationUsage = {
			promptTokens: result.inputTokens ?? 0,
			completionTokens: result.outputTokens ?? 0,
			modelId,
			costUsd: result.costUsd,
			cachedTokens: result.cachedInputTokens,
		};

		if (signal?.aborted) {
			throw Object.assign(new Error("Agent sandbox preflight cancelled"), { usage });
		}
		if (!result.text.includes(nonce)) {
			throw Object.assign(
				new Error(
					`Agent sandbox preflight failed: the model could not read a probe file. Response: ${result.text.slice(0, 200)}`,
				),
				{ usage },
			);
		}
		log.generation.info({ model: modelId }, "sandbox preflight passed");
		lastPassAt = Date.now();
		return usage;
	} finally {
		rmSync(probeDir, { recursive: true, force: true });
	}
}
