import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import {
  ORACLE_PACKAGE,
  verifyOraclePackage,
} from "./oracle-runtime.mjs";

export { ORACLE_PACKAGE } from "./oracle-runtime.mjs";
export const APPROVAL_TTL_MS = 20 * 60 * 1000;

const MAX_PROMPT_CHARS = 8_000;
const MAX_FILES = 32;
const MAX_FILE_BYTES = 1 * 1024 * 1024;
const MAX_TOTAL_FILE_BYTES = 10 * 1024 * 1024;
const MAX_SESSION_LOG_BYTES = 32 * 1024 * 1024;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 512 * 1024;
const MIN_TIMEOUT_SECONDS = 60;
const MAX_TIMEOUT_SECONDS = 7_200;
const SNAPSHOT_PREFIX = "oracle-advisor-followup-";

const PREVIEW_FIELDS = new Set([
  "operation",
  "sessionId",
  "prompt",
  "workspaceRoot",
  "files",
  "model",
  "followupModel",
  "slug",
  "timeoutSeconds",
]);

const EXECUTE_FIELDS = new Set([
  "operation",
  "approvalToken",
  "confirmLive",
]);

const ROUTE_ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_DEPLOYMENT",
  "AZURE_OPENAI_API_VERSION",
  "ORACLE_ENGINE",
  "ORACLE_MODEL",
  "ORACLE_HOME_DIR",
  "ORACLE_CONFIG_PATH",
  "ORACLE_REMOTE_HOST",
  "ORACLE_REMOTE_TOKEN",
  "ORACLE_BROWSER_COOKIES_JSON",
  "ORACLE_BROWSER_MANUAL_LOGIN_PROFILE_DIR",
];

const DENIED_PATH_SEGMENTS = new Set([
  ".git",
  ".oracle",
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  "browser-profile",
  "credentials",
  "secrets",
]);

const DENIED_BASENAMES = new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  "credentials.json",
  "cookies.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
]);

const DENIED_EXTENSIONS = new Set([
  ".key",
  ".pem",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".kdbx",
]);

export const SAFE_SESSION_RE =
  /^(?:resp_[A-Za-z0-9]+|[a-z0-9]+(?:-[a-z0-9]+)*)$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SAFE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+){1,7}$/;

export class FollowupError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "FollowupError";
    this.code = code;
    this.details = details;
  }
}

export const ORACLE_FOLLOWUP_TOOL = {
  name: "oracle_followup",
  title: "Continue an Oracle session",
  description:
    "Preview or execute one continuation of a saved steipete/oracle session. " +
    "Use operation=preview first; it performs only Oracle dry-run validation and returns a short-lived approval token. " +
    "After the user approves that exact preview, call operation=execute with only the token and confirmLive=true. " +
    "Execution is external, non-idempotent, can incur provider cost or control the saved ChatGPT browser conversation, and is never retried automatically.",
  inputSchema: {
    type: "object",
    oneOf: [
      {
        title: "Preview a continuation",
        additionalProperties: false,
        properties: {
          operation: {
            type: "string",
            const: "preview",
            description: "Validate and preview only; never contacts the model.",
          },
          sessionId: {
            type: "string",
            description:
              "Optional Oracle session slug or resp_ response ID. If omitted, select the newest completed leaf scoped to workspaceRoot.",
          },
          prompt: {
            type: "string",
            minLength: 1,
            maxLength: MAX_PROMPT_CHARS,
            description: "The new question or evidence for the existing conversation.",
          },
          workspaceRoot: {
            type: "string",
            description:
              "Absolute workspace root used for session auto-selection, subprocess cwd, and file containment.",
          },
          files: {
            type: "array",
            maxItems: MAX_FILES,
            items: { type: "string" },
            description:
              "Optional exact absolute regular-file paths inside workspaceRoot. Globs and directories are rejected.",
          },
          model: {
            type: "string",
            description:
              "Optional child API model. For local API sessions it is derived from the selected parent when omitted. Browser follow-ups inherit the saved browser model.",
          },
          followupModel: {
            type: "string",
            description:
              "Selects the response branch in a multi-model API parent. It is not the child model.",
          },
          slug: {
            type: "string",
            description:
              "Optional non-sensitive child-session slug. A neutral slug is generated when omitted.",
          },
          timeoutSeconds: {
            type: "integer",
            minimum: MIN_TIMEOUT_SECONDS,
            maximum: MAX_TIMEOUT_SECONDS,
            default: 3600,
          },
        },
        required: ["operation", "prompt", "workspaceRoot"],
      },
      {
        title: "Execute an approved continuation",
        additionalProperties: false,
        properties: {
          operation: { type: "string", const: "execute" },
          approvalToken: {
            type: "string",
            minLength: 16,
            description: "Single-use token returned by operation=preview.",
          },
          confirmLive: {
            type: "boolean",
            const: true,
            description:
              "Must be true only after the user approves the exact preview in the current Codex task.",
          },
        },
        required: ["operation", "approvalToken", "confirmLive"],
      },
    ],
  },
  annotations: {
    title: "Continue Oracle session",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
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

function requiredString(value, field, maxLength) {
  if (typeof value !== "string") {
    throw new FollowupError("INVALID_INPUT", `${field} must be a string.`);
  }
  const normalized = value.trim();
  if (!normalized) {
    throw new FollowupError("INVALID_INPUT", `${field} must not be empty.`);
  }
  if (normalized.length > maxLength) {
    throw new FollowupError(
      "INVALID_INPUT",
      `${field} exceeds ${maxLength} characters.`,
    );
  }
  return normalized;
}

function optionalPattern(value, field, pattern, maxLength) {
  if (value === undefined) return undefined;
  const normalized = requiredString(value, field, maxLength);
  if (!pattern.test(normalized)) {
    throw new FollowupError(
      "INVALID_INPUT",
      `${field} contains unsupported characters.`,
    );
  }
  return normalized;
}

function normalizeForComparison(value) {
  const normalized = path.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isPathInside(root, candidate) {
  const comparableRoot = normalizeForComparison(root);
  const comparableCandidate = normalizeForComparison(candidate);
  const relative = path.relative(comparableRoot, comparableCandidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function rejectUnsafeWindowsPath(value, field) {
  if (value.includes("\0") || /[\u0001-\u001f\u007f]/u.test(value)) {
    throw new FollowupError("UNSAFE_PATH", `${field} contains control characters.`);
  }
  if (process.platform === "win32") {
    if (/^(?:\\\\|\/\/|\\\\\?\\|\\\\\.\\)/u.test(value)) {
      throw new FollowupError(
        "UNSAFE_PATH",
        `${field} cannot be a UNC or Windows device path.`,
      );
    }
    const driveStripped = value.replace(/^[A-Za-z]:/, "");
    if (driveStripped.includes(":")) {
      throw new FollowupError(
        "UNSAFE_PATH",
        `${field} cannot use an alternate data stream.`,
      );
    }
  }
}

function rejectSensitivePath(filePath) {
  const segments = path
    .normalize(filePath)
    .split(path.sep)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  const basename = segments.at(-1) ?? "";
  if (segments.some((segment) => DENIED_PATH_SEGMENTS.has(segment))) {
    throw new FollowupError(
      "SENSITIVE_FILE",
      `Refusing sensitive path: ${filePath}`,
    );
  }
  if (
    basename === ".env" ||
    basename.startsWith(".env.") ||
    DENIED_BASENAMES.has(basename) ||
    DENIED_EXTENSIONS.has(path.extname(basename))
  ) {
    throw new FollowupError(
      "SENSITIVE_FILE",
      `Refusing likely credential or secret file: ${filePath}`,
    );
  }
}

async function assertNoLinkedPathComponents(workspaceRoot, requested) {
  const lexical = path.resolve(requested);
  if (!isPathInside(workspaceRoot, lexical)) {
    throw new FollowupError(
      "OUTSIDE_WORKSPACE",
      `File is outside workspaceRoot: ${requested}`,
    );
  }
  const relative = path.relative(workspaceRoot, lexical);
  let current = workspaceRoot;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let entry;
    try {
      entry = await lstat(current);
    } catch {
      throw new FollowupError("FILE_NOT_FOUND", `File not found: ${requested}`);
    }
    if (entry.isSymbolicLink()) {
      throw new FollowupError(
        "UNSAFE_PATH",
        `Symbolic links and junctions are not allowed in file paths: ${requested}`,
      );
    }
  }
}

async function assertNoSymlinkPathComponents(targetPath, label) {
  if (!path.isAbsolute(targetPath)) {
    throw new FollowupError(
      "UNSAFE_LOCAL_STATE",
      `${label} must be an absolute path.`,
    );
  }
  const absolute = path.resolve(targetPath);
  const root = path.parse(absolute).root;
  let current = root;
  const relative = path.relative(root, absolute);
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let entry;
    try {
      entry = await lstat(current);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
      throw error;
    }
    if (entry.isSymbolicLink()) {
      throw new FollowupError(
        "UNSAFE_LOCAL_STATE",
        `${label} cannot traverse a symbolic link or junction: ${current}`,
      );
    }
  }
}

async function sha256File(filePath, maxBytes = Number.POSITIVE_INFINITY) {
  const hash = createHash("sha256");
  let bytes = 0;
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        stream.destroy(
          new FollowupError(
            "FILE_TOO_LARGE",
            `File exceeds ${maxBytes} bytes: ${filePath}`,
          ),
        );
        return;
      }
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return { sha256: hash.digest("hex"), size: bytes };
}

export async function canonicalWorkspace(workspaceRoot) {
  const requested = requiredString(workspaceRoot, "workspaceRoot", 4_096);
  rejectUnsafeWindowsPath(requested, "workspaceRoot");
  if (!path.isAbsolute(requested)) {
    throw new FollowupError(
      "UNSAFE_PATH",
      "workspaceRoot must be an absolute path.",
    );
  }
  let entry;
  try {
    entry = await lstat(requested);
  } catch {
    throw new FollowupError(
      "WORKSPACE_NOT_FOUND",
      `workspaceRoot does not exist: ${requested}`,
    );
  }
  if (!entry.isDirectory()) {
    throw new FollowupError(
      "INVALID_WORKSPACE",
      `workspaceRoot is not a directory: ${requested}`,
    );
  }
  return realpath(requested);
}

async function snapshotFiles(workspaceRoot, values) {
  if (values === undefined) return [];
  if (!Array.isArray(values)) {
    throw new FollowupError("INVALID_INPUT", "files must be an array.");
  }
  if (values.length > MAX_FILES) {
    throw new FollowupError(
      "TOO_MANY_FILES",
      `At most ${MAX_FILES} files can be attached.`,
    );
  }

  const seen = new Set();
  const records = [];
  let totalBytes = 0;

  for (const value of values) {
    const requested = requiredString(value, "files[]", 4_096);
    rejectUnsafeWindowsPath(requested, "files[]");
    if (!path.isAbsolute(requested)) {
      throw new FollowupError(
        "UNSAFE_PATH",
        `Every file must be an absolute path: ${requested}`,
      );
    }
    if (/[*?[\]{}]/u.test(requested)) {
      throw new FollowupError(
        "UNSAFE_PATH",
        `Globs are not allowed: ${requested}`,
      );
    }

    await assertNoLinkedPathComponents(workspaceRoot, requested);
    let entry;
    try {
      entry = await lstat(requested);
    } catch {
      throw new FollowupError("FILE_NOT_FOUND", `File not found: ${requested}`);
    }
    if (entry.isSymbolicLink()) {
      throw new FollowupError(
        "UNSAFE_PATH",
        `Symbolic links and junction targets are not allowed: ${requested}`,
      );
    }
    if (!entry.isFile()) {
      throw new FollowupError(
        "INVALID_FILE",
        `Only regular files are allowed: ${requested}`,
      );
    }

    const canonical = await realpath(requested);
    if (!isPathInside(workspaceRoot, canonical)) {
      throw new FollowupError(
        "OUTSIDE_WORKSPACE",
        `File is outside workspaceRoot: ${requested}`,
      );
    }
    rejectSensitivePath(canonical);

    const key = normalizeForComparison(canonical);
    if (seen.has(key)) continue;
    seen.add(key);

    const digest = await sha256File(canonical, MAX_FILE_BYTES);
    totalBytes += digest.size;
    if (totalBytes > MAX_TOTAL_FILE_BYTES) {
      throw new FollowupError(
        "FILES_TOO_LARGE",
        `Attached files exceed ${MAX_TOTAL_FILE_BYTES} bytes in total.`,
      );
    }
    records.push({ path: canonical, ...digest });
  }
  return records;
}

async function readApprovedFileBytes(record) {
  const handle = await open(record.path, "r");
  try {
    const entry = await handle.stat();
    if (!entry.isFile() || entry.size !== record.size) {
      throw new FollowupError(
        "SCOPE_CHANGED",
        `Approved file size changed before launch: ${record.path}`,
      );
    }
    const bytes = Buffer.alloc(record.size);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (result.bytesRead === 0) {
        throw new FollowupError(
          "SCOPE_CHANGED",
          `Approved file changed while preparing the immutable copy: ${record.path}`,
        );
      }
      offset += result.bytesRead;
    }
    const extra = Buffer.alloc(1);
    const trailing = await handle.read(extra, 0, 1, record.size);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (trailing.bytesRead !== 0 || sha256 !== record.sha256) {
      throw new FollowupError(
        "SCOPE_CHANGED",
        `Approved file content changed before launch: ${record.path}`,
      );
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

function isSafeSnapshotRoot(snapshotRoot) {
  if (!snapshotRoot || !path.isAbsolute(snapshotRoot)) return false;
  const resolved = path.resolve(snapshotRoot);
  const tempRoot = path.resolve(tmpdir());
  return (
    isPathInside(tempRoot, resolved) &&
    normalizeForComparison(path.dirname(resolved)) ===
      normalizeForComparison(tempRoot) &&
    path.basename(resolved).startsWith(SNAPSHOT_PREFIX) &&
    path.basename(resolved).length > SNAPSHOT_PREFIX.length
  );
}

async function cleanupMaterializedAttachments(snapshot) {
  if (!snapshot?.root) return undefined;
  if (!isSafeSnapshotRoot(snapshot.root)) {
    return `Refused unsafe snapshot cleanup target: ${snapshot.root}`;
  }
  for (const file of snapshot.files ?? []) {
    try {
      await chmod(file.path, 0o600);
    } catch {
      // The final guarded recursive removal remains authoritative.
    }
  }
  try {
    await rm(snapshot.root, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 100,
    });
    return undefined;
  } catch (error) {
    return `Temporary attachment snapshot remains at ${snapshot.root}: ${error.message}`;
  }
}

export async function materializeApprovedAttachments(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return { root: undefined, files: [] };
  }
  const snapshotRoot = await mkdtemp(
    path.join(path.resolve(tmpdir()), SNAPSHOT_PREFIX),
  );
  await chmod(snapshotRoot, 0o700);
  const snapshot = { root: snapshotRoot, files: [] };
  try {
    for (const [index, record] of files.entries()) {
      const bytes = await readApprovedFileBytes(record);
      const container = path.join(
        snapshotRoot,
        String(index).padStart(2, "0"),
      );
      await mkdir(container, { recursive: false, mode: 0o700 });
      const destination = path.join(container, path.basename(record.path));
      const output = await open(destination, "wx", 0o600);
      try {
        await output.writeFile(bytes);
        await output.sync();
      } finally {
        await output.close();
      }
      const copied = await sha256File(destination, MAX_FILE_BYTES);
      if (copied.size !== record.size || copied.sha256 !== record.sha256) {
        throw new FollowupError(
          "SNAPSHOT_FAILED",
          `Immutable attachment verification failed: ${record.path}`,
        );
      }
      await chmod(destination, 0o400);
      snapshot.files.push({
        path: destination,
        size: copied.size,
        sha256: copied.sha256,
        approvedPath: record.path,
      });
    }
    return snapshot;
  } catch (error) {
    const cleanupWarning = await cleanupMaterializedAttachments(snapshot);
    if (cleanupWarning && error instanceof FollowupError) {
      error.details = { ...(error.details ?? {}), cleanupWarning };
    }
    throw error;
  }
}

function oracleHome(env) {
  const configured = env.ORACLE_HOME_DIR;
  if (configured !== undefined) {
    if (
      typeof configured !== "string" ||
      configured.length === 0 ||
      !path.isAbsolute(configured)
    ) {
      throw new FollowupError(
        "UNSAFE_ORACLE_HOME",
        "ORACLE_HOME_DIR must be an absolute path so preview and execute resolve the same session store.",
      );
    }
    rejectUnsafeWindowsPath(configured, "ORACLE_HOME_DIR");
    return path.resolve(configured);
  }
  return path.join(homedir(), ".oracle");
}

function sessionsDir(env) {
  return path.join(oracleHome(env), "sessions");
}

async function readBoundedJson(filePath, maxBytes = MAX_FILE_BYTES) {
  let entry;
  try {
    entry = await lstat(filePath);
  } catch {
    return undefined;
  }
  if (!entry.isFile() || entry.size > maxBytes) return undefined;
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function isSessionMetadataRecord(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof value.id === "string" &&
      typeof value.status === "string",
  );
}

function safeModelSlug(model) {
  return model.replace(/[/\\]/gu, "__").replace(/[:*?"<>|]/gu, "_");
}

async function readModelRuns(parentSessionDir) {
  const modelsPath = path.join(parentSessionDir, "models");
  await assertNoSymlinkPathComponents(modelsPath, "Oracle model metadata");
  let entry;
  try {
    entry = await lstat(modelsPath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
    throw error;
  }
  if (!entry.isDirectory()) return [];

  const names = (await readdir(modelsPath))
    .filter((name) => name.endsWith(".json"))
    .sort();
  if (names.length > 128) {
    throw new FollowupError(
      "UNSAFE_LOCAL_STATE",
      "Oracle parent contains too many model metadata records to bind safely.",
    );
  }

  const runs = [];
  for (const name of names) {
    const jsonPath = path.join(modelsPath, name);
    await assertNoSymlinkPathComponents(jsonPath, "Oracle model metadata");
    const parsed = await readBoundedJson(jsonPath);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.model !== "string"
    ) {
      continue;
    }
    const logPathRelative =
      typeof parsed.log?.path === "string"
        ? parsed.log.path
        : path.relative(
            parentSessionDir,
            path.join(modelsPath, `${safeModelSlug(parsed.model)}.log`),
          );
    runs.push({
      ...parsed,
      log: {
        path: logPathRelative,
        bytes: parsed.log?.bytes,
      },
    });
  }
  return runs;
}

export async function parentMetadata(sessionId, env) {
  if (sessionId.startsWith("resp_")) {
    return {
      meta: undefined,
      path: undefined,
      sessionDir: undefined,
      runs: [],
    };
  }
  const parentSessionDir = path.join(sessionsDir(env), sessionId);
  await assertNoSymlinkPathComponents(
    parentSessionDir,
    "Oracle parent session",
  );
  const modernPath = path.join(parentSessionDir, "meta.json");
  const legacyPath = path.join(parentSessionDir, "session.json");
  await assertNoSymlinkPathComponents(modernPath, "Oracle parent metadata");
  await assertNoSymlinkPathComponents(legacyPath, "Oracle parent metadata");
  const modern = await readBoundedJson(modernPath);
  const legacy = isSessionMetadataRecord(modern)
    ? undefined
    : await readBoundedJson(legacyPath);
  const rawMeta = isSessionMetadataRecord(modern)
    ? modern
    : isSessionMetadataRecord(legacy)
      ? legacy
      : undefined;
  const runs = rawMeta ? await readModelRuns(parentSessionDir) : [];
  return {
    meta: rawMeta && runs.length > 0 ? { ...rawMeta, models: runs } : rawMeta,
    path: isSessionMetadataRecord(modern) ? modernPath : legacyPath,
    sessionDir: parentSessionDir,
    runs,
  };
}

function responseIdFromMetadata(meta, followupModel) {
  const rootResponse = meta?.response;
  const rootId = rootResponse?.responseId ?? rootResponse?.id;
  if (typeof rootId === "string" && rootId.startsWith("resp_")) {
    return { source: "root-metadata", responseId: rootId };
  }
  const runs = Array.isArray(meta?.models) ? meta.models : [];
  const chosen = followupModel
    ? runs.find((run) => run?.model === followupModel)
    : runs.length === 1
      ? runs[0]
      : undefined;
  const runId = chosen?.response?.responseId ?? chosen?.response?.id;
  if (typeof runId === "string" && runId.startsWith("resp_")) {
    return { source: "model-metadata", responseId: runId };
  }
  return undefined;
}

async function readBoundedText(filePath, label) {
  await assertNoSymlinkPathComponents(filePath, label);
  let entry;
  try {
    entry = await lstat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return "";
    throw error;
  }
  if (!entry.isFile()) return "";
  if (entry.size > MAX_SESSION_LOG_BYTES) {
    throw new FollowupError(
      "UNSAFE_LOCAL_STATE",
      `${label} exceeds ${MAX_SESSION_LOG_BYTES} bytes and cannot be bound safely.`,
    );
  }
  return readFile(filePath, "utf8");
}

async function effectiveParentLog(parent) {
  const outputPath = path.join(parent.sessionDir, "output.log");
  const runs = parent.runs;
  if (runs.length === 0) {
    return readBoundedText(outputPath, "Oracle parent log");
  }

  const ordered = runs
    .slice()
    .sort((left, right) =>
      left.startedAt && right.startedAt
        ? left.startedAt.localeCompare(right.startedAt)
        : left.model.localeCompare(right.model),
    );
  const sections = [];
  let hasContent = false;
  for (const run of ordered) {
    const rawLogPath =
      typeof run.log?.path === "string"
        ? run.log.path
        : path.join("models", `${safeModelSlug(run.model)}.log`);
    const logPath = path.isAbsolute(rawLogPath)
      ? path.resolve(rawLogPath)
      : path.resolve(parent.sessionDir, rawLogPath);
    if (!isPathInside(parent.sessionDir, logPath)) {
      throw new FollowupError(
        "UNSAFE_LOCAL_STATE",
        `Oracle model log escapes the parent session directory: ${rawLogPath}`,
      );
    }
    const body = await readBoundedText(logPath, "Oracle parent model log");
    if (body.length > 0) hasContent = true;
    sections.push(`=== ${run.model} ===\n${body}`.trimEnd());
  }
  if (!hasContent) {
    return readBoundedText(outputPath, "Oracle parent log");
  }
  return sections.join("\n\n");
}

async function parentFollowupReference(parent, sessionId, followupModel) {
  if (sessionId.startsWith("resp_")) {
    return {
      source: "raw-response-id",
      responseIdSha256: createHash("sha256").update(sessionId).digest("hex"),
    };
  }
  if (parent.meta?.mode === "browser") {
    return { source: "browser-conversation", responseIdSha256: null };
  }
  const fromMetadata = responseIdFromMetadata(parent.meta, followupModel);
  if (fromMetadata) {
    return {
      source: fromMetadata.source,
      responseIdSha256: createHash("sha256")
        .update(fromMetadata.responseId)
        .digest("hex"),
    };
  }
  if (!parent.meta || !parent.sessionDir) {
    return { source: "unresolved", responseIdSha256: null };
  }
  const logText = await effectiveParentLog(parent);
  const matches = logText.match(/resp_[A-Za-z0-9]+/gu) ?? [];
  const last = matches.at(-1);
  return {
    source: last ? "log-fallback" : "unresolved",
    responseIdSha256: last
      ? createHash("sha256").update(last).digest("hex")
      : null,
  };
}

function metadataTimestamp(meta) {
  const value = meta?.completedAt ?? meta?.createdAt;
  const timestamp = Date.parse(value ?? "");
  return Number.isFinite(timestamp) ? timestamp : 0;
}

export function metadataMatchesWorkspace(meta, workspaceRoot) {
  if (typeof meta?.cwd !== "string" || !path.isAbsolute(meta.cwd)) return false;
  return (
    normalizeForComparison(path.resolve(meta.cwd)) ===
    normalizeForComparison(path.resolve(workspaceRoot))
  );
}

export function browserPromptWasNotSubmitted(meta) {
  return (
    meta?.mode === "browser" &&
    meta?.browser?.runtime?.promptSubmitted === false
  );
}

export async function autoSelectSession(workspaceRoot, env = process.env) {
  await assertNoSymlinkPathComponents(
    oracleHome(env),
    "Oracle home directory",
  );
  let entries;
  try {
    entries = await readdir(sessionsDir(env), { withFileTypes: true });
  } catch {
    throw new FollowupError(
      "NO_SESSION_STORE",
      "Oracle session storage is unavailable. Supply sessionId explicitly or create a completed Oracle session first.",
    );
  }

  const all = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_SESSION_RE.test(entry.name)) continue;
    const meta = await readBoundedJson(
      path.join(sessionsDir(env), entry.name, "meta.json"),
    );
    if (!meta || meta.id !== entry.name || !metadataMatchesWorkspace(meta, workspaceRoot)) {
      continue;
    }
    all.push(meta);
  }

  const childParents = new Set(
    all
      .map((meta) => meta?.options?.followupSessionId)
      .filter((value) => typeof value === "string"),
  );
  const candidates = all
    .filter(
      (meta) =>
        meta.status === "completed" &&
        !browserPromptWasNotSubmitted(meta) &&
        !childParents.has(meta.id),
    )
    .sort((a, b) => metadataTimestamp(b) - metadataTimestamp(a));

  if (candidates.length === 0) {
    throw new FollowupError(
      "NO_COMPLETED_SESSION",
      "No completed Oracle leaf session matches this exact workspaceRoot. Supply a sessionId explicitly after inspecting Oracle sessions.",
      {
        workspaceRoot,
        observedStatuses: all.map((meta) => ({
          id: meta.id,
          status: meta.status,
          completedAt: meta.completedAt,
          promptSubmitted: meta.browser?.runtime?.promptSubmitted,
        })),
      },
    );
  }

  const newest = candidates[0];
  if (
    candidates.length > 1 &&
    metadataTimestamp(candidates[1]) === metadataTimestamp(newest)
  ) {
    throw new FollowupError(
      "AMBIGUOUS_SESSION",
      "More than one completed Oracle leaf has the same newest timestamp. Supply sessionId explicitly.",
      {
        candidates: candidates.slice(0, 10).map((meta) => ({
          id: meta.id,
          model: meta.model,
          mode: meta.mode,
          completedAt: meta.completedAt,
          promptPreview: meta.promptPreview,
          promptSubmitted: meta.browser?.runtime?.promptSubmitted,
        })),
      },
    );
  }

  return {
    sessionId: newest.id,
    selectedBy: "newest-completed-leaf-in-exact-workspace",
    candidates: candidates.slice(0, 5).map((meta) => ({
      id: meta.id,
      model: meta.model,
      mode: meta.mode,
      completedAt: meta.completedAt,
      promptPreview: meta.promptPreview,
      promptSubmitted: meta.browser?.runtime?.promptSubmitted,
    })),
  };
}

function parentModelIds(meta) {
  if (!Array.isArray(meta?.models)) return [];
  return [
    ...new Set(
      meta.models
        .map((entry) => entry?.model)
        .filter(
          (value) =>
            typeof value === "string" && SAFE_MODEL_RE.test(value),
        ),
    ),
  ];
}

function deriveApiModel(meta) {
  if (!meta || meta.mode === "browser") return undefined;
  if (parentModelIds(meta).length > 1) return undefined;
  const optionsModel = meta?.options?.effectiveModelId;
  if (typeof optionsModel === "string" && SAFE_MODEL_RE.test(optionsModel)) {
    return optionsModel;
  }
  if (typeof meta.model === "string" && SAFE_MODEL_RE.test(meta.model)) {
    return meta.model;
  }
  return undefined;
}

function neutralSlug(sessionId) {
  const parent = sessionId
    .replace(/^resp_/u, "response-")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .split("-")
    .filter(Boolean)
    .slice(0, 2)
    .join("-");
  const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
  return `followup-${parent || "session"}-${suffix}`.slice(0, 80);
}

function routeEnvironmentFingerprint(env) {
  const values = {};
  const keys = [
    ...new Set([
      ...ROUTE_ENV_KEYS,
      ...Object.keys(env).filter(
        (key) =>
          /^(?:ORACLE_|OPENAI_|AZURE_OPENAI_)/u.test(key) &&
          !key.startsWith("ORACLE_ADVISOR_"),
      ),
    ]),
  ].sort();
  for (const key of keys) {
    const value = env[key];
    values[key] =
      typeof value === "string"
        ? createHash("sha256").update(value).digest("hex")
        : null;
  }
  return createHash("sha256")
    .update(JSON.stringify(values))
    .digest("hex");
}

async function fileStateFingerprint(filePath) {
  if (!filePath) return "not-applicable";
  await assertNoSymlinkPathComponents(filePath, "Oracle local state");
  let entry;
  try {
    entry = await lstat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return "missing";
    throw error;
  }
  if (!entry.isFile()) {
    throw new FollowupError(
      "UNSAFE_LOCAL_STATE",
      `Oracle local state must be a regular file: ${filePath}`,
    );
  }
  return (await sha256File(filePath, MAX_FILE_BYTES)).sha256;
}

function oracleConfigPaths(workspaceRoot, env) {
  const candidates = [path.join(oracleHome(env), "config.json")];
  if (env.ORACLE_CONFIG_PATH !== undefined) {
    if (
      typeof env.ORACLE_CONFIG_PATH !== "string" ||
      env.ORACLE_CONFIG_PATH.length === 0 ||
      !path.isAbsolute(env.ORACLE_CONFIG_PATH)
    ) {
      throw new FollowupError(
        "UNSAFE_ORACLE_CONFIG",
        "ORACLE_CONFIG_PATH must be absolute when set.",
      );
    }
    candidates.push(path.resolve(env.ORACLE_CONFIG_PATH));
  }

  // Oracle merges .oracle/config.json from cwd through every ancestor. Include
  // missing paths too so creating a new project config invalidates approval.
  let current = path.resolve(workspaceRoot);
  const home = normalizeForComparison(path.resolve(homedir()));
  while (true) {
    if (normalizeForComparison(current) === home) break;
    candidates.push(path.join(current, ".oracle", "config.json"));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const seen = new Set();
  return candidates.filter((candidate) => {
    const key = normalizeForComparison(candidate);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function externalStateSnapshot(
  parent,
  sessionId,
  followupModel,
  workspaceRoot,
  env,
) {
  await assertNoSymlinkPathComponents(
    oracleHome(env),
    "Oracle home directory",
  );
  const configFiles = [];
  for (const configPath of oracleConfigPaths(workspaceRoot, env)) {
    configFiles.push({
      path: configPath,
      sha256: await fileStateFingerprint(configPath),
    });
  }
  return {
    oracleConfigFiles: configFiles,
    parentMetadataSha256: await fileStateFingerprint(parent.path),
    parentFollowupReference: await parentFollowupReference(
      parent,
      sessionId,
      followupModel,
    ),
    routeEnvironmentSha256: routeEnvironmentFingerprint(env),
  };
}

function stablePlanHash(plan) {
  const serializable = {
    oraclePackage: ORACLE_PACKAGE,
    sessionId: plan.sessionId,
    promptSha256: createHash("sha256").update(plan.prompt).digest("hex"),
    workspaceRoot: plan.workspaceRoot,
    files: plan.files,
    model: plan.model ?? null,
    followupModel: plan.followupModel ?? null,
    slug: plan.slug,
    timeoutSeconds: plan.timeoutSeconds,
    externalState: plan.externalState,
  };
  return createHash("sha256")
    .update(JSON.stringify(serializable))
    .digest("hex");
}

export function buildOracleArgs(plan, { dryRun }) {
  const args = [
    "-y",
    ORACLE_PACKAGE,
    "--engine",
    "api",
    "--followup",
    plan.sessionId,
    "--slug",
    plan.slug,
    "--timeout",
    `${plan.timeoutSeconds}s`,
    "--retain-hours",
    "0",
    "--no-notify",
  ];
  if (plan.model) args.push("--model", plan.model);
  if (plan.followupModel) {
    args.push("--followup-model", plan.followupModel);
  }
  for (const file of plan.files) {
    args.push("--file", file.path);
  }
  args.push("--prompt", plan.prompt);
  if (dryRun) {
    args.push("--dry-run", "summary");
  } else {
    args.push("--wait");
  }
  return args;
}

async function resolveNpxInvocation(env) {
  const override = env.ORACLE_ADVISOR_NPX_CLI;
  const candidates = [
    override,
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
    try {
      const entry = await lstat(candidate);
      if (entry.isFile()) {
        return { command: process.execPath, prefixArgs: [candidate] };
      }
    } catch {
      // Try the next fixed candidate.
    }
  }
  if (process.platform !== "win32") {
    return { command: "npx", prefixArgs: [] };
  }
  throw new FollowupError(
    "NPX_NOT_FOUND",
    "Could not locate npm's npx-cli.js. Install Node.js 24+ with npm or set ORACLE_ADVISOR_NPX_CLI to its absolute path.",
  );
}

function sanitizeOutput(value) {
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/gu, "[REDACTED_OPENAI_KEY]")
    .replace(
      /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/giu,
      "$1[REDACTED_TOKEN]",
    )
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
}

async function terminateProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const killer = spawn(
        "taskkill",
        ["/PID", String(child.pid), "/T", "/F"],
        { stdio: "ignore", windowsHide: true },
      );
      const timer = setTimeout(() => {
        try {
          killer.kill();
        } catch {
          // Best effort only.
        }
        done();
      }, 5_000);
      timer.unref?.();
      killer.once("error", done);
      killer.once("close", done);
    });
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already exited.
      }
    }
  }
}

export async function runOracleProcess({
  args,
  cwd,
  env = process.env,
  signal,
  timeoutSeconds,
  onHeartbeat,
}) {
  await verifyOraclePackage();
  const invocation = await resolveNpxInvocation(env);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let overflow = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let started = false;
    let terminationPromise;

    const child = spawn(
      invocation.command,
      [...invocation.prefixArgs, ...args],
      {
        cwd,
        env: { ...env, ORACLE_ADVISOR_FOLLOWUP_ACTIVE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      },
    );
    started = true;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearInterval(heartbeat);
      signal?.removeEventListener("abort", abortHandler);
      resolve({
        ...result,
        started,
        timedOut,
        cancelled,
        overflow,
        stdout: sanitizeOutput(stdout),
        stderr: sanitizeOutput(stderr),
      });
    };

    const requestTermination = (reason) => {
      terminationPromise ??= terminateProcessTree(child);
      return terminationPromise.then(() => {
        if (!settled) {
          finish({ exitCode: null, terminationSignal: reason });
        }
      });
    };

    const stopForLimit = async () => {
      if (overflow || settled) return;
      overflow = true;
      await requestTermination("output-limit");
    };

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout, "utf8") > MAX_STDOUT_BYTES) {
        void stopForLimit();
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (Buffer.byteLength(stderr, "utf8") > MAX_STDERR_BYTES) {
        void stopForLimit();
      }
    });
    child.once("error", (error) => {
      started = false;
      finish({ exitCode: null, spawnError: error.message });
    });
    child.once("close", async (code, terminationSignal) => {
      if (terminationPromise) await terminationPromise;
      finish({ exitCode: code, terminationSignal });
    });

    const abortHandler = () => {
      if (settled) return;
      cancelled = true;
      void requestTermination("cancelled");
    };
    signal?.addEventListener("abort", abortHandler, { once: true });

    const timeout = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      void requestTermination("timeout");
    }, timeoutSeconds * 1000);
    timeout.unref?.();

    const heartbeat = setInterval(() => {
      onHeartbeat?.();
    }, 30_000);
    heartbeat.unref?.();
  });
}

function parseSessionId(output) {
  const patterns = [
    /\bSession:\s*([a-z0-9]+(?:-[a-z0-9]+)*)\b/iu,
    /\boracle session\s+([a-z0-9]+(?:-[a-z0-9]+)*)\b/iu,
  ];
  for (const pattern of patterns) {
    const match = output.match(pattern);
    if (match) return match[1];
  }
  return undefined;
}

function resultError(code, message, details = undefined) {
  return { ok: false, code, message, details };
}

function conciseProcessFailure(result, phase) {
  const stderrTail = result.stderr.slice(-8_000);
  if (result.spawnError) {
    return resultError("SPAWN_FAILED", result.spawnError, {
      phase,
      deliveryStatus: "not-started",
    });
  }
  if (result.cancelled) {
    return resultError(
      "CANCELLED",
      "Oracle follow-up was cancelled. Do not retry automatically; inspect Oracle sessions first.",
      {
        phase,
        deliveryStatus: result.started ? "unknown-after-process-start" : "not-started",
        stderrTail,
      },
    );
  }
  if (result.timedOut) {
    return resultError(
      "TIMEOUT",
      "Oracle follow-up timed out. Do not retry automatically; inspect Oracle sessions first.",
      {
        phase,
        deliveryStatus: result.started ? "unknown-after-process-start" : "not-started",
        stderrTail,
      },
    );
  }
  if (result.overflow) {
    return resultError(
      "OUTPUT_LIMIT",
      "Oracle output exceeded the safe capture limit. Inspect the saved Oracle session; do not retry automatically.",
      {
        phase,
        deliveryStatus: result.started ? "unknown-after-process-start" : "not-started",
        stderrTail,
      },
    );
  }
  return resultError(
    phase === "preview" ? "PREVIEW_FAILED" : "FOLLOWUP_FAILED",
    phase === "preview"
      ? "Oracle rejected the dry-run preview."
      : "Oracle exited without a usable follow-up result. Inspect Oracle sessions before any retry.",
    {
      phase,
      exitCode: result.exitCode,
      deliveryStatus:
        phase === "preview"
          ? "no-live-call"
          : result.started
            ? "unknown-after-process-start"
            : "not-started",
      stderrTail,
      stdoutTail: result.stdout.slice(-8_000),
    },
  );
}

async function normalizePreview(input, env) {
  rejectUnknownFields(input, PREVIEW_FIELDS);
  const prompt = requiredString(input.prompt, "prompt", MAX_PROMPT_CHARS);
  const workspaceRoot = await canonicalWorkspace(input.workspaceRoot);
  const files = await snapshotFiles(workspaceRoot, input.files);
  const followupModel = optionalPattern(
    input.followupModel,
    "followupModel",
    SAFE_MODEL_RE,
    128,
  );
  let model = optionalPattern(input.model, "model", SAFE_MODEL_RE, 128);

  let sessionSelection;
  let sessionId;
  if (input.sessionId === undefined) {
    sessionSelection = await autoSelectSession(workspaceRoot, env);
    sessionId = sessionSelection.sessionId;
  } else {
    sessionId = requiredString(input.sessionId, "sessionId", 200);
    if (!SAFE_SESSION_RE.test(sessionId)) {
      throw new FollowupError(
        "INVALID_SESSION_ID",
        "sessionId must be a lowercase Oracle slug or a resp_ response ID.",
      );
    }
    sessionSelection = { sessionId, selectedBy: "explicit" };
  }

  const parent = await parentMetadata(sessionId, env);
  if (browserPromptWasNotSubmitted(parent.meta)) {
    throw new FollowupError(
      "BROWSER_PROMPT_NOT_SUBMITTED",
      "The saved browser session stopped before ChatGPT received a prompt. It is not a pending or continuable Oracle turn; start a fresh consultation after correcting browser model/effort selection.",
      { sessionId, promptSubmitted: false },
    );
  }
  if (sessionId.startsWith("resp_") && !model) {
    throw new FollowupError(
      "MODEL_REQUIRED",
      "model is required when sessionId is a raw resp_ response ID.",
    );
  }
  if (parent.meta?.mode === "browser" && model) {
    throw new FollowupError(
      "BROWSER_MODEL_INHERITED",
      "Do not pass model for a saved browser session; Oracle inherits the stored conversation model.",
    );
  }
  const slug =
    optionalPattern(input.slug, "slug", SAFE_SLUG_RE, 80) ??
    neutralSlug(sessionId);
  const timeoutSeconds =
    input.timeoutSeconds === undefined ? 3_600 : input.timeoutSeconds;
  if (
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < MIN_TIMEOUT_SECONDS ||
    timeoutSeconds > MAX_TIMEOUT_SECONDS
  ) {
    throw new FollowupError(
      "INVALID_TIMEOUT",
      `timeoutSeconds must be an integer from ${MIN_TIMEOUT_SECONDS} to ${MAX_TIMEOUT_SECONDS}.`,
    );
  }

  const parentModels = parentModelIds(parent.meta);
  if (parent.meta?.mode !== "browser" && parentModels.length > 1) {
    if (!followupModel) {
      throw new FollowupError(
        "FOLLOWUP_MODEL_REQUIRED",
        "followupModel is required to select a response branch from this multi-model parent.",
        { availableParentModels: parentModels },
      );
    }
    if (!parentModels.includes(followupModel)) {
      throw new FollowupError(
        "INVALID_FOLLOWUP_MODEL",
        "followupModel does not match an available response branch in the parent.",
        { availableParentModels: parentModels },
      );
    }
    if (!model) {
      throw new FollowupError(
        "MODEL_REQUIRED",
        "model is required for the child API turn and is separate from followupModel.",
        { selectedParentBranch: followupModel },
      );
    }
  }
  if (!model) {
    model = deriveApiModel(parent.meta);
  }

  const externalState = await externalStateSnapshot(
    parent,
    sessionId,
    followupModel,
    workspaceRoot,
    env,
  );
  return {
    sessionId,
    sessionSelection,
    parentMetadata: parent.meta
      ? {
          id: parent.meta.id,
          status: parent.meta.status,
          mode: parent.meta.mode,
          model: parent.meta.model,
          models: Array.isArray(parent.meta.models)
            ? parent.meta.models.map((entry) => entry?.model).filter(Boolean)
            : [],
          cwd: parent.meta.cwd,
          completedAt: parent.meta.completedAt,
          promptPreview: parent.meta.promptPreview,
          promptSubmitted: parent.meta.browser?.runtime?.promptSubmitted,
        }
      : undefined,
    parentMetaPath: parent.path,
    prompt,
    workspaceRoot,
    files,
    model,
    followupModel,
    slug,
    timeoutSeconds,
    externalState,
  };
}

async function revalidatePlan(plan, env) {
  const files = await snapshotFiles(
    plan.workspaceRoot,
    plan.files.map((file) => file.path),
  );
  const parent = await parentMetadata(plan.sessionId, env);
  const externalState = await externalStateSnapshot(
    parent,
    plan.sessionId,
    plan.followupModel,
    plan.workspaceRoot,
    env,
  );
  const refreshed = { ...plan, files, externalState };
  if (stablePlanHash(refreshed) !== plan.planHash) {
    throw new FollowupError(
      "SCOPE_CHANGED",
      "The approved scope changed after preview. Run a new preview and obtain approval again.",
    );
  }
  return refreshed;
}

export function createFollowupService({
  runOracle = runOracleProcess,
  env = process.env,
  now = () => Date.now(),
  createToken = () => randomUUID(),
} = {}) {
  const approvals = new Map();
  const activeParents = new Set();

  function purgeExpired() {
    const timestamp = now();
    for (const [token, approval] of approvals) {
      if (approval.expiresAt <= timestamp) approvals.delete(token);
    }
  }

  async function preview(input, context = {}) {
    const plan = await normalizePreview(input, env);
    const args = buildOracleArgs(plan, { dryRun: true });
    const processResult = await runOracle({
      args,
      cwd: plan.workspaceRoot,
      env,
      signal: context.signal,
      timeoutSeconds: Math.min(plan.timeoutSeconds, 300),
      onHeartbeat: context.onHeartbeat,
    });
    if (
      processResult.exitCode !== 0 ||
      processResult.timedOut ||
      processResult.cancelled ||
      processResult.overflow ||
      !processResult.stdout.trim()
    ) {
      return conciseProcessFailure(processResult, "preview");
    }

    // Re-check after Oracle's dry run so the approval cannot bind stale files,
    // config, or parent state that changed while the preview subprocess ran.
    const approvedPlan = await revalidatePlan(
      { ...plan, planHash: stablePlanHash(plan) },
      env,
    );
    purgeExpired();
    const planHash = stablePlanHash(approvedPlan);
    const approvalToken = createToken();
    const expiresAt = now() + APPROVAL_TTL_MS;
    approvals.set(approvalToken, {
      plan: { ...approvedPlan, planHash },
      expiresAt,
    });

    return {
      ok: true,
      operation: "preview",
      liveCallMade: false,
      approvalToken,
      expiresAt: new Date(expiresAt).toISOString(),
      oraclePackage: ORACLE_PACKAGE,
      selectedSession: approvedPlan.sessionSelection,
      parentMetadata: approvedPlan.parentMetadata,
      childPlan: {
        slug: approvedPlan.slug,
        model: approvedPlan.model ?? "inherited-browser-model",
        followupModel: approvedPlan.followupModel ?? null,
        timeoutSeconds: approvedPlan.timeoutSeconds,
      },
      workspaceRoot: approvedPlan.workspaceRoot,
      files: approvedPlan.files,
      prompt: approvedPlan.prompt,
      promptSha256: createHash("sha256")
        .update(approvedPlan.prompt)
        .digest("hex"),
      boundLocalState: {
        oracleConfigFiles: approvedPlan.externalState.oracleConfigFiles,
        parentMetadataSha256:
          approvedPlan.externalState.parentMetadataSha256,
        parentFollowupReference:
          approvedPlan.externalState.parentFollowupReference,
        routeEnvironmentSha256:
          approvedPlan.externalState.routeEnvironmentSha256,
      },
      oracleDryRun: processResult.stdout.trim(),
      approvalRequired:
        "Show this exact preview to the user. Execute only after explicit approval in the current task.",
    };
  }

  async function execute(input, context = {}) {
    rejectUnknownFields(input, EXECUTE_FIELDS);
    if (input.confirmLive !== true) {
      throw new FollowupError(
        "CONFIRMATION_REQUIRED",
        "confirmLive must be true after explicit user approval.",
      );
    }
    const approvalToken = requiredString(
      input.approvalToken,
      "approvalToken",
      256,
    );
    purgeExpired();
    const approval = approvals.get(approvalToken);
    if (!approval) {
      throw new FollowupError(
        "INVALID_APPROVAL",
        "Approval token is missing, expired, already used, or belongs to a restarted MCP process. Run preview again.",
      );
    }

    // Consume before launch. A lost response must not make the same external
    // call replayable.
    approvals.delete(approvalToken);
    let plan;
    let parentLocked = false;
    let attachmentSnapshot;
    let response;
    let cleanupWarning;
    try {
      plan = await revalidatePlan(approval.plan, env);
      if (activeParents.has(plan.sessionId)) {
        throw new FollowupError(
          "FOLLOWUP_ALREADY_RUNNING",
          "A follow-up for this parent session is already running in this MCP process. Inspect Oracle sessions instead of starting another.",
        );
      }
      activeParents.add(plan.sessionId);
      parentLocked = true;

      attachmentSnapshot = await materializeApprovedAttachments(plan.files);
      // Config/session state can change while approved attachments are copied.
      // Revalidate once more, then pass only verified private copies to Oracle.
      const confirmedPlan = await revalidatePlan(plan, env);
      const livePlan = {
        ...confirmedPlan,
        files: attachmentSnapshot.files,
      };
      const args = buildOracleArgs(livePlan, { dryRun: false });
      const processResult = await runOracle({
        args,
        cwd: confirmedPlan.workspaceRoot,
        env,
        signal: context.signal,
        timeoutSeconds: confirmedPlan.timeoutSeconds,
        onHeartbeat: context.onHeartbeat,
      });
      if (
        processResult.exitCode !== 0 ||
        processResult.timedOut ||
        processResult.cancelled ||
        processResult.overflow ||
        !processResult.stdout.trim()
      ) {
        response = conciseProcessFailure(processResult, "execute");
      } else {
        const output = processResult.stdout.trim();
        response = {
          ok: true,
          operation: "execute",
          liveCallMade: true,
          parentSessionId: confirmedPlan.sessionId,
          childSessionId: parseSessionId(`${output}\n${processResult.stderr}`),
          slug: confirmedPlan.slug,
          model: confirmedPlan.model ?? "inherited-browser-model",
          response: output,
          warnings: processResult.stderr.trim()
            ? processResult.stderr.trim().slice(-8_000)
            : undefined,
          retryPolicy:
            "Never replay this approval token. Continue from childSessionId, or inspect Oracle sessions if the ID is absent.",
        };
      }
    } finally {
      if (parentLocked) activeParents.delete(plan.sessionId);
      cleanupWarning = await cleanupMaterializedAttachments(
        attachmentSnapshot,
      );
    }
    if (cleanupWarning) response.snapshotCleanupWarning = cleanupWarning;
    return response;
  }

  return {
    async call(input, context = {}) {
      assertPlainObject(input);
      if (input.operation === "preview") return preview(input, context);
      if (input.operation === "execute") return execute(input, context);
      throw new FollowupError(
        "INVALID_OPERATION",
        "operation must be preview or execute.",
      );
    },
    approvalCount() {
      purgeExpired();
      return approvals.size;
    },
  };
}

export function toolResult(value) {
  const isError = value?.ok === false;
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(value, null, 2),
      },
    ],
    structuredContent: value,
    isError,
  };
}
