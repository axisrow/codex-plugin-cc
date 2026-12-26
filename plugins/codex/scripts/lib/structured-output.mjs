import { readJsonFile } from "./fs.mjs";

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: fallback.failureMessage ?? "Codex did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  // Only unwrap a single whole-message fence. Keep the original for diagnostics.
  const fenced = typeof rawOutput === "string"
    ? /^```(?:[ \t]*json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(rawOutput.trim())
    : null;
  try {
    return {
      parsed: JSON.parse(fenced?.[1] ?? rawOutput),
      parseError: null,
      rawOutput,
      ...fallback
    };
  } catch (error) {
    return {
      parsed: null,
      parseError: error.message,
      rawOutput,
      ...fallback
    };
  }
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}
