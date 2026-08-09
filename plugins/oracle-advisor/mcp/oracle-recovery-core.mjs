import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  FollowupError,
  ORACLE_PACKAGE,
  SAFE_SESSION_RE,
  browserPromptWasNotSubmitted,
  canonicalWorkspace,
  metadataMatchesWorkspace,
  parentMetadata,
  runOracleProcess,
} from "./oracle-followup-core.mjs";

const INSPECT_FIELDS = new Set([
  "operation",
  "sessionId",
  "workspaceRoot",
  "timeoutSeconds",
]);
const HARVEST_FIELDS = new Set([
  "operation",
  "sessionId",
  "workspaceRoot",
  "targetId",
  "candidateFingerprint",
  "confirmTargetSelection",
  "timeoutSeconds",
]);
const SAFE_TARGET_RE = /^[A-Za-z0-9_-]{8,128}$/;
const SAFE_FINGERPRINT_RE = /^[a-f0-9]{64}$/;
const MIN_TIMEOUT_SECONDS = 15;
const MAX_TIMEOUT_SECONDS = 300;
const MAX_HARVEST_BYTES = 512 * 1024;
const RECOVERY_TEMP_PREFIX = "oracle-advisor-recovery-";

export const ORACLE_RECOVER_TOOL = {
  name: "oracle_recover",
  title: "Recover an Oracle browser result",
  description:
    "Recover a completed Oracle browser answer when duplicate ChatGPT tabs share one URL or a saved session harvested stale content. " +
    "Call operation=inspect first to rediscover every live CDP target linked to the saved browser session. " +
    "Compare state, model, turn count, and last-answer snippet; never infer the correct tab from URL alone. " +
    "Then call operation=harvest with the exact targetId and candidateFingerprint from that inspection. " +
    "Harvest sends no prompt and makes no model call, but it updates the saved Oracle session's local harvest metadata.",
  inputSchema: {
    type: "object",
    oneOf: [
      {
        title: "Inspect matching live browser targets",
        additionalProperties: false,
        properties: {
          operation: { type: "string", const: "inspect" },
          sessionId: {
            type: "string",
            description: "Exact saved Oracle browser-session slug.",
          },
          workspaceRoot: {
            type: "string",
            description:
              "Absolute workspace root. The saved session must be bound to this exact workspace.",
          },
          timeoutSeconds: {
            type: "integer",
            minimum: MIN_TIMEOUT_SECONDS,
            maximum: MAX_TIMEOUT_SECONDS,
            default: 120,
          },
        },
        required: ["operation", "sessionId", "workspaceRoot"],
      },
      {
        title: "Harvest one explicitly inspected target",
        additionalProperties: false,
        properties: {
          operation: { type: "string", const: "harvest" },
          sessionId: {
            type: "string",
            description: "Exact saved Oracle browser-session slug.",
          },
          workspaceRoot: {
            type: "string",
            description:
              "Absolute workspace root. The saved session must be bound to this exact workspace.",
          },
          targetId: {
            type: "string",
            description:
              "Ephemeral Chrome target ID returned by the immediately preceding inspect operation.",
          },
          candidateFingerprint: {
            type: "string",
            description:
              "SHA-256 fingerprint returned for that target by the immediately preceding inspect operation.",
          },
          confirmTargetSelection: {
            type: "boolean",
            const: true,
            description:
              "Confirms that the caller selected this target from inspected content/state rather than URL alone.",
          },
          timeoutSeconds: {
            type: "integer",
            minimum: MIN_TIMEOUT_SECONDS,
            maximum: MAX_TIMEOUT_SECONDS,
            default: 120,
          },
        },
        required: [
          "operation",
          "sessionId",
          "workspaceRoot",
          "targetId",
          "candidateFingerprint",
          "confirmTargetSelection",
        ],
      },
    ],
  },
  annotations: {
    title: "Recover Oracle browser result",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

function assertPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new FollowupError("INVALID_INPUT", "Tool arguments must be an object.");
  }
}

function rejectUnknownFields(input, allowed) {
  const unknown = Object.keys(input).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new FollowupError(
      "UNKNOWN_FIELDS",
      `Unknown field(s): ${unknown.join(", ")}.`,
    );
  }
}

function requiredString(value, field, maxLength = 4_096) {
  if (typeof value !== "string") {
    throw new FollowupError("INVALID_INPUT", `${field} must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new FollowupError(
      "INVALID_INPUT",
      `${field} must contain 1-${maxLength} non-whitespace characters.`,
    );
  }
  return trimmed;
}

function timeoutSeconds(value) {
  if (value === undefined) return 120;
  if (
    !Number.isInteger(value) ||
    value < MIN_TIMEOUT_SECONDS ||
    value > MAX_TIMEOUT_SECONDS
  ) {
    throw new FollowupError(
      "INVALID_INPUT",
      `timeoutSeconds must be an integer from ${MIN_TIMEOUT_SECONDS} to ${MAX_TIMEOUT_SECONDS}.`,
    );
  }
  return value;
}

function conversationIdFromUrl(value) {
  const match = String(value ?? "").match(
    /^https:\/\/(?:chatgpt\.com|chat\.openai\.com)\/c\/([^/?#]+)/iu,
  );
  return match?.[1]?.toLowerCase();
}

function candidateFingerprint(candidate) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        host: candidate.host,
        port: candidate.port,
        targetId: candidate.targetId,
        state: candidate.state,
        model: candidate.model,
        turns: candidate.turns,
        stopExists: candidate.stopExists,
        sendExists: candidate.sendExists,
        title: candidate.title,
        url: candidate.url,
        linkedSessionId: candidate.linkedSessionId,
        lastAssistantSnippet: candidate.lastAssistantSnippet,
      }),
    )
    .digest("hex");
}

export function parseBrowserTabsOutput(output) {
  const candidates = [];
  let endpoint;
  let current;

  for (const rawLine of String(output ?? "").split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    const endpointMatch = line.match(/^Browser Tabs (.+):(\d+)$/u);
    if (endpointMatch) {
      endpoint = {
        host: endpointMatch[1],
        port: Number(endpointMatch[2]),
      };
      current = undefined;
      continue;
    }

    const targetMatch = line.match(
      /^- (\S+) (\S+) model=(.*?) turns=(\d+) stop=(yes|no) send=(yes|no)$/u,
    );
    if (targetMatch && endpoint) {
      current = {
        host: endpoint.host,
        port: endpoint.port,
        targetId: targetMatch[1],
        state: targetMatch[2],
        model: targetMatch[3],
        turns: Number(targetMatch[4]),
        stopExists: targetMatch[5] === "yes",
        sendExists: targetMatch[6] === "yes",
        title: "",
        url: "",
        linkedSessionId: undefined,
        lastAssistantSnippet: "",
      };
      candidates.push(current);
      continue;
    }

    const detailMatch = line.match(/^\s{2}(title|url|session|last)=(.*)$/u);
    if (!detailMatch || !current) continue;
    if (detailMatch[1] === "title") current.title = detailMatch[2];
    if (detailMatch[1] === "url") current.url = detailMatch[2];
    if (detailMatch[1] === "session") current.linkedSessionId = detailMatch[2];
    if (detailMatch[1] === "last") current.lastAssistantSnippet = detailMatch[2];
  }

  return candidates.map((candidate) => ({
    ...candidate,
    fingerprint: candidateFingerprint(candidate),
  }));
}

function savedConversationRefs(meta) {
  const browser = meta?.browser ?? {};
  const urls = [
    browser.harvest?.url,
    browser.runtime?.tabUrl,
    browser.runtime?.url,
    browser.conversationUrl,
  ]
    .filter((value) => typeof value === "string" && value.length > 0)
    .map((value) => value.trim());
  const ids = new Set(urls.map(conversationIdFromUrl).filter(Boolean));
  const storedId = browser.harvest?.conversationId ?? browser.runtime?.conversationId;
  if (typeof storedId === "string" && storedId.trim()) {
    ids.add(storedId.trim().toLowerCase());
  }
  return { urls: new Set(urls), ids };
}

function matchesSession(candidate, sessionId, refs) {
  if (candidate.linkedSessionId === sessionId) return true;
  if (refs.urls.has(candidate.url)) return true;
  const conversationId = conversationIdFromUrl(candidate.url);
  return Boolean(conversationId && refs.ids.has(conversationId));
}

async function recoveryContext(input, env) {
  const sessionId = requiredString(input.sessionId, "sessionId", 200);
  if (!SAFE_SESSION_RE.test(sessionId) || sessionId.startsWith("resp_")) {
    throw new FollowupError(
      "UNSAFE_SESSION_ID",
      "Browser recovery requires an exact saved Oracle session slug.",
    );
  }
  const workspaceRoot = await canonicalWorkspace(input.workspaceRoot);
  const parent = await parentMetadata(sessionId, env);
  if (!parent.meta || parent.meta.id !== sessionId) {
    throw new FollowupError(
      "SESSION_NOT_FOUND",
      `Saved Oracle session was not found: ${sessionId}.`,
    );
  }
  if (!metadataMatchesWorkspace(parent.meta, workspaceRoot)) {
    throw new FollowupError(
      "WORKSPACE_MISMATCH",
      "The saved Oracle session is not bound to this exact workspaceRoot.",
    );
  }
  if (browserPromptWasNotSubmitted(parent.meta)) {
    throw new FollowupError(
      "BROWSER_PROMPT_NOT_SUBMITTED",
      "This browser session stopped before ChatGPT received a prompt. There is no pending Oracle answer to inspect, reattach, or harvest.",
      { sessionId, promptSubmitted: false },
    );
  }
  if (parent.meta.mode !== "browser") {
    throw new FollowupError(
      "NOT_BROWSER_SESSION",
      "Duplicate-tab recovery applies only to saved Oracle browser sessions.",
    );
  }
  return {
    sessionId,
    workspaceRoot,
    meta: parent.meta,
    refs: savedConversationRefs(parent.meta),
  };
}

function processFailure(result, operation) {
  if (result.spawnError) {
    return new FollowupError("SPAWN_FAILED", result.spawnError);
  }
  if (result.cancelled) {
    return new FollowupError(
      "CANCELLED",
      "Oracle browser recovery was cancelled. Rediscover targets before trying again.",
    );
  }
  if (result.timedOut) {
    return new FollowupError(
      "TIMEOUT",
      "Oracle browser recovery timed out. Rediscover targets before trying again.",
    );
  }
  if (result.overflow) {
    return new FollowupError(
      "OUTPUT_LIMIT",
      "Oracle browser recovery output exceeded the safe capture limit.",
    );
  }
  if (result.exitCode !== 0) {
    return new FollowupError(
      operation === "inspect" ? "INSPECTION_FAILED" : "HARVEST_FAILED",
      operation === "inspect"
        ? "Oracle could not inspect live ChatGPT browser targets."
        : "Oracle could not harvest the explicitly selected browser target.",
      {
        exitCode: result.exitCode,
        stderrTail: result.stderr.slice(-8_000),
        stdoutTail: result.stdout.slice(-8_000),
      },
    );
  }
  return undefined;
}

async function inspectMatchingTargets(context, options) {
  const result = await options.runOracle({
    args: [ORACLE_PACKAGE, "status", "--browser-tabs"],
    cwd: context.workspaceRoot,
    env: options.env,
    signal: options.signal,
    timeoutSeconds: options.timeoutSeconds,
    onHeartbeat: options.onHeartbeat,
  });
  const failure = processFailure(result, "inspect");
  if (failure) throw failure;

  return parseBrowserTabsOutput(result.stdout).filter((candidate) =>
    matchesSession(candidate, context.sessionId, context.refs),
  );
}

async function readHarvestOutput(outputPath) {
  let entry;
  try {
    entry = await lstat(outputPath);
  } catch {
    throw new FollowupError(
      "HARVEST_OUTPUT_MISSING",
      "Oracle completed targeted harvest without writing a recoverable answer.",
    );
  }
  if (!entry.isFile() || entry.size > MAX_HARVEST_BYTES) {
    throw new FollowupError(
      "HARVEST_OUTPUT_UNSAFE",
      `Recovered answer must be a regular file no larger than ${MAX_HARVEST_BYTES} bytes.`,
    );
  }
  return readFile(outputPath, "utf8");
}

export function createRecoveryService({
  runOracle = runOracleProcess,
  env = process.env,
} = {}) {
  async function inspect(input, callContext) {
    rejectUnknownFields(input, INSPECT_FIELDS);
    const context = await recoveryContext(input, env);
    const candidates = await inspectMatchingTargets(context, {
      runOracle,
      env,
      signal: callContext.signal,
      timeoutSeconds: timeoutSeconds(input.timeoutSeconds),
      onHeartbeat: callContext.onHeartbeat,
    });
    return {
      ok: true,
      operation: "inspect",
      sessionId: context.sessionId,
      workspaceRoot: context.workspaceRoot,
      liveCallMade: false,
      externalMessageSent: false,
      localSessionMetadataUpdated: false,
      ambiguous: candidates.length > 1,
      candidates,
      nextAction:
        candidates.length === 0
          ? "No matching live target is available. Do not retry Oracle; inspect the saved session and browser endpoint."
          : "Choose by completed state, model, turn count, and lastAssistantSnippet. Never choose by URL alone; then harvest with this targetId and fingerprint.",
    };
  }

  async function harvest(input, callContext) {
    rejectUnknownFields(input, HARVEST_FIELDS);
    if (input.confirmTargetSelection !== true) {
      throw new FollowupError(
        "TARGET_NOT_CONFIRMED",
        "confirmTargetSelection must be true after comparing inspected candidate content and state.",
      );
    }
    const targetId = requiredString(input.targetId, "targetId", 128);
    if (!SAFE_TARGET_RE.test(targetId)) {
      throw new FollowupError(
        "UNSAFE_TARGET_ID",
        "targetId must be an exact ephemeral Chrome target ID from oracle_recover inspect.",
      );
    }
    const expectedFingerprint = requiredString(
      input.candidateFingerprint,
      "candidateFingerprint",
      64,
    ).toLowerCase();
    if (!SAFE_FINGERPRINT_RE.test(expectedFingerprint)) {
      throw new FollowupError(
        "INVALID_FINGERPRINT",
        "candidateFingerprint must be the 64-character SHA-256 value from inspect.",
      );
    }

    const context = await recoveryContext(input, env);
    const timeout = timeoutSeconds(input.timeoutSeconds);
    const candidates = await inspectMatchingTargets(context, {
      runOracle,
      env,
      signal: callContext.signal,
      timeoutSeconds: timeout,
      onHeartbeat: callContext.onHeartbeat,
    });
    const selected = candidates.find((candidate) => candidate.targetId === targetId);
    if (!selected) {
      throw new FollowupError(
        "TARGET_NOT_FOUND",
        "The selected target is no longer a live candidate for this session. Run inspect again.",
        { observedTargetIds: candidates.map((candidate) => candidate.targetId) },
      );
    }
    if (selected.fingerprint !== expectedFingerprint) {
      throw new FollowupError(
        "TARGET_CHANGED",
        "The selected target changed after inspection. Run inspect again and compare the new state/content.",
        { targetId, currentFingerprint: selected.fingerprint },
      );
    }
    if (
      selected.state !== "completed" ||
      selected.stopExists ||
      selected.turns < 1 ||
      !selected.lastAssistantSnippet
    ) {
      throw new FollowupError(
        "TARGET_NOT_READY",
        "Targeted harvest requires a completed tab with at least one visible assistant answer.",
        { selected },
      );
    }

    const temporaryDir = await mkdtemp(path.join(tmpdir(), RECOVERY_TEMP_PREFIX));
    const outputPath = path.join(temporaryDir, "answer.md");
    try {
      const result = await runOracle({
        args: [
          ORACLE_PACKAGE,
          "session",
          context.sessionId,
          "--harvest",
          "--browser-tab",
          targetId,
          "--no-recover",
          "--write-output",
          outputPath,
        ],
        cwd: context.workspaceRoot,
        env,
        signal: callContext.signal,
        timeoutSeconds: timeout,
        onHeartbeat: callContext.onHeartbeat,
      });
      const failure = processFailure(result, "harvest");
      if (failure) throw failure;
      const answer = await readHarvestOutput(outputPath);
      return {
        ok: true,
        operation: "harvest",
        sessionId: context.sessionId,
        targetId,
        candidateFingerprint: expectedFingerprint,
        selectedTarget: selected,
        liveCallMade: false,
        externalMessageSent: false,
        localSessionMetadataUpdated: true,
        answer,
        oracleSummary: result.stdout.slice(-16_000),
        nextAction:
          "Verify this recovered answer against current code/tests. Rediscover targets on every future recurrence; never reuse this targetId.",
      };
    } finally {
      await rm(temporaryDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return {
    async call(input, callContext = {}) {
      assertPlainObject(input);
      if (input.operation === "inspect") return inspect(input, callContext);
      if (input.operation === "harvest") return harvest(input, callContext);
      throw new FollowupError(
        "INVALID_OPERATION",
        "operation must be inspect or harvest.",
      );
    },
  };
}
