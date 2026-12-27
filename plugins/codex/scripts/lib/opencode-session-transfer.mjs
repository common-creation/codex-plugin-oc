import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function timestampFor(message) {
  const value = message?.time?.created ?? message?.time?.updated ?? message?.timestamp;
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

function extractAssistantText(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

export function serializeOpenCodeSessionToClaudeJsonl(messages, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const sessionId = options.sessionId ?? "opencode-session";
  const lines = [];

  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== "object") {
      continue;
    }

    let role = null;
    let text = "";

    if (message.type === "user" && typeof message.text === "string") {
      role = "user";
      text = message.text.trim();
    } else if (message.type === "assistant") {
      role = "assistant";
      text = extractAssistantText(message);
    }

    if (!role || !text) {
      continue;
    }

    lines.push(
      JSON.stringify({
        role,
        cwd,
        sessionId,
        timestamp: timestampFor(message),
        message: {
          role,
          content: text
        }
      })
    );
  }

  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function slugifyCwd(cwd) {
  return String(cwd ?? "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
}

function sanitizeSessionId(sessionId) {
  return String(sessionId ?? "session").replace(/[^a-zA-Z0-9._-]+/g, "-") || "session";
}

export function writeClaudeSessionFile(messages, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const sessionId = options.sessionId ?? "opencode-session";
  const projectsDir = options.projectsDir ?? path.join(os.homedir(), ".claude", "projects");
  const content = serializeOpenCodeSessionToClaudeJsonl(messages, { cwd, sessionId });
  if (!content) {
    throw new Error("The current OpenCode session has no user or assistant messages to transfer.");
  }

  const directory = path.join(projectsDir, `-${slugifyCwd(cwd)}`);
  fs.mkdirSync(directory, { recursive: true });
  const filePath = path.join(directory, `${sanitizeSessionId(sessionId)}.jsonl`);
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}
