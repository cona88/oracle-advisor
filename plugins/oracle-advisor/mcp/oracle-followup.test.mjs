import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  APPROVAL_TTL_MS,
  FollowupError,
  autoSelectSession,
  buildOracleArgs,
  createFollowupService,
} from "./oracle-followup-core.mjs";

const thisDir = path.dirname(fileURLToPath(import.meta.url));

async function temporaryWorkspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), "oracle-followup-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function successfulRunner(calls = []) {
  return async (request) => {
    calls.push(request);
    const preview = request.args.includes("--dry-run");
    return {
      exitCode: 0,
      terminationSignal: null,
      started: true,
      timedOut: false,
      cancelled: false,
      overflow: false,
      stdout: preview
        ? "Follow-up dry run\nEngine: browser\nModel: inherited"
        : "Session: followup-parent-abcd1234\nVerified answer",
      stderr: "",
    };
  };
}

test("preview creates a single-use token and execute reuses the immutable plan", async (t) => {
  const root = await temporaryWorkspace(t);
  const source = path.join(root, "source.js");
  await writeFile(source, "export const value = 1;\n", "utf8");
  const calls = [];
  const service = createFollowupService({
    runOracle: successfulRunner(calls),
    env: { ...process.env, ORACLE_HOME_DIR: path.join(root, ".oracle-home") },
    createToken: () => "approval-token-123456",
  });

  const preview = await service.call({
    operation: "preview",
    sessionId: "parent-session",
    prompt: "Review the new evidence.",
    workspaceRoot: root,
    files: [source],
    model: "gpt-5.5",
    timeoutSeconds: 600,
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.liveCallMade, false);
  assert.equal(preview.approvalToken, "approval-token-123456");
  assert.equal(service.approvalCount(), 1);

  const live = await service.call({
    operation: "execute",
    approvalToken: preview.approvalToken,
    confirmLive: true,
  });
  assert.equal(live.ok, true);
  assert.equal(live.liveCallMade, true);
  assert.equal(live.parentSessionId, "parent-session");
  assert.equal(live.childSessionId, "followup-parent-abcd1234");
  assert.equal(service.approvalCount(), 0);
  assert.equal(calls.length, 2);
  assert(calls[0].args.includes("summary"));
  assert(calls[1].args.includes("--wait"));
  assert(!calls[1].args.includes("--dry-run"));

  await assert.rejects(
    service.call({
      operation: "execute",
      approvalToken: preview.approvalToken,
      confirmLive: true,
    }),
    (error) =>
      error instanceof FollowupError && error.code === "INVALID_APPROVAL",
  );
});

test("live execution disables pruning and sends an immutable private copy", async (t) => {
  const root = await temporaryWorkspace(t);
  const source = path.join(root, "source.js");
  const approvedText = "export const value = 1;\n";
  await writeFile(source, approvedText, "utf8");
  const calls = [];
  let liveAttachmentPath;
  let liveAttachmentText;
  const runner = async (request) => {
    calls.push(request);
    const preview = request.args.includes("--dry-run");
    assert.equal(
      request.args[request.args.indexOf("--retain-hours") + 1],
      "0",
    );
    if (!preview) {
      liveAttachmentPath =
        request.args[request.args.indexOf("--file") + 1];
      assert.notEqual(path.normalize(liveAttachmentPath), path.normalize(source));
      await writeFile(source, "export const value = 99;\n", "utf8");
      liveAttachmentText = await readFile(liveAttachmentPath, "utf8");
    }
    return {
      exitCode: 0,
      terminationSignal: null,
      started: true,
      timedOut: false,
      cancelled: false,
      overflow: false,
      stdout: preview
        ? "Follow-up dry run\nEngine: api"
        : "Session: followup-parent-abcd1234\nVerified answer",
      stderr: "",
    };
  };
  const service = createFollowupService({
    runOracle: runner,
    env: { ...process.env, ORACLE_HOME_DIR: path.join(root, ".oracle-home") },
    createToken: () => "approval-token-snapshot",
  });

  const preview = await service.call({
    operation: "preview",
    sessionId: "parent-session",
    prompt: "Review the immutable evidence.",
    workspaceRoot: root,
    files: [source],
    model: "gpt-5.5",
  });
  assert.equal(
    path.normalize(calls[0].args[calls[0].args.indexOf("--file") + 1]),
    path.normalize(source),
  );
  const live = await service.call({
    operation: "execute",
    approvalToken: preview.approvalToken,
    confirmLive: true,
  });

  assert.equal(live.ok, true);
  assert.equal(liveAttachmentText, approvedText);
  assert.equal(calls.length, 2);
  await assert.rejects(
    lstat(liveAttachmentPath),
    (error) => error?.code === "ENOENT",
  );
});

test("execute fails closed when an approved file changes", async (t) => {
  const root = await temporaryWorkspace(t);
  const source = path.join(root, "source.js");
  await writeFile(source, "export const value = 1;\n", "utf8");
  const service = createFollowupService({
    runOracle: successfulRunner(),
    env: { ...process.env, ORACLE_HOME_DIR: path.join(root, ".oracle-home") },
    createToken: () => "approval-token-file-change",
  });

  const preview = await service.call({
    operation: "preview",
    sessionId: "parent-session",
    prompt: "Review the new evidence.",
    workspaceRoot: root,
    files: [source],
    model: "gpt-5.5",
  });
  await writeFile(source, "export const value = 2;\n", "utf8");

  await assert.rejects(
    service.call({
      operation: "execute",
      approvalToken: preview.approvalToken,
      confirmLive: true,
    }),
    (error) => error instanceof FollowupError && error.code === "SCOPE_CHANGED",
  );
});

test("execute fails closed when Oracle config changes after preview", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = path.join(root, ".oracle-home");
  await mkdir(oracleHome, { recursive: true });
  await writeFile(
    path.join(oracleHome, "config.json"),
    JSON.stringify({ engine: "api", model: "gpt-5.5" }),
    "utf8",
  );
  const service = createFollowupService({
    runOracle: successfulRunner(),
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
    createToken: () => "approval-token-config-change",
  });

  const preview = await service.call({
    operation: "preview",
    sessionId: "parent-session",
    prompt: "Review the new evidence.",
    workspaceRoot: root,
    model: "gpt-5.5",
  });
  await writeFile(
    path.join(oracleHome, "config.json"),
    JSON.stringify({ engine: "api", model: "gpt-5.6" }),
    "utf8",
  );

  await assert.rejects(
    service.call({
      operation: "execute",
      approvalToken: preview.approvalToken,
      confirmLive: true,
    }),
    (error) => error instanceof FollowupError && error.code === "SCOPE_CHANGED",
  );
});

test("execute fails closed when a project Oracle config appears after preview", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = path.join(root, ".oracle-home");
  const projectConfigDir = path.join(root, ".oracle");
  const service = createFollowupService({
    runOracle: successfulRunner(),
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
    createToken: () => "approval-token-project-config",
  });

  const preview = await service.call({
    operation: "preview",
    sessionId: "parent-session",
    prompt: "Review the new evidence.",
    workspaceRoot: root,
    model: "gpt-5.5",
  });
  assert(
    preview.boundLocalState.oracleConfigFiles.some(
      (entry) =>
        path.normalize(entry.path) ===
          path.normalize(path.join(projectConfigDir, "config.json")) &&
        entry.sha256 === "missing",
    ),
  );
  await mkdir(projectConfigDir, { recursive: true });
  await writeFile(
    path.join(projectConfigDir, "config.json"),
    JSON.stringify({ promptSuffix: "Changed after preview." }),
    "utf8",
  );

  await assert.rejects(
    service.call({
      operation: "execute",
      approvalToken: preview.approvalToken,
      confirmLive: true,
    }),
    (error) => error instanceof FollowupError && error.code === "SCOPE_CHANGED",
  );
});

test("relative Oracle home fails closed", async (t) => {
  const root = await temporaryWorkspace(t);
  const relativeService = createFollowupService({
    runOracle: successfulRunner(),
    env: { ...process.env, ORACLE_HOME_DIR: ".oracle-relative" },
  });
  await assert.rejects(
    relativeService.call({
      operation: "preview",
      sessionId: "parent-session",
      prompt: "Continue.",
      workspaceRoot: root,
      model: "gpt-5.5",
    }),
    (error) =>
      error instanceof FollowupError && error.code === "UNSAFE_ORACLE_HOME",
  );
});

test("symlinked Oracle config directory fails closed", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = path.join(root, ".oracle-home");
  const targetDirectory = path.join(root, "linked-config-target");
  const linkedDirectory = path.join(root, ".oracle");
  await mkdir(targetDirectory, { recursive: true });
  await writeFile(
    path.join(targetDirectory, "config.json"),
    JSON.stringify({ promptSuffix: "linked" }),
    "utf8",
  );
  try {
    await symlink(targetDirectory, linkedDirectory, "junction");
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      t.skip("Creating directory links is not permitted in this profile.");
      return;
    }
    throw error;
  }
  const linkedService = createFollowupService({
    runOracle: successfulRunner(),
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
  });
  await assert.rejects(
    linkedService.call({
      operation: "preview",
      sessionId: "parent-session",
      prompt: "Continue.",
      workspaceRoot: root,
      model: "gpt-5.5",
    }),
    (error) =>
      error instanceof FollowupError && error.code === "UNSAFE_LOCAL_STATE",
  );
});

test("execute rejects a changed API log-fallback response ID", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = path.join(root, ".oracle-home");
  const sessionDir = path.join(
    oracleHome,
    "sessions",
    "log-fallback-parent",
  );
  const modelsDir = path.join(sessionDir, "models");
  const modelLog = path.join(modelsDir, "gpt-5.5.log");
  await mkdir(modelsDir, { recursive: true });
  await writeFile(
    path.join(sessionDir, "meta.json"),
    JSON.stringify({
      id: "log-fallback-parent",
      status: "completed",
      completedAt: "2026-07-23T00:00:00.000Z",
      cwd: root,
      mode: "api",
      model: "gpt-5.5",
      options: {},
    }),
    "utf8",
  );
  await writeFile(
    path.join(modelsDir, "gpt-5.5.json"),
    JSON.stringify({
      model: "gpt-5.5",
      status: "completed",
      log: { path: "models/gpt-5.5.log" },
    }),
    "utf8",
  );
  await writeFile(modelLog, "completed response resp_PARENT111\n", "utf8");
  const calls = [];
  const service = createFollowupService({
    runOracle: successfulRunner(calls),
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
    createToken: () => "approval-token-log-fallback",
  });

  const preview = await service.call({
    operation: "preview",
    sessionId: "log-fallback-parent",
    prompt: "Continue.",
    workspaceRoot: root,
  });
  assert.equal(
    preview.boundLocalState.parentFollowupReference.source,
    "log-fallback",
  );
  await writeFile(modelLog, "completed response resp_PARENT222\n", "utf8");

  await assert.rejects(
    service.call({
      operation: "execute",
      approvalToken: preview.approvalToken,
      confirmLive: true,
    }),
    (error) => error instanceof FollowupError && error.code === "SCOPE_CHANGED",
  );
  assert.equal(calls.length, 1);
});

test("execute rejects a changed model-metadata response ID", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = path.join(root, ".oracle-home");
  const sessionDir = path.join(
    oracleHome,
    "sessions",
    "model-response-parent",
  );
  const modelsDir = path.join(sessionDir, "models");
  const modelJson = path.join(modelsDir, "gpt-5.5.json");
  await mkdir(modelsDir, { recursive: true });
  await writeFile(
    path.join(sessionDir, "meta.json"),
    JSON.stringify({
      id: "model-response-parent",
      status: "completed",
      completedAt: "2026-07-23T00:00:00.000Z",
      cwd: root,
      mode: "api",
      model: "gpt-5.5",
      options: {},
    }),
    "utf8",
  );
  const modelState = (responseId) =>
    JSON.stringify({
      model: "gpt-5.5",
      status: "completed",
      response: { id: responseId },
    });
  await writeFile(modelJson, modelState("resp_PARENT111"), "utf8");
  const calls = [];
  const service = createFollowupService({
    runOracle: successfulRunner(calls),
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
    createToken: () => "approval-token-model-response",
  });

  const preview = await service.call({
    operation: "preview",
    sessionId: "model-response-parent",
    prompt: "Continue.",
    workspaceRoot: root,
  });
  assert.equal(
    preview.boundLocalState.parentFollowupReference.source,
    "model-metadata",
  );
  await writeFile(modelJson, modelState("resp_PARENT222"), "utf8");

  await assert.rejects(
    service.call({
      operation: "execute",
      approvalToken: preview.approvalToken,
      confirmLive: true,
    }),
    (error) => error instanceof FollowupError && error.code === "SCOPE_CHANGED",
  );
  assert.equal(calls.length, 1);
});

test("approval expires and false confirmation never launches", async (t) => {
  const root = await temporaryWorkspace(t);
  let timestamp = 1_000;
  const calls = [];
  const service = createFollowupService({
    runOracle: successfulRunner(calls),
    env: { ...process.env, ORACLE_HOME_DIR: path.join(root, ".oracle-home") },
    now: () => timestamp,
    createToken: () => "approval-token-expiring",
  });
  const preview = await service.call({
    operation: "preview",
    sessionId: "parent-session",
    prompt: "Continue.",
    workspaceRoot: root,
    model: "gpt-5.5",
  });

  await assert.rejects(
    service.call({
      operation: "execute",
      approvalToken: preview.approvalToken,
      confirmLive: false,
    }),
    (error) =>
      error instanceof FollowupError &&
      error.code === "CONFIRMATION_REQUIRED",
  );
  timestamp += APPROVAL_TTL_MS + 1;
  await assert.rejects(
    service.call({
      operation: "execute",
      approvalToken: preview.approvalToken,
      confirmLive: true,
    }),
    (error) =>
      error instanceof FollowupError && error.code === "INVALID_APPROVAL",
  );
  assert.equal(calls.length, 1);
});

test("raw response IDs require a child API model", async (t) => {
  const root = await temporaryWorkspace(t);
  const service = createFollowupService({
    runOracle: successfulRunner(),
    env: { ...process.env, ORACLE_HOME_DIR: path.join(root, ".oracle-home") },
  });
  await assert.rejects(
    service.call({
      operation: "preview",
      sessionId: "resp_ABC123",
      prompt: "Continue.",
      workspaceRoot: root,
    }),
    (error) =>
      error instanceof FollowupError && error.code === "MODEL_REQUIRED",
  );
});

test("multi-model parent requires separate branch and child model", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = path.join(root, ".oracle-home");
  const sessionDir = path.join(oracleHome, "sessions", "panel-parent");
  await mkdir(sessionDir, { recursive: true });
  await writeFile(
    path.join(sessionDir, "meta.json"),
    JSON.stringify({
      id: "panel-parent",
      status: "completed",
      completedAt: "2026-07-23T00:00:00.000Z",
      cwd: root,
      mode: "api",
      models: [
        { model: "gpt-5.5-pro", status: "completed" },
        { model: "gpt-5.5", status: "completed" },
      ],
      options: {},
    }),
    "utf8",
  );
  const calls = [];
  const service = createFollowupService({
    runOracle: successfulRunner(calls),
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
  });

  await assert.rejects(
    service.call({
      operation: "preview",
      sessionId: "panel-parent",
      prompt: "Continue.",
      workspaceRoot: root,
      model: "gpt-5.6",
    }),
    (error) =>
      error instanceof FollowupError &&
      error.code === "FOLLOWUP_MODEL_REQUIRED",
  );
  await assert.rejects(
    service.call({
      operation: "preview",
      sessionId: "panel-parent",
      prompt: "Continue.",
      workspaceRoot: root,
      followupModel: "gpt-5.5-pro",
    }),
    (error) =>
      error instanceof FollowupError && error.code === "MODEL_REQUIRED",
  );

  const preview = await service.call({
    operation: "preview",
    sessionId: "panel-parent",
    prompt: "Continue.",
    workspaceRoot: root,
    followupModel: "gpt-5.5-pro",
    model: "gpt-5.6",
  });
  assert.equal(preview.ok, true);
  const args = calls.at(-1).args;
  assert.equal(args[args.indexOf("--followup-model") + 1], "gpt-5.5-pro");
  assert.equal(args[args.indexOf("--model") + 1], "gpt-5.6");
});

test("automatic selection chooses the newest completed leaf in the exact workspace", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = path.join(root, ".oracle-home");
  const sessions = path.join(oracleHome, "sessions");
  await mkdir(path.join(sessions, "older"), { recursive: true });
  await mkdir(path.join(sessions, "newer"), { recursive: true });
  await mkdir(path.join(sessions, "failed"), { recursive: true });
  await mkdir(path.join(sessions, "not-submitted"), { recursive: true });
  await writeFile(
    path.join(sessions, "older", "meta.json"),
    JSON.stringify({
      id: "older",
      status: "completed",
      completedAt: "2026-07-20T00:00:00.000Z",
      cwd: root,
      mode: "api",
      model: "gpt-5.5",
      options: {},
    }),
  );
  await writeFile(
    path.join(sessions, "newer", "meta.json"),
    JSON.stringify({
      id: "newer",
      status: "completed",
      completedAt: "2026-07-21T00:00:00.000Z",
      cwd: root,
      mode: "api",
      model: "gpt-5.5",
      options: {},
    }),
  );
  await writeFile(
    path.join(sessions, "failed", "meta.json"),
    JSON.stringify({
      id: "failed",
      status: "error",
      completedAt: "2026-07-22T00:00:00.000Z",
      cwd: root,
      mode: "api",
      model: "gpt-5.5",
      options: {},
    }),
  );
  await writeFile(
    path.join(sessions, "not-submitted", "meta.json"),
    JSON.stringify({
      id: "not-submitted",
      status: "completed",
      completedAt: "2026-07-23T00:00:00.000Z",
      cwd: root,
      mode: "browser",
      model: "gpt-5.6-sol",
      browser: { runtime: { promptSubmitted: false } },
      options: {},
    }),
  );

  const selected = await autoSelectSession(root, {
    ...process.env,
    ORACLE_HOME_DIR: oracleHome,
  });
  assert.equal(selected.sessionId, "newer");
  assert.equal(selected.selectedBy, "newest-completed-leaf-in-exact-workspace");
});

test("promptSubmitted=false is a pre-submit failure, not a continuable browser turn", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = path.join(root, ".oracle-home");
  const sessionDir = path.join(oracleHome, "sessions", "pre-submit-failure");
  await mkdir(sessionDir, { recursive: true });
  await writeFile(
    path.join(sessionDir, "meta.json"),
    JSON.stringify({
      id: "pre-submit-failure",
      status: "error",
      completedAt: "2026-08-09T00:00:00.000Z",
      cwd: root,
      mode: "browser",
      model: "gpt-5.6-sol",
      browser: { runtime: { promptSubmitted: false } },
      options: {},
    }),
  );
  let oracleCalls = 0;
  const service = createFollowupService({
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
    runOracle: async () => {
      oracleCalls += 1;
      throw new Error("Oracle must not be called for a pre-submit failure.");
    },
  });

  await assert.rejects(
    service.call({
      operation: "preview",
      sessionId: "pre-submit-failure",
      prompt: "Continue this turn.",
      workspaceRoot: root,
    }),
    (error) =>
      error instanceof FollowupError &&
      error.code === "BROWSER_PROMPT_NOT_SUBMITTED",
  );
  assert.equal(oracleCalls, 0);
});

test("session, path, secret, and shell-like prompt boundaries fail safely", async (t) => {
  const root = await temporaryWorkspace(t);
  const sibling = await mkdtemp(path.join(tmpdir(), "oracle-followup-sibling-"));
  t.after(() => rm(sibling, { recursive: true, force: true }));
  const outside = path.join(sibling, "source.js");
  const secret = path.join(root, ".env.production");
  await writeFile(outside, "outside\n", "utf8");
  await writeFile(secret, "SECRET=x\n", "utf8");
  const service = createFollowupService({
    runOracle: successfulRunner(),
    env: { ...process.env, ORACLE_HOME_DIR: path.join(root, ".oracle-home") },
  });

  await assert.rejects(
    service.call({
      operation: "preview",
      sessionId: "../escape",
      prompt: "Continue.",
      workspaceRoot: root,
      model: "gpt-5.5",
    }),
    (error) =>
      error instanceof FollowupError && error.code === "INVALID_SESSION_ID",
  );
  await assert.rejects(
    service.call({
      operation: "preview",
      sessionId: "parent-session",
      prompt: "Continue.",
      workspaceRoot: root,
      files: [outside],
      model: "gpt-5.5",
    }),
    (error) =>
      error instanceof FollowupError && error.code === "OUTSIDE_WORKSPACE",
  );
  await assert.rejects(
    service.call({
      operation: "preview",
      sessionId: "parent-session",
      prompt: "Continue.",
      workspaceRoot: root,
      files: [secret],
      model: "gpt-5.5",
    }),
    (error) =>
      error instanceof FollowupError && error.code === "SENSITIVE_FILE",
  );

  const prompt = '--not-an-option "& | $() ` remains one argument\nnext line';
  const args = buildOracleArgs(
    {
      sessionId: "parent-session",
      slug: "followup-parent-abcd1234",
      timeoutSeconds: 600,
      files: [],
      prompt,
      model: "gpt-5.5",
    },
    { dryRun: true },
  );
  assert.equal(args[args.indexOf("--prompt") + 1], prompt);
});

test("MCP server initializes and lists follow-up plus recovery tools", async (t) => {
  const server = path.join(thisDir, "oracle-followup.mjs");
  const child = spawn(process.execPath, [server], {
    cwd: thisDir,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(() => child.kill());

  const responses = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    while (buffer.includes("\n")) {
      const index = buffer.indexOf("\n");
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) responses.push(JSON.parse(line));
    }
  });

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {} },
    })}\n`,
  );
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    })}\n`,
  );
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: "logging",
      method: "logging/setLevel",
      params: { level: "warning" },
    })}\n`,
  );
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: "list",
      method: "tools/list",
      params: {},
    })}\n`,
  );

  const deadline = Date.now() + 3_000;
  while (responses.length < 3 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(responses.length, 3);
  assert.equal(responses[0].result.serverInfo.name, "oracle-advisor-followup");
  assert.deepEqual(responses[1].result, {});
  assert.deepEqual(
    responses[2].result.tools.map((tool) => tool.name),
    ["oracle_followup", "oracle_recover"],
  );
  child.stdin.end();
});
