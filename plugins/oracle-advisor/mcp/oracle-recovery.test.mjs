import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { FollowupError } from "./oracle-followup-core.mjs";
import {
  createRecoveryService,
  parseBrowserTabsOutput,
} from "./oracle-recovery-core.mjs";

const SESSION_ID = "gold-f1-preburn-v4-postcode-2";
const CONVERSATION_URL =
  "https://chatgpt.com/c/6a6a78ed-08fc-83ec-97ea-44c9cd7c9b95";
const STALE_TARGET = "71C00000000000000000000000000001";
const CORRECT_TARGET = "9C471B32D7147961FFD85C276D4FFAF5";

function browserTabsOutput({ correctLast = "POST_CODE: CHANGES_REQUIRED" } = {}) {
  return [
    "Oracle CLI banner",
    "Browser Tabs 127.0.0.1:60365",
    `- ${STALE_TARGET} completed model=Pro turns=2 stop=no send=no`,
    "  title=Consultation Mode Pre Code",
    `  url=${CONVERSATION_URL}`,
    `  session=${SESSION_ID}`,
    "  last=PRE_CODE: REVISE before implementation",
    `- ${CORRECT_TARGET} completed model=Pro turns=3 stop=no send=no`,
    "  title=Consultation Mode Post Code",
    `  url=${CONVERSATION_URL}`,
    `  session=${SESSION_ID}`,
    `  last=${correctLast}`,
    "",
  ].join("\n");
}

async function temporaryWorkspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), "oracle-recovery-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function createBrowserSession(
  root,
  sessionId = SESSION_ID,
  { promptSubmitted } = {},
) {
  const oracleHome = path.join(root, ".oracle-home");
  const sessionDir = path.join(oracleHome, "sessions", sessionId);
  await mkdir(sessionDir, { recursive: true });
  await writeFile(
    path.join(sessionDir, "meta.json"),
    JSON.stringify(
      {
        id: sessionId,
        status: "completed",
        mode: "browser",
        cwd: root,
        createdAt: "2026-08-01T00:00:00.000Z",
        completedAt: "2026-08-01T00:10:00.000Z",
        browser: {
          runtime: {
            tabUrl: CONVERSATION_URL,
            conversationId: "6a6a78ed-08fc-83ec-97ea-44c9cd7c9b95",
            ...(promptSubmitted === undefined ? {} : { promptSubmitted }),
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  return oracleHome;
}

function processResult(stdout) {
  return {
    exitCode: 0,
    terminationSignal: null,
    started: true,
    timedOut: false,
    cancelled: false,
    overflow: false,
    stdout,
    stderr: "",
  };
}

test("parser preserves duplicate URL targets and fingerprints their visible state", () => {
  const candidates = parseBrowserTabsOutput(browserTabsOutput());
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].url, candidates[1].url);
  assert.equal(candidates[0].targetId, STALE_TARGET);
  assert.equal(candidates[1].targetId, CORRECT_TARGET);
  assert.equal(candidates[0].lastAssistantSnippet.startsWith("PRE_CODE"), true);
  assert.equal(candidates[1].lastAssistantSnippet.startsWith("POST_CODE"), true);
  assert.notEqual(candidates[0].fingerprint, candidates[1].fingerprint);
});

test("inspect returns every matching target without choosing by shared URL", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = await createBrowserSession(root);
  const calls = [];
  const service = createRecoveryService({
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
    runOracle: async (request) => {
      calls.push(request);
      return processResult(browserTabsOutput());
    },
  });

  const result = await service.call({
    operation: "inspect",
    sessionId: SESSION_ID,
    workspaceRoot: root,
  });

  assert.equal(result.ok, true);
  assert.equal(result.liveCallMade, false);
  assert.equal(result.externalMessageSent, false);
  assert.equal(result.localSessionMetadataUpdated, false);
  assert.equal(result.ambiguous, true);
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.targetId),
    [STALE_TARGET, CORRECT_TARGET],
  );
  assert.deepEqual(calls[0].args.slice(1), ["status", "--browser-tabs"]);
});

test("harvest rechecks the fingerprint and targets exactly one completed tab", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = await createBrowserSession(root);
  const calls = [];
  const service = createRecoveryService({
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
    runOracle: async (request) => {
      calls.push(request);
      if (request.args.includes("--harvest")) {
        const outputPath =
          request.args[request.args.indexOf("--write-output") + 1];
        await writeFile(outputPath, "Recovered POST_CODE answer\n", "utf8");
        return processResult("Targeted browser harvest completed.");
      }
      return processResult(browserTabsOutput());
    },
  });

  const inspection = await service.call({
    operation: "inspect",
    sessionId: SESSION_ID,
    workspaceRoot: root,
  });
  const selected = inspection.candidates.find(
    (candidate) => candidate.targetId === CORRECT_TARGET,
  );
  const result = await service.call({
    operation: "harvest",
    sessionId: SESSION_ID,
    workspaceRoot: root,
    targetId: selected.targetId,
    candidateFingerprint: selected.fingerprint,
    confirmTargetSelection: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.answer, "Recovered POST_CODE answer\n");
  assert.equal(result.liveCallMade, false);
  assert.equal(result.externalMessageSent, false);
  assert.equal(result.localSessionMetadataUpdated, true);
  const harvestArgs = calls.at(-1).args;
  assert.deepEqual(harvestArgs.slice(1, 5), [
    "session",
    SESSION_ID,
    "--harvest",
    "--browser-tab",
  ]);
  assert.equal(harvestArgs[5], CORRECT_TARGET);
  assert(harvestArgs.includes("--no-recover"));
  assert(harvestArgs.includes("--write-output"));
  assert(!harvestArgs.includes("--prompt"));
  assert(!harvestArgs.includes("--force"));
});

test("harvest fails closed when the selected target changes after inspect", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = await createBrowserSession(root);
  let statusCalls = 0;
  const calls = [];
  const service = createRecoveryService({
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
    runOracle: async (request) => {
      calls.push(request);
      statusCalls += 1;
      return processResult(
        browserTabsOutput({
          correctLast:
            statusCalls === 1
              ? "POST_CODE: CHANGES_REQUIRED"
              : "POST_CODE: answer changed after inspection",
        }),
      );
    },
  });

  const inspection = await service.call({
    operation: "inspect",
    sessionId: SESSION_ID,
    workspaceRoot: root,
  });
  const selected = inspection.candidates.find(
    (candidate) => candidate.targetId === CORRECT_TARGET,
  );

  await assert.rejects(
    service.call({
      operation: "harvest",
      sessionId: SESSION_ID,
      workspaceRoot: root,
      targetId: selected.targetId,
      candidateFingerprint: selected.fingerprint,
      confirmTargetSelection: true,
    }),
    (error) =>
      error instanceof FollowupError && error.code === "TARGET_CHANGED",
  );
  assert.equal(calls.some((call) => call.args.includes("--harvest")), false);
});

test("recovery rejects a session from another workspace", async (t) => {
  const root = await temporaryWorkspace(t);
  const other = await temporaryWorkspace(t);
  const oracleHome = await createBrowserSession(other);
  const service = createRecoveryService({
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
    runOracle: async () => processResult(browserTabsOutput()),
  });

  await assert.rejects(
    service.call({
      operation: "inspect",
      sessionId: SESSION_ID,
      workspaceRoot: root,
    }),
    (error) =>
      error instanceof FollowupError && error.code === "WORKSPACE_MISMATCH",
  );
});

test("recovery rejects promptSubmitted=false because no Oracle turn is pending", async (t) => {
  const root = await temporaryWorkspace(t);
  const oracleHome = await createBrowserSession(root, SESSION_ID, {
    promptSubmitted: false,
  });
  let oracleCalls = 0;
  const service = createRecoveryService({
    env: { ...process.env, ORACLE_HOME_DIR: oracleHome },
    runOracle: async () => {
      oracleCalls += 1;
      return processResult(browserTabsOutput());
    },
  });

  await assert.rejects(
    service.call({
      operation: "inspect",
      sessionId: SESSION_ID,
      workspaceRoot: root,
    }),
    (error) =>
      error instanceof FollowupError &&
      error.code === "BROWSER_PROMPT_NOT_SUBMITTED",
  );
  assert.equal(oracleCalls, 0);
});
