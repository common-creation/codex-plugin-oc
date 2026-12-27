import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import {
  serializeOpenCodeSessionToClaudeJsonl,
  writeClaudeSessionFile
} from "../plugins/codex/scripts/lib/opencode-session-transfer.mjs";

const sampleMessages = [
  { type: "user", text: "Investigate the flaky test", time: { created: 1_700_000_000_000 } },
  {
    type: "assistant",
    time: { created: 1_700_000_001_000 },
    content: [
      { type: "reasoning", text: "thinking" },
      { type: "text", text: "I found the retry loop." }
    ]
  },
  { type: "system", text: "ignored", time: { created: 1_700_000_002_000 } }
];

test("serializeOpenCodeSessionToClaudeJsonl emits Claude-compatible user and assistant records", () => {
  const output = serializeOpenCodeSessionToClaudeJsonl(sampleMessages, {
    cwd: "/repo",
    sessionId: "ses_test"
  });
  const records = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

  assert.equal(records.length, 2);
  assert.equal(records[0].role, "user");
  assert.equal(records[0].cwd, "/repo");
  assert.equal(records[0].message.content, "Investigate the flaky test");
  assert.equal(records[1].role, "assistant");
  assert.equal(records[1].message.content, "I found the retry loop.");
  assert.match(records[0].timestamp, /^\d{4}-\d{2}-\d{2}T/);
});

test("writeClaudeSessionFile writes under the Claude projects directory", () => {
  const projectsDir = makeTempDir();
  const filePath = writeClaudeSessionFile(sampleMessages, {
    cwd: "/repo",
    sessionId: "ses_test",
    projectsDir
  });

  assert.equal(fs.existsSync(filePath), true);
  assert.equal(filePath.startsWith(projectsDir), true);
  assert.equal(path.extname(filePath), ".jsonl");
  const lines = fs.readFileSync(filePath, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
});
