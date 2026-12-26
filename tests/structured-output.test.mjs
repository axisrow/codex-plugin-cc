import assert from "node:assert/strict";
import test from "node:test";

import { parseStructuredOutput } from "../plugins/codex/scripts/lib/structured-output.mjs";

test("structured output accepts bare JSON and whole-message JSON or unlabeled fences", () => {
  const value = { summary: "Keep ``` in strings", findings: [] };
  const json = JSON.stringify(value, null, 2);
  for (const raw of [
    json,
    "```\n" + json + "\n```",
    "  ```JSON \r\n" + json + "\r\n```\n",
    "``` json\n" + json + "\n```",
    "```\t  JsOn\t\r\n" + json + "\r\n```"
  ]) {
    const output = parseStructuredOutput(raw);
    assert.deepEqual(output.parsed, value);
    assert.equal(output.parseError, null);
    assert.equal(output.rawOutput, raw);
  }
});

test("structured output rejects prose, multiple blocks, malformed and non-JSON fences", () => {
  const block = '```json\n{"verdict":"approve"}\n```';
  for (const raw of ["before " + block, block + " after", block + "\n" + block,
    block.slice(0, -3), block.replace("json", "js"), block.replace("json", " js"),
    block.replace("json", "\njson"), block.replace("json", " json extra"), "```json\n{\n```"]) {
    const output = parseStructuredOutput(raw);
    assert.equal(output.parsed, null);
    assert.ok(output.parseError);
    assert.equal(output.rawOutput, raw);
  }
});
