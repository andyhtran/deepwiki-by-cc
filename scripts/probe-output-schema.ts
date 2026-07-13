#!/usr/bin/env bun
/**
 * Proves the provider accepts the exact outline schema this app sends via
 * `codex exec --output-schema` — including the minItems/maxItems keywords,
 * which OpenAI's strict structured-outputs path validates server-side and
 * rejects with HTTP 400 `invalid_json_schema` on unsupported models.
 *
 * Schema validation happens before sampling, so a single probe is
 * deterministic for a given model+schema: accepted once means accepted
 * always. One tiny real API call (~a cent); requires the codex CLI to be
 * installed and authenticated.
 *
 * Usage:
 *   bun run probe:schema                  # probe with the default model
 *   bun scripts/probe-output-schema.ts --model gpt-5.5
 *   bun scripts/probe-output-schema.ts --print-schema   # no API call
 *
 * Exit codes: 0 = schema accepted, 1 = schema rejected, 2 = inconclusive
 * (auth/network/CLI failure — the probe could not reach schema validation).
 */
import { invokeCodexCli } from "../src/lib/server/ai/codex-cli.js";
import { buildOutlineSchema, validateOutline } from "../src/lib/server/ai/generator.js";
import { getOutlineScaleLimits } from "../src/lib/server/prompts/outline.js";
import type { WikiOutline } from "../src/lib/types.js";

function argValue(flag: string): string | undefined {
	const index = process.argv.indexOf(flag);
	return index !== -1 ? process.argv[index + 1] : undefined;
}

const model = argValue("--model") ?? "gpt-5.5";
// The largest scale tier — what a >50-file repo sends — is the most
// constraint-heavy variant of the schema, so probe with that one.
const limits = getOutlineScaleLimits(100);
const schema = buildOutlineSchema(limits);

if (process.argv.includes("--print-schema")) {
	console.log(JSON.stringify(schema, null, 2));
	process.exit(0);
}

console.log(
	`Probing ${model} with the tier-4 outline schema (maxSections=${limits.maxSections}, maxPagesPerSection=${limits.maxPagesPerSection})...`,
);

try {
	// maxRetries 0: a schema rejection surfaces as a CLI exit-code error the
	// driver would otherwise consider retryable — the probe must fail fast.
	const result = await invokeCodexCli(
		{
			prompt:
				'Produce the smallest wiki outline the schema allows for a repository containing a single file named "README.md".',
			systemPrompt:
				"You are a JSON generator. Output ONLY valid JSON with no prose, no markdown fences, no explanation.",
			model,
			reasoningEffort: "low",
			jsonSchema: schema,
			timeoutMs: 3 * 60 * 1000,
		},
		0,
	);

	console.log("PASS: provider accepted the schema (no invalid_json_schema rejection).");
	console.log(
		`Tokens: ${result.inputTokens ?? 0} in / ${result.outputTokens ?? 0} out, ${result.durationMs ?? 0}ms`,
	);

	try {
		validateOutline(result.structuredOutput as WikiOutline, limits);
		console.log("Bonus: the constrained output also passes runtime outline validation.");
	} catch (error) {
		console.log(
			`Note: output failed runtime validation (schema acceptance still PASSED): ${error instanceof Error ? error.message : error}`,
		);
	}
	process.exit(0);
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	if (message.includes("invalid_json_schema")) {
		console.error("FAIL: the provider rejected the outline schema.");
		console.error(message);
		console.error(
			"\nLikely cause: the target model does not support minItems/maxItems in strict mode. " +
				"Either switch models or drop those keywords from buildOutlineSchema (runtime validation still enforces the limits).",
		);
		process.exit(1);
	}
	console.error(`INCONCLUSIVE: the probe failed before schema validation: ${message}`);
	process.exit(2);
}
