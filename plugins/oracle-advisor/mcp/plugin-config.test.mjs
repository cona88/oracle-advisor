import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const thisDir = path.dirname(fileURLToPath(import.meta.url));

test("Oracle MCP servers retain explicit startup and long-call timeouts", async () => {
  const manifestPath = path.join(thisDir, "..", ".mcp.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const primary = manifest.mcpServers.oracle;
  const followup = manifest.mcpServers["oracle-followup"];

  assert.equal(primary.cwd, ".");
  assert.equal(primary.startup_timeout_sec, 120);
  assert.equal(primary.tool_timeout_sec, 7200);
  assert.equal(followup.startup_timeout_sec, 30);
  assert.equal(followup.tool_timeout_sec, 7200);
});
