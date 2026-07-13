/**
 * Line prefix a schema-less (Codex) agentic run emits as its entire final
 * message when it cannot do the work (e.g. the checkout is unreadable).
 * Structured counterpart: schema runs set the "failure" field instead.
 * Detecting failure structurally beats sniffing refusal prose out of pages.
 */
export const GENERATION_FAILURE_SENTINEL = "GENERATION_FAILED:";

export const MERMAID_SYNTAX_RULES = `CRITICAL mermaid syntax rules — violating these causes render failures:
- ALWAYS quote node labels with square brackets: use \`A["Label"]\` not \`A[Label]\`
- Labels with parentheses, colons, commas, or special chars MUST be quoted: \`A["Type: Value (optional)"]\`
- Use simple alphanumeric node IDs: \`node1\`, \`audioCapture\`, \`stateA\` — no spaces or special chars in IDs
- Do NOT use angle-bracket placeholders in labels: use \`output/{kind}/{id}/\` not \`output/<kind>/<id>/\`
- Prefer rectangular flowchart nodes: \`node1["Label"]\`. Only use diamond/rounded/special shapes when the shape itself adds meaning
- If using flowchart shape delimiters, do NOT put spaces inside the delimiter pair: use \`decision{"Selected model"}\` not \`decision{ "Selected model" }\`
- Do NOT use \`%%\` comments, \`style\`, or \`classDef\` directives
- For sequenceDiagram: use \`participant A as "Display Name"\` when names have special chars
- For classDiagram: use simple class names, put details in methods/attributes
- Use \`-->\` for arrows in flowchart/graph, \`->>\` for sequence diagrams (exactly two \`>\`, not three)
- Do NOT put line breaks inside node labels`;
