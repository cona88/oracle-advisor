import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  ORACLE_PACKAGE,
  ORACLE_RUNTIME_SHA256,
  ORACLE_RUNTIME_VERSION,
  ORACLE_UPSTREAM_COMMIT,
  verifyOraclePackage,
} from "./oracle-runtime.mjs";

const thisDir = path.dirname(fileURLToPath(import.meta.url));

test("Oracle MCP servers retain explicit startup and long-call timeouts", async () => {
  const manifestPath = path.join(thisDir, "..", ".mcp.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const primary = manifest.mcpServers.oracle;
  const followup = manifest.mcpServers["oracle-followup"];

  assert.equal(primary.command, "node");
  assert.deepEqual(primary.args, ["./mcp/oracle-mcp-launcher.mjs"]);
  assert.equal(primary.cwd, ".");
  assert.equal(primary.startup_timeout_sec, 300);
  assert.equal(primary.tool_timeout_sec, 7200);
  assert.equal(followup.startup_timeout_sec, 30);
  assert.equal(followup.tool_timeout_sec, 7200);
});

test("vendored Oracle runtime is bound to the reviewed upstream commit", async () => {
  const verified = await verifyOraclePackage();
  assert.equal(verified.packagePath, ORACLE_PACKAGE);
  assert.equal(verified.version, ORACLE_RUNTIME_VERSION);
  assert.equal(verified.upstreamCommit, ORACLE_UPSTREAM_COMMIT);
  assert.equal(verified.sha256, ORACLE_RUNTIME_SHA256);
  assert.equal(
    ORACLE_UPSTREAM_COMMIT,
    "573b6c7d87e8d2ea9556f2a9596585975017e1de",
  );
});
