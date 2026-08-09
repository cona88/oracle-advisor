#!/usr/bin/env node

import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";

import { ORACLE_PACKAGE, verifyOraclePackage } from "./oracle-runtime.mjs";

async function resolveNpxInvocation() {
  const candidates = [
    process.env.ORACLE_ADVISOR_NPX_CLI,
    path.join(
      path.dirname(process.execPath),
      "node_modules",
      "npm",
      "bin",
      "npx-cli.js",
    ),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) continue;
    const entry = await lstat(candidate).catch(() => undefined);
    if (entry?.isFile()) {
      return { command: process.execPath, prefixArgs: [candidate] };
    }
  }
  if (process.platform !== "win32") {
    return { command: "npx", prefixArgs: [] };
  }
  throw new Error(
    "Could not locate npm's npx-cli.js. Install Node.js 24+ with npm or set ORACLE_ADVISOR_NPX_CLI to its absolute path.",
  );
}

async function main() {
  await verifyOraclePackage();
  const invocation = await resolveNpxInvocation();
  const child = spawn(
    invocation.command,
    [
      ...invocation.prefixArgs,
      "-y",
      `--package=${ORACLE_PACKAGE}`,
      "oracle-mcp",
    ],
    {
      cwd: process.cwd(),
      env: process.env,
      stdio: "inherit",
      windowsHide: true,
    },
  );

  const forwardSignal = (signal) => {
    if (child.exitCode === null && !child.killed) child.kill(signal);
  };
  process.once("SIGINT", () => forwardSignal("SIGINT"));
  process.once("SIGTERM", () => forwardSignal("SIGTERM"));

  child.once("error", (error) => {
    console.error(`Failed to start the vendored Oracle MCP: ${error.message}`);
    process.exitCode = 1;
  });
  child.once("close", (code, signal) => {
    if (signal) {
      console.error(`Vendored Oracle MCP exited after signal ${signal}.`);
      process.exitCode = 1;
      return;
    }
    process.exitCode = code ?? 1;
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
