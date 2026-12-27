import { Plugin } from "@opencode/plugin";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./scripts/lib/args.mjs";
import { getCodexAvailability } from "./scripts/lib/codex.mjs";
import { resolveReviewTarget, getWorkingTreeState } from "./scripts/lib/git.mjs";
import { sortJobsNewestFirst } from "./scripts/lib/job-control.mjs";
import { writeClaudeSessionFile } from "./scripts/lib/opencode-session-transfer.mjs";
import { runCommand, terminateProcessTree } from "./scripts/lib/process.mjs";
import { renderSetupReport } from "./scripts/lib/render.mjs";
import { endSession } from "./scripts/lib/session-lifecycle.mjs";
import { getConfig, listJobs } from "./scripts/lib/state.mjs";
import {
  buildStopReviewPrompt,
  parseStopReviewOutput,
  STOP_REVIEW_TIMEOUT_MS
} from "./scripts/lib/stop-review-gate.mjs";
import { resolveWorkspaceRoot } from "./scripts/lib/workspace.mjs";

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url));
const COMPANION_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
const NODE_BINARY = process.env.CODEX_COMPANION_NODE || "node";
const FORM_WAIT_TIMEOUT_MS = Number(process.env.CODEX_COMPANION_FORM_TIMEOUT_MS) || 120_000;
const FORM_POLL_INTERVAL_MS = 250;

const REVIEW_COMMAND_DESCRIPTION = "Run a Codex code review against local git state";
const ADVERSARIAL_REVIEW_DESCRIPTION =
  "Run a Codex review that challenges the implementation approach and design choices";
const RESCUE_DESCRIPTION =
  "Delegate investigation, an explicit fix request, or follow-up rescue work to the Codex rescue subagent";
const TRANSFER_DESCRIPTION = "Transfer the current OpenCode session into a resumable Codex thread";
const STATUS_DESCRIPTION = "Show active and recent Codex jobs for this repository, including review-gate status";
const RESULT_DESCRIPTION = "Show the stored final output for a finished Codex job in this repository";
const CANCEL_DESCRIPTION = "Cancel an active background Codex job in this repository";
const SETUP_DESCRIPTION = "Check whether the local Codex CLI is ready and optionally toggle the stop-time review gate";

function resolvePluginDataDir() {
  if (process.env.CODEX_COMPANION_DATA_DIR) {
    return process.env.CODEX_COMPANION_DATA_DIR;
  }
  if (process.env.CLAUDE_PLUGIN_DATA) {
    return process.env.CLAUDE_PLUGIN_DATA;
  }
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(base, "opencode", "codex-plugin");
}

function companionEnv(sessionId) {
  return {
    ...process.env,
    ...(sessionId ? { CODEX_COMPANION_SESSION_ID: sessionId } : {}),
    CODEX_COMPANION_DATA_DIR: resolvePluginDataDir()
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tokenize(raw) {
  const value = String(raw ?? "");
  return value.trim() ? splitRawArgumentString(value) : [];
}

function formatCompanionFailure(result) {
  const detail = String(result?.stderr || result?.stdout || "").trim();
  if (detail) {
    return detail;
  }
  if (result?.timedOut) {
    return "Codex command timed out.";
  }
  return `Codex command failed with exit code ${result?.status ?? 1}.`;
}

function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const cwd = options.cwd ?? process.cwd();
    const child = spawn(command, args, {
      cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: options.shell ?? (process.platform === "win32" ? (process.env.SHELL || true) : false),
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timer = null;

    const cleanupSignal = () => {
      options.signal?.removeEventListener("abort", onAbort);
    };

    const settle = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      cleanupSignal();
      resolve(value);
    };

    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      cleanupSignal();
      reject(error);
    };

    const onAbort = () => {
      try {
        terminateProcessTree(child.pid);
      } catch {
        // Best-effort abort.
      }
      fail(new Error("Codex command aborted."));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      settle({
        status: 1,
        stdout,
        stderr: stderr || error.message,
        error,
        timedOut
      });
    });
    child.on("close", (code, signal) => {
      settle({
        status: code ?? (signal ? 1 : 0),
        stdout,
        stderr,
        signal,
        timedOut
      });
    });

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          terminateProcessTree(child.pid);
        } catch {
          // Best-effort timeout cleanup.
        }
      }, options.timeoutMs);
      timer.unref?.();
    }
  });
}

function runCompanion(args, options = {}) {
  return runProcess(NODE_BINARY, [COMPANION_SCRIPT, ...args], {
    ...options,
    env: companionEnv(options.sessionId)
  });
}

function spawnDetachedCompanion(args, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const child = spawn(NODE_BINARY, [COMPANION_SCRIPT, ...args], {
    cwd,
    env: companionEnv(options.sessionId),
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.on("error", (error) => {
    console.warn(
      `[codex] failed to start background Codex process: ${error instanceof Error ? error.message : String(error)}`
    );
  });
  child.unref();
  return child;
}

async function resolveSessionInfo(ctx, sessionID) {
  try {
    const session = await ctx.session?.get?.({ sessionID });
    return session?.data ?? session ?? null;
  } catch {
    return null;
  }
}

async function resolveSessionCwd(ctx, sessionID) {
  const session = await resolveSessionInfo(ctx, sessionID);
  return session?.location?.directory ?? ctx.location?.directory ?? process.cwd();
}

async function askUserChoice(ctx, options) {
  const formApi = ctx.session?.form;
  if (!formApi?.create || !formApi?.get) {
    return null;
  }

  let form;
  try {
    form = await formApi.create({
      sessionID: options.sessionID,
      title: options.title,
      fields: [
        {
          key: "choice",
          type: "string",
          title: options.question,
          required: true,
          options: options.options.map((option) => ({
            value: option.value,
            label: option.label,
            ...(option.description ? { description: option.description } : {})
          })),
          custom: true
        }
      ]
    });
  } catch {
    return null;
  }

  const deadline = Date.now() + FORM_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    let detail;
    try {
      detail = await formApi.get({ sessionID: options.sessionID, formID: form.id });
    } catch {
      return null;
    }
    const state = detail?.state ?? detail?.data?.state;
    if (state?.status === "answered") {
      const answer = state.answer?.choice;
      return Array.isArray(answer) ? answer[0] ?? null : answer ?? null;
    }
    if (state?.status === "cancelled") {
      return null;
    }
    await sleep(FORM_POLL_INTERVAL_MS);
  }

  try {
    await formApi.cancel?.({ sessionID: options.sessionID, formID: form.id, message: "Timed out waiting for an answer." });
  } catch {
    // Ignore cleanup failures.
  }
  return null;
}

async function askUserText(ctx, options) {
  const formApi = ctx.session?.form;
  if (!formApi?.create || !formApi?.get) {
    return null;
  }

  let form;
  try {
    form = await formApi.create({
      sessionID: options.sessionID,
      title: options.title,
      fields: [
        {
          key: "text",
          type: "string",
          title: options.question,
          required: true,
          custom: true
        }
      ]
    });
  } catch {
    return null;
  }

  const deadline = Date.now() + FORM_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    let detail;
    try {
      detail = await formApi.get({ sessionID: options.sessionID, formID: form.id });
    } catch {
      return null;
    }
    const state = detail?.state ?? detail?.data?.state;
    if (state?.status === "answered") {
      const answer = state.answer?.text;
      return Array.isArray(answer) ? answer[0] ?? null : answer ?? null;
    }
    if (state?.status === "cancelled") {
      return null;
    }
    await sleep(FORM_POLL_INTERVAL_MS);
  }

  try {
    await formApi.cancel?.({ sessionID: options.sessionID, formID: form.id, message: "Timed out waiting for an answer." });
  } catch {
    // Ignore cleanup failures.
  }
  return null;
}

async function presentCommandOutput(ctx, input, output, instruction) {
  const text = instruction ? `${instruction}\n\n${output}` : output;
  await ctx.session.prompt({
    ...input.prompt,
    sessionID: input.sessionID,
    text,
    delivery: input.delivery
  });
}

async function presentCommandError(ctx, input, message) {
  await presentCommandOutput(
    ctx,
    input,
    message,
    "The Codex command failed. Tell the user the failure and show the error exactly:"
  );
}

function estimateReviewIsTiny(cwd, tokens) {
  try {
    const { options } = parseArgs(tokens, {
      valueOptions: ["base", "scope"],
      booleanOptions: ["wait", "background", "json"]
    });
    const target = resolveReviewTarget(cwd, {
      base: options.base,
      scope: options.scope
    });
    if (target.mode === "working-tree") {
      const state = getWorkingTreeState(cwd);
      const files = new Set([...state.staged, ...state.unstaged, ...state.untracked]);
      return files.size <= 2;
    }
    const result = runCommand("git", ["diff", "--name-only", `${target.baseRef}...HEAD`], {
      cwd,
      shell: false
    });
    const files = result.status === 0 ? result.stdout.trim().split("\n").filter(Boolean) : [];
    return files.length <= 2;
  } catch {
    return false;
  }
}

async function runReviewCore({
  ctx,
  sessionID,
  cwd,
  kind,
  rawArgs,
  tokens = [],
  background,
  allowPrompt = false,
  signal
}) {
  let isBackground = background;
  if (isBackground === undefined) {
    if (allowPrompt) {
      const tiny = estimateReviewIsTiny(cwd, tokens);
      const recommended = tiny ? "wait" : "background";
      const label = kind === "review" ? "Codex review" : "Codex adversarial review";
      const choice = await askUserChoice(ctx, {
        sessionID,
        title: label,
        question: "How should Codex run?",
        options: [
          {
            value: "wait",
            label: `Wait for results${recommended === "wait" ? " (Recommended)" : ""}`
          },
          {
            value: "background",
            label: `Run in background${recommended === "background" ? " (Recommended)" : ""}`
          }
        ]
      });
      isBackground = (choice ?? recommended) === "background";
    } else {
      isBackground = false;
    }
  }

  const args = rawArgs !== undefined ? [kind, rawArgs] : [kind, ...tokens];

  if (isBackground) {
    spawnDetachedCompanion(args, { cwd, sessionId: sessionID });
    return {
      output:
        kind === "review"
          ? "Codex review started in the background. Check `/codex:status` for progress."
          : "Codex adversarial review started in the background. Check `/codex:status` for progress."
    };
  }

  const result = await runCompanion(args, { cwd, sessionId: sessionID, signal });
  if (result.status !== 0) {
    throw new Error(formatCompanionFailure(result));
  }
  return { output: result.stdout };
}

function looksLikeFollowUp(promptText) {
  const text = String(promptText ?? "").trim().toLowerCase();
  if (!text) {
    return false;
  }
  return /^(continue|keep going|resume|apply the top fix|dig deeper)\b/.test(text) ||
    /\b(continue|keep going|resume|dig deeper|apply the top fix)\b/.test(text);
}

function shouldDefaultWrite(promptText) {
  const text = String(promptText ?? "").toLowerCase();
  if (/\b(read[- ]only|no changes|don't edit|do not edit|without edits|no edits)\b/.test(text)) {
    return false;
  }
  if (/\b(review|diagnose|diagnosis|investigate|research|explain|plan|planning|analy[sz]e|why)\b/.test(text)) {
    return false;
  }
  return true;
}

async function runTaskCore({
  ctx,
  sessionID,
  cwd,
  promptText,
  write,
  resumeLast,
  fresh,
  model,
  effort,
  background,
  allowPrompt = false,
  signal
}) {
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }

  let resume = Boolean(resumeLast);
  let isFresh = Boolean(fresh);
  let prompt = String(promptText ?? "").trim();

  if (!resume && !isFresh && allowPrompt) {
    const candidateResult = await runCompanion(["task-resume-candidate", "--json"], {
      cwd,
      sessionId: sessionID,
      signal
    });
    if (candidateResult.status === 0) {
      let candidate = null;
      try {
        candidate = JSON.parse(candidateResult.stdout);
      } catch {
        candidate = null;
      }
      if (candidate?.available) {
        const recommended = looksLikeFollowUp(prompt) ? "continue" : "new";
        const choice = await askUserChoice(ctx, {
          sessionID,
          title: "Codex rescue",
          question: "Continue the current Codex thread or start a new one?",
          options: [
            {
              value: "continue",
              label: `Continue current Codex thread${recommended === "continue" ? " (Recommended)" : ""}`
            },
            {
              value: "new",
              label: `Start a new Codex thread${recommended === "new" ? " (Recommended)" : ""}`
            }
          ]
        });
        const selected = choice ?? recommended;
        if (selected === "continue") {
          resume = true;
        } else {
          isFresh = true;
        }
      }
    }
  }

  if (!prompt && !resume) {
    if (allowPrompt) {
      const answer = await askUserText(ctx, {
        sessionID,
        title: "Codex rescue",
        question: "What should Codex investigate or fix?"
      });
      prompt = String(answer ?? "").trim();
    }
    if (!prompt) {
      return { output: null };
    }
  }

  const useWrite = write === undefined ? shouldDefaultWrite(prompt) : Boolean(write);
  const args = ["task"];
  if (background) {
    args.push("--background");
  }
  if (useWrite) {
    args.push("--write");
  }
  if (resume) {
    args.push("--resume-last");
  }
  if (isFresh) {
    args.push("--fresh");
  }
  if (model) {
    args.push("--model", String(model));
  }
  if (effort) {
    args.push("--effort", String(effort));
  }
  if (prompt) {
    args.push("--", prompt);
  }

  const result = await runCompanion(args, { cwd, sessionId: sessionID, signal });
  if (result.status !== 0) {
    throw new Error(formatCompanionFailure(result));
  }
  return { output: result.stdout };
}

async function runSimpleCore({ subcommand, rawArgs, tokens = [], cwd, sessionID, signal }) {
  const args =
    rawArgs !== undefined
      ? [subcommand, rawArgs]
      : tokens.length > 0
        ? [subcommand, ...tokens]
        : [subcommand];
  const result = await runCompanion(args, { cwd, sessionId: sessionID, signal });
  if (result.status !== 0) {
    throw new Error(formatCompanionFailure(result));
  }
  return { output: result.stdout };
}

async function runTransferCore({
  ctx,
  sessionID,
  cwd,
  rawArgs,
  tokens = [],
  source,
  signal
}) {
  if (source) {
    const args = rawArgs !== undefined ? ["transfer", rawArgs] : ["transfer", "--source", source];
    const result = await runCompanion(args, { cwd, sessionId: sessionID, signal });
    if (result.status !== 0) {
      throw new Error(formatCompanionFailure(result));
    }
    return { output: result.stdout };
  }

  if (rawArgs !== undefined) {
    const { options } = parseArgs(tokens, {
      valueOptions: ["source", "cwd"],
      booleanOptions: ["json"]
    });
    if (options.source) {
      return runSimpleCore({ subcommand: "transfer", rawArgs, cwd, sessionID, signal });
    }
  }

  let messages;
  try {
    messages = await ctx.session.context({ sessionID });
  } catch (error) {
    throw new Error(
      `Could not read the current OpenCode session for transfer: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const list = Array.isArray(messages) ? messages : messages?.data ?? [];
  const sourcePath = writeClaudeSessionFile(list, { cwd, sessionId: sessionID });
  const extra = tokens.filter((token) => token === "--json");
  const result = await runCompanion(["transfer", "--source", sourcePath, ...extra], {
    cwd,
    sessionId: sessionID,
    signal
  });
  if (result.status !== 0) {
    throw new Error(formatCompanionFailure(result));
  }
  return { output: result.stdout };
}

async function runSetupCore({ ctx, sessionID, cwd, tokens = [], allowPrompt = false, signal }) {
  const baseTokens = tokens.filter((token) => token !== "--json");

  const runSetup = async () => {
    const result = await runCompanion(["setup", ...baseTokens, "--json"], {
      cwd,
      sessionId: sessionID,
      signal
    });
    if (result.status !== 0) {
      throw new Error(formatCompanionFailure(result));
    }
    try {
      return JSON.parse(result.stdout);
    } catch (error) {
      throw new Error(
        `Codex setup returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  };

  let payload = await runSetup();
  if (allowPrompt && !payload.codex?.available && payload.npm?.available) {
    const choice = await askUserChoice(ctx, {
      sessionID,
      title: "Codex setup",
      question: "Codex CLI is not installed. Install it now?",
      options: [
        { value: "install", label: "Install Codex (Recommended)" },
        { value: "skip", label: "Skip for now" }
      ]
    });
    if (choice === "install") {
      const install = await runProcess("npm", ["install", "-g", "@openai/codex"], {
        cwd,
        signal
      });
      if (install.status !== 0) {
        throw new Error(formatCompanionFailure(install));
      }
      payload = await runSetup();
      payload.actionsTaken = [
        ...(Array.isArray(payload.actionsTaken) ? payload.actionsTaken : []),
        "Installed Codex with `npm install -g @openai/codex`."
      ];
    }
  }

  return { output: renderSetupReport(payload) };
}

async function runStopReviewTask({ cwd, sessionID, prompt }) {
  const result = await runCompanion(["task", "--json", prompt], {
    cwd,
    sessionId: sessionID,
    timeoutMs: STOP_REVIEW_TIMEOUT_MS
  });
  if (result.timedOut) {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task timed out after 15 minutes. Run /codex:review --wait manually or bypass the gate."
    };
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim();
    return {
      ok: false,
      reason: detail
        ? `The stop-time Codex review task failed: ${detail}`
        : "The stop-time Codex review task failed. Run /codex:review --wait manually or bypass the gate."
    };
  }
  try {
    const payload = JSON.parse(result.stdout);
    return parseStopReviewOutput(payload?.rawOutput);
  } catch {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned invalid JSON. Run /codex:review --wait manually or bypass the gate."
    };
  }
}

async function handleIdleReviewGate(ctx, event) {
  const sessionID = event?.sessionID;
  if (!sessionID) {
    return;
  }

  const sessionInfo = await resolveSessionInfo(ctx, sessionID);
  if (sessionInfo?.parentID) {
    return;
  }

  const cwd = sessionInfo?.location?.directory ?? ctx.location?.directory ?? process.cwd();
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const jobs = sortJobsNewestFirst(
    listJobs(workspaceRoot).filter((job) => job.sessionId === sessionID)
  );
  const runningJob = jobs.find((job) => job.status === "queued" || job.status === "running");
  const runningTaskNote = runningJob
    ? `Codex task ${runningJob.id} is still running. Check /codex:status and use /codex:cancel ${runningJob.id} if you want to stop it before ending the session.`
    : null;

  if (!config.stopReviewGate) {
    if (runningTaskNote) {
      console.warn(`[codex] ${runningTaskNote}`);
    }
    return;
  }

  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    const detail = availability.detail ? ` ${availability.detail}.` : "";
    console.warn(`[codex] Codex is not set up for the review gate.${detail} Run /codex:setup.`);
    if (runningTaskNote) {
      console.warn(`[codex] ${runningTaskNote}`);
    }
    return;
  }

  let lastAssistantMessage = "";
  try {
    const context = await ctx.session.context({ sessionID });
    const messages = Array.isArray(context) ? context : context?.data ?? [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.type !== "assistant") {
        continue;
      }
      const content = Array.isArray(message.content) ? message.content : [];
      const text = content
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
        .trim();
      if (text) {
        lastAssistantMessage = text;
        break;
      }
    }
  } catch {
    // Best-effort context lookup.
  }

  const prompt = buildStopReviewPrompt({ lastAssistantMessage });
  const review = await runStopReviewTask({ cwd, sessionID, prompt });
  if (!review.ok) {
    const reason = runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason;
    if (typeof ctx.session.synthetic === "function") {
      await ctx.session.synthetic({
        sessionID,
        text: reason,
        description: "Codex stop-time review"
      });
    } else {
      await ctx.session.prompt({ sessionID, text: reason });
    }
    return;
  }

  if (runningTaskNote) {
    console.warn(`[codex] ${runningTaskNote}`);
  }
}

function parseSkillFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  let content = raw;
  const frontmatter = {};
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (match) {
    content = raw.slice(match[0].length);
    for (const line of match[1].split(/\r?\n/)) {
      const separator = line.indexOf(":");
      if (separator === -1) {
        continue;
      }
      const key = line.slice(0, separator).trim();
      const value = line.slice(separator + 1).trim();
      if (key) {
        frontmatter[key] = value;
      }
    }
  }
  return { frontmatter, content: content.trim() };
}

function loadSkill(skillId, directoryName) {
  const skillPath = path.join(PLUGIN_ROOT, "skills", directoryName, "SKILL.md");
  const { frontmatter, content } = parseSkillFile(skillPath);
  return {
    id: skillId,
    name: frontmatter.name || skillId,
    description: frontmatter.description || "",
    autoinvoke: true,
    path: skillPath,
    content: content
      .replaceAll("${CODEX_PLUGIN_ROOT}", PLUGIN_ROOT)
      .replaceAll("${CLAUDE_PLUGIN_ROOT}", PLUGIN_ROOT)
  };
}

function buildReviewTokens(input, kind) {
  const tokens = [];
  if (input.base) {
    tokens.push("--base", String(input.base));
  }
  if (input.scope) {
    tokens.push("--scope", String(input.scope));
  }
  if (kind === "adversarial-review" && input.focus) {
    tokens.push("--", String(input.focus));
  }
  return tokens;
}

export default Plugin.define({
  id: "codex",
  async setup(ctx) {
    const agentSystem = fs
      .readFileSync(path.join(PLUGIN_ROOT, "prompts", "codex-rescue.md"), "utf8")
      .trim();

    await ctx.agent.transform((editor) => {
      editor.update("codex-rescue", (agent) => {
        agent.name = "Codex Rescue";
        agent.description =
          "Proactively use when OpenCode is stuck, wants a second implementation or diagnosis pass, needs a deeper root-cause investigation, or should hand a substantial coding task to Codex through the shared runtime";
        agent.mode = "subagent";
        agent.system = agentSystem;
      });
    });

    await ctx.skill.transform((editor) => {
      for (const [skillId, directoryName] of [
        ["codex-cli-runtime", "codex-cli-runtime"],
        ["codex-result-handling", "codex-result-handling"],
        ["gpt-5-4-prompting", "gpt-5-4-prompting"]
      ]) {
        editor.add(loadSkill(skillId, directoryName));
      }
    });

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "codex_review",
        description:
          "Run a Codex code review against the current repository's local git state. Read-only; use background for large reviews.",
        input: {
          type: "object",
          properties: {
            base: { type: "string", description: "Base branch or ref to compare against" },
            scope: {
              type: "string",
              description: "Review scope: auto, working-tree, or branch"
            },
            background: {
              type: "boolean",
              description: "Start the review as a background job"
            }
          },
          additionalProperties: false
        },
        execute: async (input, context) => {
          const cwd = await resolveSessionCwd(ctx, context.sessionID);
          const tokens = buildReviewTokens(input, "review");
          const result = await runReviewCore({
            ctx,
            sessionID: context.sessionID,
            cwd,
            kind: "review",
            tokens,
            background: Boolean(input.background),
            allowPrompt: false,
            signal: context.signal
          });
          return { content: result.output };
        }
      });

      editor.add({
        name: "codex_adversarial_review",
        description:
          "Run an adversarial Codex review that challenges the implementation approach, design choices, and assumptions.",
        input: {
          type: "object",
          properties: {
            focus: {
              type: "string",
              description: "Optional focus text to steer the adversarial review"
            },
            base: { type: "string", description: "Base branch or ref to compare against" },
            scope: {
              type: "string",
              description: "Review scope: auto, working-tree, or branch"
            },
            background: {
              type: "boolean",
              description: "Start the review as a background job"
            }
          },
          additionalProperties: false
        },
        execute: async (input, context) => {
          const cwd = await resolveSessionCwd(ctx, context.sessionID);
          const tokens = buildReviewTokens(input, "adversarial-review");
          const result = await runReviewCore({
            ctx,
            sessionID: context.sessionID,
            cwd,
            kind: "adversarial-review",
            tokens,
            background: Boolean(input.background),
            allowPrompt: false,
            signal: context.signal
          });
          return { content: result.output };
        }
      });

      editor.add({
        name: "codex_rescue",
        description:
          "Delegate investigation, an explicit fix request, or follow-up work to Codex through the shared task runtime.",
        input: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "The task text to hand to Codex"
            },
            write: {
              type: "boolean",
              description: "Allow Codex to modify files (defaults based on the request)"
            },
            resume: {
              type: "boolean",
              description: "Continue the latest Codex task thread for this session"
            },
            fresh: {
              type: "boolean",
              description: "Force a new Codex task thread"
            },
            model: { type: "string", description: "Optional Codex model" },
            effort: {
              type: "string",
              description: "Optional reasoning effort: none, minimal, low, medium, high, xhigh"
            },
            background: {
              type: "boolean",
              description: "Run the task as a background job"
            }
          },
          required: ["prompt"],
          additionalProperties: false
        },
        execute: async (input, context) => {
          const cwd = await resolveSessionCwd(ctx, context.sessionID);
          const result = await runTaskCore({
            ctx,
            sessionID: context.sessionID,
            cwd,
            promptText: input.prompt,
            write: input.write,
            resumeLast: input.resume,
            fresh: input.fresh,
            model: input.model,
            effort: input.effort,
            background: Boolean(input.background),
            allowPrompt: false,
            signal: context.signal
          });
          return { content: result.output ?? "" };
        }
      });

      editor.add({
        name: "codex_status",
        description:
          "Show active and recent Codex jobs for this repository, including review-gate status.",
        input: {
          type: "object",
          properties: {
            jobId: { type: "string", description: "Optional job ID to inspect" },
            all: { type: "boolean", description: "Include all recent jobs" }
          },
          additionalProperties: false
        },
        execute: async (input, context) => {
          const cwd = await resolveSessionCwd(ctx, context.sessionID);
          const tokens = [];
          if (input.jobId) tokens.push(String(input.jobId));
          if (input.all) tokens.push("--all");
          const result = await runSimpleCore({
            subcommand: "status",
            tokens,
            cwd,
            sessionID: context.sessionID,
            signal: context.signal
          });
          return { content: result.output };
        }
      });

      editor.add({
        name: "codex_result",
        description: "Show the stored final output for a finished Codex job in this repository.",
        input: {
          type: "object",
          properties: {
            jobId: { type: "string", description: "Optional job ID to inspect" }
          },
          additionalProperties: false
        },
        execute: async (input, context) => {
          const cwd = await resolveSessionCwd(ctx, context.sessionID);
          const tokens = input.jobId ? [String(input.jobId)] : [];
          const result = await runSimpleCore({
            subcommand: "result",
            tokens,
            cwd,
            sessionID: context.sessionID,
            signal: context.signal
          });
          return { content: result.output };
        }
      });

      editor.add({
        name: "codex_cancel",
        description: "Cancel an active background Codex job in this repository.",
        input: {
          type: "object",
          properties: {
            jobId: { type: "string", description: "Optional job ID to cancel" }
          },
          additionalProperties: false
        },
        execute: async (input, context) => {
          const cwd = await resolveSessionCwd(ctx, context.sessionID);
          const tokens = input.jobId ? [String(input.jobId)] : [];
          const result = await runSimpleCore({
            subcommand: "cancel",
            tokens,
            cwd,
            sessionID: context.sessionID,
            signal: context.signal
          });
          return { content: result.output };
        }
      });

      editor.add({
        name: "codex_transfer",
        description:
          "Transfer the current OpenCode session into a resumable Codex thread and print a codex resume command.",
        input: {
          type: "object",
          properties: {
            source: {
              type: "string",
              description: "Optional Claude JSONL session file override"
            }
          },
          additionalProperties: false
        },
        execute: async (input, context) => {
          const cwd = await resolveSessionCwd(ctx, context.sessionID);
          const result = await runTransferCore({
            ctx,
            sessionID: context.sessionID,
            cwd,
            tokens: [],
            source: input.source,
            signal: context.signal
          });
          return { content: result.output };
        }
      });

      editor.add({
        name: "codex_setup",
        description:
          "Check whether the local Codex CLI is ready and optionally toggle the stop-time review gate.",
        input: {
          type: "object",
          properties: {
            enableReviewGate: { type: "boolean", description: "Enable the stop-time review gate" },
            disableReviewGate: { type: "boolean", description: "Disable the stop-time review gate" }
          },
          additionalProperties: false
        },
        execute: async (input, context) => {
          if (input.enableReviewGate && input.disableReviewGate) {
            throw new Error("Choose either enableReviewGate or disableReviewGate.");
          }
          const cwd = await resolveSessionCwd(ctx, context.sessionID);
          const tokens = [];
          if (input.enableReviewGate) tokens.push("--enable-review-gate");
          if (input.disableReviewGate) tokens.push("--disable-review-gate");
          const result = await runSetupCore({
            ctx,
            sessionID: context.sessionID,
            cwd,
            tokens,
            allowPrompt: false,
            signal: context.signal
          });
          return { content: result.output };
        }
      });
    });

    await ctx.command.transform((editor) => {
      editor.add({
        name: "codex:review",
        description: REVIEW_COMMAND_DESCRIPTION,
        execute: async (input) => {
          try {
            const raw = input.prompt.text ?? "";
            const tokens = tokenize(raw);
            const { options } = parseArgs(tokens, {
              valueOptions: ["base", "scope", "model", "cwd"],
              booleanOptions: ["json", "background", "wait"],
              aliasMap: { m: "model" }
            });
            const cwd = await resolveSessionCwd(ctx, input.sessionID);
            const background = options.background ? true : options.wait ? false : undefined;
            const result = await runReviewCore({
              ctx,
              sessionID: input.sessionID,
              cwd,
              kind: "review",
              rawArgs: raw,
              tokens,
              background,
              allowPrompt: true
            });
            await presentCommandOutput(
              ctx,
              input,
              result.output,
              "Return the following Codex review output to the user verbatim, exactly as-is. Do not paraphrase, summarize, add commentary, or fix any issues mentioned in it."
            );
          } catch (error) {
            await presentCommandError(
              ctx,
              input,
              error instanceof Error ? error.message : String(error)
            );
          }
        }
      });

      editor.add({
        name: "codex:adversarial-review",
        description: ADVERSARIAL_REVIEW_DESCRIPTION,
        execute: async (input) => {
          try {
            const raw = input.prompt.text ?? "";
            const tokens = tokenize(raw);
            const { options } = parseArgs(tokens, {
              valueOptions: ["base", "scope", "model", "cwd"],
              booleanOptions: ["json", "background", "wait"],
              aliasMap: { m: "model" }
            });
            const cwd = await resolveSessionCwd(ctx, input.sessionID);
            const background = options.background ? true : options.wait ? false : undefined;
            const result = await runReviewCore({
              ctx,
              sessionID: input.sessionID,
              cwd,
              kind: "adversarial-review",
              rawArgs: raw,
              tokens,
              background,
              allowPrompt: true
            });
            await presentCommandOutput(
              ctx,
              input,
              result.output,
              "Return the following Codex adversarial review output to the user verbatim, exactly as-is. Do not paraphrase, summarize, add commentary, or fix any issues mentioned in it."
            );
          } catch (error) {
            await presentCommandError(
              ctx,
              input,
              error instanceof Error ? error.message : String(error)
            );
          }
        }
      });

      editor.add({
        name: "codex:rescue",
        description: RESCUE_DESCRIPTION,
        execute: async (input) => {
          try {
            const raw = input.prompt.text ?? "";
            const tokens = tokenize(raw);
            const { options, positionals } = parseArgs(tokens, {
              valueOptions: ["model", "effort", "cwd"],
              booleanOptions: [
                "background",
                "wait",
                "resume",
                "resume-last",
                "fresh",
                "write"
              ],
              aliasMap: { m: "model" }
            });
            const baseCwd = await resolveSessionCwd(ctx, input.sessionID);
            const cwd = options.cwd ? path.resolve(baseCwd, options.cwd) : baseCwd;
            const result = await runTaskCore({
              ctx,
              sessionID: input.sessionID,
              cwd,
              promptText: positionals.join(" "),
              write: options.write,
              resumeLast: Boolean(options.resume || options["resume-last"]),
              fresh: Boolean(options.fresh),
              model: options.model,
              effort: options.effort,
              background: Boolean(options.background),
              allowPrompt: true
            });
            if (!result.output) {
              await presentCommandOutput(
                ctx,
                input,
                "What should Codex investigate or fix?",
                "Ask the user:"
              );
              return;
            }
            await presentCommandOutput(
              ctx,
              input,
              result.output,
              "Return the following Codex output to the user verbatim, exactly as-is. Do not paraphrase, summarize, rewrite, or add commentary before or after it."
            );
          } catch (error) {
            await presentCommandError(
              ctx,
              input,
              error instanceof Error ? error.message : String(error)
            );
          }
        }
      });

      editor.add({
        name: "codex:transfer",
        description: TRANSFER_DESCRIPTION,
        execute: async (input) => {
          try {
            const raw = input.prompt.text ?? "";
            const tokens = tokenize(raw);
            const cwd = await resolveSessionCwd(ctx, input.sessionID);
            const result = await runTransferCore({
              ctx,
              sessionID: input.sessionID,
              cwd,
              rawArgs: raw,
              tokens
            });
            await presentCommandOutput(
              ctx,
              input,
              result.output,
              "Present the following Codex transfer output to the user exactly as returned. Preserve the Codex session ID and the codex resume <session-id> command."
            );
          } catch (error) {
            await presentCommandError(
              ctx,
              input,
              error instanceof Error ? error.message : String(error)
            );
          }
        }
      });

      editor.add({
        name: "codex:status",
        description: STATUS_DESCRIPTION,
        execute: async (input) => {
          try {
            const raw = input.prompt.text ?? "";
            const cwd = await resolveSessionCwd(ctx, input.sessionID);
            const result = await runSimpleCore({
              subcommand: "status",
              rawArgs: raw,
              cwd,
              sessionID: input.sessionID
            });
            await presentCommandOutput(
              ctx,
              input,
              result.output,
              "Present the following Codex status output to the user. Keep it compact, preserve job IDs, kinds, statuses, phases, elapsed/duration, summaries, and follow-up commands, and do not add extra prose outside the table when listing jobs."
            );
          } catch (error) {
            await presentCommandError(
              ctx,
              input,
              error instanceof Error ? error.message : String(error)
            );
          }
        }
      });

      editor.add({
        name: "codex:result",
        description: RESULT_DESCRIPTION,
        execute: async (input) => {
          try {
            const raw = input.prompt.text ?? "";
            const cwd = await resolveSessionCwd(ctx, input.sessionID);
            const result = await runSimpleCore({
              subcommand: "result",
              rawArgs: raw,
              cwd,
              sessionID: input.sessionID
            });
            await presentCommandOutput(
              ctx,
              input,
              result.output,
              "Present the following Codex result output to the user verbatim. Do not summarize or condense it. Preserve all details including job ID, status, verdict, summary, findings, details, artifacts, file paths, line numbers, errors, and follow-up commands."
            );
          } catch (error) {
            await presentCommandError(
              ctx,
              input,
              error instanceof Error ? error.message : String(error)
            );
          }
        }
      });

      editor.add({
        name: "codex:cancel",
        description: CANCEL_DESCRIPTION,
        execute: async (input) => {
          try {
            const raw = input.prompt.text ?? "";
            const cwd = await resolveSessionCwd(ctx, input.sessionID);
            const result = await runSimpleCore({
              subcommand: "cancel",
              rawArgs: raw,
              cwd,
              sessionID: input.sessionID
            });
            await presentCommandOutput(
              ctx,
              input,
              result.output,
              "Present the following Codex cancellation output to the user."
            );
          } catch (error) {
            await presentCommandError(
              ctx,
              input,
              error instanceof Error ? error.message : String(error)
            );
          }
        }
      });

      editor.add({
        name: "codex:setup",
        description: SETUP_DESCRIPTION,
        execute: async (input) => {
          try {
            const raw = input.prompt.text ?? "";
            const tokens = tokenize(raw);
            const cwd = await resolveSessionCwd(ctx, input.sessionID);
            const result = await runSetupCore({
              ctx,
              sessionID: input.sessionID,
              cwd,
              tokens,
              allowPrompt: true
            });
            await presentCommandOutput(
              ctx,
              input,
              result.output,
              "Present the following Codex setup output to the user. If Codex is installed but not authenticated, preserve the guidance to run `codex login`."
            );
          } catch (error) {
            await presentCommandError(
              ctx,
              input,
              error instanceof Error ? error.message : String(error)
            );
          }
        }
      });
    });

    let idleHookRegistered = false;
    try {
      if (ctx.session?.hook) {
        await ctx.session.hook("experimental.idle", async (event) => {
          await handleIdleReviewGate(ctx, event);
        });
        idleHookRegistered = true;
      }
    } catch (error) {
      console.warn(
        `[codex] failed to register the stop review gate hook: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    const controller = new AbortController();
    if (ctx.event?.subscribe) {
      const eventTypes = idleHookRegistered
        ? ["session.deleted"]
        : ["session.deleted", "session.idle"];
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: eventTypes,
            signal: controller.signal
          })) {
            if (event.type === "session.deleted") {
              const cwd = event.location?.directory ?? ctx.location?.directory ?? process.cwd();
              await endSession(cwd, event.data.sessionID).catch((error) => {
                console.warn(
                  `[codex] failed to clean up session ${event.data.sessionID}: ${error instanceof Error ? error.message : String(error)}`
                );
              });
            } else if (event.type === "session.idle") {
              await handleIdleReviewGate(ctx, {
                sessionID: event.data.sessionID,
                background: []
              }).catch((error) => {
                console.warn(
                  `[codex] stop review gate failed: ${error instanceof Error ? error.message : String(error)}`
                );
              });
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            console.warn(
              `[codex] event subscription failed: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
      })();
    }

    return () => {
      controller.abort();
    };
  }
});
