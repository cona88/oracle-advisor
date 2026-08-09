import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const ORACLE_UPSTREAM_COMMIT =
  "573b6c7d87e8d2ea9556f2a9596585975017e1de";
export const ORACLE_RUNTIME_VERSION =
  "0.17.1-oracle-advisor.573b6c7";
export const ORACLE_RUNTIME_TARBALL =
  "steipete-oracle-0.17.1-oracle-advisor.573b6c7.tgz";
export const ORACLE_RUNTIME_SHA256 =
  "e8643380d2987687282abeb26c9d5c63ba55489b8df6e7cd317033af4cac46e0";

export const ORACLE_PACKAGE = fileURLToPath(
  new URL(`../vendor/${ORACLE_RUNTIME_TARBALL}`, import.meta.url),
);

export async function verifyOraclePackage() {
  const entry = await lstat(ORACLE_PACKAGE).catch(() => undefined);
  if (!entry?.isFile() || entry.isSymbolicLink()) {
    throw new Error(
      `Vendored Oracle runtime is missing or unsafe: ${ORACLE_PACKAGE}`,
    );
  }
  const digest = createHash("sha256")
    .update(await readFile(ORACLE_PACKAGE))
    .digest("hex");
  if (digest !== ORACLE_RUNTIME_SHA256) {
    throw new Error(
      `Vendored Oracle runtime checksum mismatch: expected ${ORACLE_RUNTIME_SHA256}, observed ${digest}.`,
    );
  }
  return {
    packagePath: ORACLE_PACKAGE,
    version: ORACLE_RUNTIME_VERSION,
    upstreamCommit: ORACLE_UPSTREAM_COMMIT,
    sha256: digest,
  };
}
