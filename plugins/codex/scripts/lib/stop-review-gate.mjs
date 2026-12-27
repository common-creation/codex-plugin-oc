import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadPromptTemplate, interpolateTemplate } from "./prompts.mjs";

export const STOP_REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
export const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous OpenCode turn.";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function buildStopReviewPrompt(input = {}) {
  const lastAssistantMessage = String(
    input.last_assistant_message ?? input.lastAssistantMessage ?? ""
  ).trim();
  const template = loadPromptTemplate(ROOT_DIR, "stop-review-gate");
  const responseBlock = lastAssistantMessage
    ? ["Previous OpenCode response:", lastAssistantMessage].join("\n")
    : "";
  return interpolateTemplate(template, {
    CLAUDE_RESPONSE_BLOCK: responseBlock
  });
}

export function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned no final output. Run /codex:review --wait manually or bypass the gate."
    };
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      ok: false,
      reason: `Codex stop-time review found issues that still need fixes before ending the session: ${reason}`
    };
  }

  return {
    ok: false,
    reason:
      "The stop-time Codex review task returned an unexpected answer. Run /codex:review --wait manually or bypass the gate."
  };
}
