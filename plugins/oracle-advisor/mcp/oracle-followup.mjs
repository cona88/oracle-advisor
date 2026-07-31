#!/usr/bin/env node

import {
  FollowupError,
  ORACLE_FOLLOWUP_TOOL,
  createFollowupService,
  toolResult,
} from "./oracle-followup-core.mjs";
import {
  ORACLE_RECOVER_TOOL,
  createRecoveryService,
} from "./oracle-recovery-core.mjs";

const SERVER_VERSION = "0.2.1";
const MAX_INPUT_LINE_BYTES = 1024 * 1024;
const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const LOG_LEVELS = [
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
];
const service = createFollowupService();
const recoveryService = createRecoveryService();
const running = new Map();

let inputBuffer = "";
let closingForOversize = false;
let minimumLogLevel = "info";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data = undefined) {
  send({
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data }),
    },
  });
}

function log(level, data, logger = "oracle-followup") {
  if (LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf(minimumLogLevel)) return;
  send({
    jsonrpc: "2.0",
    method: "notifications/message",
    params: { level, logger, data },
  });
}

function heartbeat(id, progressToken, progress) {
  log("info", `Oracle follow-up request ${String(id)} is still running.`);
  if (progressToken !== undefined) {
    send({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: {
        progressToken,
        progress,
        message: "Oracle follow-up is still running.",
      },
    });
  }
}

async function handleRequest(message) {
  const id = message.id;
  const method = message.method;

  if (method === "initialize") {
    const requestedVersion = message.params?.protocolVersion;
    sendResult(id, {
      protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0],
      capabilities: {
        tools: { listChanged: false },
        logging: {},
      },
      serverInfo: {
        name: "oracle-advisor-followup",
        version: SERVER_VERSION,
      },
      instructions:
        "Call oracle_followup with operation=preview first. " +
        "Only after the user approves that preview, call operation=execute with the single-use token. " +
        "If a browser session returns stale or unexpected content, call oracle_recover operation=inspect, compare every matching target, then harvest one exact unchanged target.",
    });
    return;
  }

  if (method === "logging/setLevel") {
    const level = message.params?.level;
    if (!LOG_LEVELS.includes(level)) {
      sendError(id, -32602, "Unsupported logging level.");
      return;
    }
    minimumLogLevel = level;
    sendResult(id, {});
    return;
  }

  if (method === "ping") {
    sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    sendResult(id, { tools: [ORACLE_FOLLOWUP_TOOL, ORACLE_RECOVER_TOOL] });
    return;
  }

  if (method === "tools/call") {
    const toolName = message.params?.name;
    if (
      toolName !== ORACLE_FOLLOWUP_TOOL.name &&
      toolName !== ORACLE_RECOVER_TOOL.name
    ) {
      sendError(id, -32602, `Unknown tool: ${message.params?.name ?? ""}`);
      return;
    }
    const controller = new AbortController();
    let progress = 0;
    running.set(String(id), controller);
    try {
      const selectedService =
        toolName === ORACLE_RECOVER_TOOL.name ? recoveryService : service;
      const result = await selectedService.call(message.params?.arguments ?? {}, {
        signal: controller.signal,
        onHeartbeat: () =>
          heartbeat(
            id,
            message.params?._meta?.progressToken,
            ++progress,
          ),
      });
      sendResult(id, toolResult(result));
    } catch (error) {
      const value =
        error instanceof FollowupError
          ? {
              ok: false,
              code: error.code,
              message: error.message,
              details: error.details,
            }
          : {
              ok: false,
              code: "INTERNAL_ERROR",
              message: "Oracle follow-up wrapper failed safely.",
            };
      if (!(error instanceof FollowupError)) {
        process.stderr.write(
          `[oracle-followup] ${error?.stack ?? String(error)}\n`,
        );
      }
      sendResult(id, toolResult(value));
    } finally {
      running.delete(String(id));
    }
    return;
  }

  sendError(id, -32601, `Method not found: ${method}`);
}

function handleNotification(message) {
  if (message.method === "notifications/cancelled") {
    const requestId = message.params?.requestId;
    running.get(String(requestId))?.abort();
  }
}

function handleLine(line) {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    sendError(message?.id ?? null, -32600, "Invalid Request");
    return;
  }
  if (message.id === undefined) {
    handleNotification(message);
    return;
  }
  void handleRequest(message);
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (closingForOversize) return;
  inputBuffer += chunk;
  if (Buffer.byteLength(inputBuffer, "utf8") > MAX_INPUT_LINE_BYTES) {
    closingForOversize = true;
    sendError(null, -32600, "Input line exceeds the safe size limit");
    process.stdin.pause();
    for (const controller of running.values()) controller.abort();
    setTimeout(() => process.exit(1), 25).unref();
    return;
  }
  while (true) {
    const newline = inputBuffer.indexOf("\n");
    if (newline < 0) break;
    const line = inputBuffer.slice(0, newline).replace(/\r$/u, "");
    inputBuffer = inputBuffer.slice(newline + 1);
    handleLine(line);
  }
});

process.stdin.on("end", () => {
  if (inputBuffer.trim()) handleLine(inputBuffer);
  for (const controller of running.values()) controller.abort();
});

process.on("uncaughtException", (error) => {
  process.stderr.write(`[oracle-followup] ${error?.stack ?? String(error)}\n`);
  process.exitCode = 1;
});

process.on("unhandledRejection", (error) => {
  process.stderr.write(`[oracle-followup] ${error?.stack ?? String(error)}\n`);
  process.exitCode = 1;
});
