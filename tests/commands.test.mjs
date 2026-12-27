import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");

function createFakeContext({ directory }) {
  const state = {
    commands: new Map(),
    tools: new Map(),
    agents: new Map(),
    skills: new Map(),
    hooks: new Map(),
    prompts: [],
    synthetics: [],
    eventTypes: null
  };

  const ctx = {
    location: { directory },
    options: {},
    agent: {
      async transform(callback) {
        callback({
          update(id, update) {
            const agent = state.agents.get(id) ?? { id };
            update(agent);
            state.agents.set(id, agent);
          }
        });
      }
    },
    skill: {
      async transform(callback) {
        callback({
          add(skill) {
            state.skills.set(skill.id, skill);
          }
        });
      }
    },
    tool: {
      async transform(callback) {
        callback({
          add(tool) {
            state.tools.set(tool.name, tool);
          }
        });
      }
    },
    command: {
      async transform(callback) {
        callback({
          add(command) {
            state.commands.set(command.name, command);
          }
        });
      }
    },
    session: {
      async get() {
        return { location: { directory } };
      },
      async context() {
        return [];
      },
      async hook(name, callback) {
        state.hooks.set(name, callback);
        return { async dispose() {} };
      },
      async prompt(input) {
        state.prompts.push(input);
      },
      async synthetic(input) {
        state.synthetics.push(input);
      }
    },
    event: {
      subscribe(options) {
        state.eventTypes = options?.types ?? null;
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise((resolve) => {
              if (!options?.signal) {
                resolve();
                return;
              }
              if (options.signal.aborted) {
                resolve();
                return;
              }
              options.signal.addEventListener("abort", resolve, { once: true });
            });
          }
        };
      }
    }
  };

  return { ctx, state };
}

async function withFakePluginEnv(binDir, dataDir, fn) {
  const previousPath = process.env.PATH;
  const previousDataDir = process.env.CODEX_COMPANION_DATA_DIR;
  process.env.PATH = buildEnv(binDir).PATH;
  process.env.CODEX_COMPANION_DATA_DIR = dataDir;
  try {
    return await fn();
  } finally {
    process.env.PATH = previousPath;
    if (previousDataDir === undefined) {
      delete process.env.CODEX_COMPANION_DATA_DIR;
    } else {
      process.env.CODEX_COMPANION_DATA_DIR = previousDataDir;
    }
  }
}

test("OpenCode plugin manifest and server entrypoint are present", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
  assert.equal(manifest.type, "module");
  assert.equal(manifest.exports["."], "./server.js");
  assert.match(manifest.dependencies["@opencode/plugin"], /^\^?2\./);

  const module = await import("../plugins/codex/server.js");
  assert.equal(module.default.id, "codex");
  assert.equal(typeof module.default.setup, "function");
});

test("setup registers OpenCode commands, tools, agent, skills, and hooks", async () => {
  const repo = makeTempDir();
  const { ctx, state } = createFakeContext({ directory: repo });
  const module = await import("../plugins/codex/server.js");

  const cleanup = await module.default.setup(ctx);

  assert.deepEqual([...state.commands.keys()].sort(), [
    "codex:adversarial-review",
    "codex:cancel",
    "codex:rescue",
    "codex:result",
    "codex:review",
    "codex:setup",
    "codex:status",
    "codex:transfer"
  ]);

  for (const name of [
    "codex_adversarial_review",
    "codex_cancel",
    "codex_rescue",
    "codex_result",
    "codex_review",
    "codex_setup",
    "codex_status",
    "codex_transfer"
  ]) {
    assert.equal(state.tools.has(name), true, `missing tool ${name}`);
  }

  const agent = state.agents.get("codex-rescue");
  assert.equal(agent.mode, "subagent");
  assert.match(agent.system, /codex_rescue/);
  assert.match(agent.description, /Codex/i);

  assert.deepEqual([...state.skills.keys()].sort(), [
    "codex-cli-runtime",
    "codex-result-handling",
    "gpt-5-4-prompting"
  ]);
  const runtimeSkill = state.skills.get("codex-cli-runtime");
  assert.match(runtimeSkill.content, /OpenCode/);
  assert.equal(runtimeSkill.path, path.join(PLUGIN_ROOT, "skills", "codex-cli-runtime", "SKILL.md"));
  assert.equal(runtimeSkill.content.includes("${CODEX_PLUGIN_ROOT}"), false);

  assert.equal(state.hooks.has("experimental.idle"), true);
  assert.deepEqual(state.eventTypes, ["session.deleted"]);

  assert.equal(typeof cleanup, "function");
  cleanup();
});

test("codex:status runs the companion and presents output to the session", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const dataDir = makeTempDir();
  installFakeCodex(binDir);
  const { ctx, state } = createFakeContext({ directory: repo });
  const module = await import("../plugins/codex/server.js");
  await module.default.setup(ctx);

  await withFakePluginEnv(binDir, dataDir, async () => {
    await state.commands.get("codex:status").execute({
      sessionID: "ses_opencode_test",
      prompt: { text: "" },
      delivery: "steer"
    });
  });

  assert.equal(state.prompts.length, 1);
  assert.match(state.prompts[0].text, /# Codex Status/);
  assert.match(state.prompts[0].text, /No jobs recorded yet/);
  assert.equal(state.prompts[0].sessionID, "ses_opencode_test");
});

test("codex:review --wait runs a tracked review and returns output verbatim", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const dataDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const { ctx, state } = createFakeContext({ directory: repo });
  const module = await import("../plugins/codex/server.js");
  await module.default.setup(ctx);

  await withFakePluginEnv(binDir, dataDir, async () => {
    await state.commands.get("codex:review").execute({
      sessionID: "ses_review_test",
      prompt: { text: "--wait" },
      delivery: "steer"
    });
  });

  assert.equal(state.prompts.length, 1);
  assert.match(state.prompts[0].text, /# Codex Review/);
  assert.match(state.prompts[0].text, /No material issues found/);
  assert.match(state.prompts[0].text, /Do not paraphrase, summarize/i);
});

test("codex:rescue tool forwards write-capable tasks to the companion", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const dataDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  const { ctx, state } = createFakeContext({ directory: repo });
  const module = await import("../plugins/codex/server.js");
  await module.default.setup(ctx);

  const result = await withFakePluginEnv(binDir, dataDir, async () =>
    state.tools.get("codex_rescue").execute(
      {
        prompt: "fix the failing test",
        model: "spark",
        effort: "medium"
      },
      { sessionID: "ses_rescue_test", signal: new AbortController().signal }
    )
  );

  assert.match(result.content, /Handled the requested task/);
  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.match(fakeState.lastTurnStart.prompt, /fix the failing test/);
});

test("setup idle hook runs the review gate and sends a synthetic follow-up when blocked", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const dataDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  await withFakePluginEnv(binDir, dataDir, async () => {
    const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
      cwd: repo,
      env: buildEnv(binDir)
    });
    assert.equal(setup.status, 0, setup.stderr);

    const { ctx, state } = createFakeContext({ directory: repo });
    const module = await import("../plugins/codex/server.js");
    await module.default.setup(ctx);

    const idle = state.hooks.get("experimental.idle");
    await idle({ sessionID: "ses_idle_test", background: [] });

    assert.equal(state.synthetics.length, 1);
    assert.match(state.synthetics[0].text, /Codex stop-time review found issues/i);
    assert.match(state.synthetics[0].text, /Missing empty-state guard/i);
  });
});
