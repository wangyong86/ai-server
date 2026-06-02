#!/usr/bin/env node
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const https = require("node:https");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { defaultAgent, getAgentPlugin, listAgentPlugins } = require("./agent-plugins");

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const BASE_DIR = path.dirname(ROOT);
const DATA_DIR = path.resolve(process.env.AIASSITANT_DATA_DIR || path.join(BASE_DIR, "ai-server-data"));
const RUNTIME_DIR = path.resolve(process.env.AIASSITANT_RUNTIME_DIR || path.join(BASE_DIR, "ai-server-runtime"));
const DEFAULT_REPO = process.env.AIASSITANT_REPO || "default";
const REPOS_DIR = path.join(DATA_DIR, "repos");
const REPO_DIR = path.join(REPOS_DIR, DEFAULT_REPO);
const AUDIT_DIR = path.join(RUNTIME_DIR, "audit");
const CONFIG_DIR = path.join(RUNTIME_DIR, "config");
const NOTEBOOKS_DIR = REPO_DIR;
const CORRUPT_DIR = path.join(RUNTIME_DIR, "corrupt");
const TRASH_DIR = path.join(RUNTIME_DIR, "trash");
const TRASH_NOTEBOOKS_DIR = path.join(TRASH_DIR, "notebooks");
const TRASH_SESSIONS_DIR = path.join(TRASH_DIR, "sessions");
const UPLOADS_DIR = path.join(RUNTIME_DIR, "uploads");
const RUNS_DIR = path.join(RUNTIME_DIR, "runs");
const RUN_OUTPUT_DIR = path.join(RUNTIME_DIR, "run-output");
const RUNTIME_SESSIONS_DIR = path.join(RUNTIME_DIR, "sessions");
const LEGACY_STORE_FILE = path.join(RUNTIME_DIR, "store.json");
const SETTINGS_FILE = path.join(CONFIG_DIR, "settings.json");
const AUTH_FILE = path.join(RUNTIME_DIR, "auth.json");
const INITIAL_PASSWORD_FILE = path.join(RUNTIME_DIR, "initial-password.txt");
const CERT_FILE = process.env.WEB_CERT || path.join(RUNTIME_DIR, "certs", "localhost.pem");
const KEY_FILE = process.env.WEB_KEY || path.join(RUNTIME_DIR, "certs", "localhost-key.pem");
const HOST = process.env.WEB_HOST || "0.0.0.0";
const PORT = Number(process.env.WEB_PORT || 8443);
const DEFAULT_TIMEOUT_MS = Number(process.env.CODEX_TIMEOUT_MS || 600000);
const LEGACY_TIMEOUT_MS = 180000;
const COOKIE_NAME = "aiassitant_session";
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 512 * 1024;
const MAX_ARTIFACT_SCAN_FILES = Number(process.env.WEB_MAX_ARTIFACT_SCAN_FILES || 5000);
const MAX_ARTIFACT_SIZE_BYTES = Number(process.env.WEB_MAX_ARTIFACT_SIZE_BYTES || 25 * 1024 * 1024);
const MAX_UPLOAD_BYTES = Number(process.env.WEB_MAX_UPLOAD_BYTES || 100 * 1024 * 1024);
const LOGIN_WINDOW_MS = Number(process.env.WEB_LOGIN_WINDOW_MS || 10 * 60 * 1000);
const LOGIN_MAX_FAILURES = Number(process.env.WEB_LOGIN_MAX_FAILURES || 5);
const LOGIN_LOCK_MS = Number(process.env.WEB_LOGIN_LOCK_MS || 15 * 60 * 1000);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
};

const defaultSettings = {
  agent: defaultAgent,
  model: "gpt-5.5",
  mode: "high",
  sandbox: "read-only",
  workdir: ROOT,
  profile: "",
  webSearch: false,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  configOverrides: "",
};

const allowedSandboxes = new Set(["read-only", "workspace-write"]);
const allowedReasoning = new Set(["low", "medium", "high", "xhigh"]);
const workdirAllowlist = (process.env.WEB_WORKDIR_ALLOWLIST || ROOT)
  .split(":")
  .map((item) => path.resolve(item))
  .filter(Boolean);

let store = null;
let auth = null;
const runningRuns = new Map();
const loginFailures = new Map();
let writeQueue = Promise.resolve();
let auditQueue = Promise.resolve();

function now() {
  return new Date().toISOString();
}

function id(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket.remoteAddress || "unknown";
}

function auditDay(value = new Date()) {
  return value.toISOString().slice(0, 10);
}

function redactAudit(value) {
  if (!value || typeof value !== "object") return value;
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (/password|cookie|token|secret/i.test(key)) continue;
    if (typeof item === "string") output[key] = item.slice(0, 300);
    else if (typeof item === "number" || typeof item === "boolean" || item === null) output[key] = item;
    else output[key] = JSON.stringify(item).slice(0, 300);
  }
  return output;
}

async function audit(req, event, details = {}) {
  const timestamp = now();
  const record = {
    timestamp,
    event,
    ip: req ? clientIp(req) : "system",
    method: req?.method,
    path: req?.url?.split("?")[0],
    ...redactAudit(details),
  };
  const line = `${JSON.stringify(record)}\n`;
  auditQueue = auditQueue.then(async () => {
    await fsp.mkdir(AUDIT_DIR, { recursive: true });
    await fsp.appendFile(path.join(AUDIT_DIR, `${auditDay(new Date(timestamp))}.log`), line, { mode: 0o600 });
  }).catch(() => {});
  await auditQueue;
}

function slug(value) {
  const cleaned = String(value || "untitled")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "untitled";
}

function safePathName(value, fallback = "untitled") {
  const cleaned = String(value || fallback)
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_")
    .replace(/^\.+$/, "")
    .slice(0, 120);
  return cleaned || fallback;
}

function childNotebooksDir(notebook) {
  return notebookDir(notebook);
}

function notebookPathIds(notebook) {
  const chain = [];
  let current = notebook;
  while (current) {
    chain.unshift(current.id);
    current = current.parentId ? findNotebook(current.parentId) : null;
  }
  return chain;
}

function notebookParentDir(notebook) {
  if (!notebook.parentId) return NOTEBOOKS_DIR;
  const parent = findNotebook(notebook.parentId);
  return parent ? childNotebooksDir(parent) : NOTEBOOKS_DIR;
}

function notebookDir(notebook) {
  return notebook.dir || path.join(notebookParentDir(notebook), safePathName(notebook.title));
}

function runtimeNotebookSessionsDir(notebook, pathIds = null) {
  return path.join(RUNTIME_SESSIONS_DIR, ...(pathIds || notebookPathIds(notebook)));
}

function sessionParentDir(notebook) {
  return notebookDir(notebook);
}

function sessionContentDir(notebook, session) {
  return session.contentDir || path.join(sessionParentDir(notebook), safePathName(session.title, "session"));
}

function sessionRuntimeDir(notebook, session) {
  return session.runtimeDir || path.join(runtimeNotebookSessionsDir(notebook), session.id);
}

function runsDir(notebook, session) {
  return path.join(sessionRuntimeDir(notebook, session), "runs");
}

function runFile(notebook, session, runId) {
  return path.join(runsDir(notebook, session), `${runId}.json`);
}

function sessionMdFile(notebook, session) {
  return path.join(sessionContentDir(notebook, session), `${safePathName(path.basename(sessionContentDir(notebook, session)), "session")}.md`);
}

function sessionRuntimeFile(notebook, session) {
  return path.join(sessionRuntimeDir(notebook, session), "session.json");
}

function notebookMdFile(notebook) {
  return path.join(notebookDir(notebook), `${safePathName(path.basename(notebookDir(notebook)), "notebook")}.md`);
}

function isSensitivePath(file) {
  const relative = path.relative(ROOT, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
  return (
    file === AUTH_FILE ||
    file === INITIAL_PASSWORD_FILE ||
    file.startsWith(`${AUDIT_DIR}${path.sep}`) ||
    file.startsWith(`${CORRUPT_DIR}${path.sep}`) ||
    file.startsWith(`${TRASH_DIR}${path.sep}`) ||
    file.startsWith(`${RUNTIME_DIR}${path.sep}`) ||
    relative.endsWith("-key.pem") ||
    relative.includes("/.") ||
    path.basename(relative).startsWith(".")
  );
}

function safeRelativeUploadPath(value) {
  const normalized = path.normalize(String(value || "upload.bin").replaceAll("\\", "/"));
  const clean = normalized
    .split("/")
    .filter((part) => part && part !== "." && part !== "..")
    .join("/");
  return clean || "upload.bin";
}

function artifactIdFor(relativePath) {
  return crypto.createHash("sha256").update(relativePath).digest("hex").slice(0, 16);
}

function yamlEscape(value) {
  return JSON.stringify(value ?? "");
}

function markdownFence(value) {
  return String(value || "").replaceAll("```", "`\u200b``");
}

function unmarkdownFence(value) {
  return String(value || "").replaceAll("`\u200b``", "```");
}

function frontmatter(data) {
  return [
    "---",
    ...Object.entries(data).map(([key, value]) => `${key}: ${yamlEscape(value)}`),
    "---",
  ].join("\n");
}

function parseFrontmatter(text) {
  if (!text.startsWith("---\n")) return {};
  const end = text.indexOf("\n---", 4);
  if (end === -1) return {};
  const meta = {};
  for (const line of text.slice(4, end).split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index === -1) continue;
    const key = line.slice(0, index).trim();
    const raw = line.slice(index + 1).trim();
    try { meta[key] = JSON.parse(raw); } catch { meta[key] = raw; }
  }
  return meta;
}

function noteBodyFromMarkdown(text) {
  const end = text.startsWith("---\n") ? text.indexOf("\n---", 4) : -1;
  const body = end === -1 ? text : text.slice(end + 4);
  const match = /\n## Notes\n\n([\s\S]*)$/m.exec(body);
  return match ? match[1].trimEnd() : "";
}

function attrEncode(value) {
  return encodeURIComponent(String(value ?? ""));
}

function attrDecode(value) {
  try { return decodeURIComponent(String(value || "")); } catch { return String(value || ""); }
}

function messageToMarkdown(message) {
  const meta = [
    ["id", message.id],
    ["role", message.role],
    ["createdAt", message.createdAt || ""],
    ["runId", message.meta?.runId || ""],
    ["status", message.meta?.status || ""],
  ].filter(([, value]) => value !== "").map(([key, value]) => `${key}=${attrEncode(value)}`).join(" ");
  const heading = message.role === "user" ? "User" : message.role === "assistant" ? "Assistant" : message.role === "error" ? "Error" : message.role;
  return [
    `<!-- message:${meta} -->`,
    "",
    `## ${heading}`,
    "",
    markdownFence(message.content || ""),
    "",
    "<!-- /message -->",
  ].join("\n");
}

function sessionToMarkdown(session) {
  return [
    frontmatter({
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    }),
    "",
    `# ${session.title}`,
    "",
    ...(session.messages || []).map(messageToMarkdown),
    "",
  ].join("\n");
}

function parseMessageAttributes(value) {
  const attrs = {};
  for (const part of String(value || "").matchAll(/([a-zA-Z0-9_]+)=([^\s]+)/g)) {
    attrs[part[1]] = attrDecode(part[2]);
  }
  return attrs;
}

function messagesFromMarkdown(text) {
  const messages = [];
  const re = /<!-- message:([\s\S]*?) -->\s*## [^\n]*\n\n([\s\S]*?)\n<!-- \/message -->/g;
  for (const match of text.matchAll(re)) {
    const attrs = parseMessageAttributes(match[1]);
    const message = {
      id: attrs.id || id("msg"),
      role: attrs.role || "assistant",
      content: unmarkdownFence(match[2].trimEnd()),
      createdAt: attrs.createdAt || now(),
    };
    const meta = {};
    if (attrs.runId) meta.runId = attrs.runId;
    if (attrs.status) meta.status = attrs.status;
    if (Object.keys(meta).length) message.meta = meta;
    messages.push(message);
  }
  return messages;
}

function notebookToMarkdown(notebook) {
  return [
    frontmatter({
      id: notebook.id,
      parentId: notebook.parentId || null,
      title: notebook.title,
      createdAt: notebook.createdAt,
      updatedAt: notebook.updatedAt,
    }),
    "",
    `# ${notebook.title}`,
    "",
    "## Notes",
    "",
    notebook.notes || "",
    "",
  ].join("\n");
}

async function snapshotFiles(root) {
  const resolvedRoot = path.resolve(root);
  const snapshot = new Map();
  let count = 0;

  async function walk(dir) {
    if (count >= MAX_ARTIFACT_SCAN_FILES) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (count >= MAX_ARTIFACT_SCAN_FILES) return;
      const full = path.join(dir, entry.name);
      if (isSensitivePath(full)) continue;
      if (entry.isDirectory()) {
        if (["node_modules", ".git", "data", "certs"].includes(entry.name)) continue;
        await walk(full);
      } else if (entry.isFile()) {
        const stat = await fsp.stat(full).catch(() => null);
        if (!stat || stat.size > MAX_ARTIFACT_SIZE_BYTES) continue;
        const relativePath = path.relative(resolvedRoot, full);
        snapshot.set(relativePath, { mtimeMs: stat.mtimeMs, size: stat.size });
        count += 1;
      }
    }
  }

  await walk(resolvedRoot);
  return snapshot;
}

async function detectArtifacts(root, before) {
  const after = await snapshotFiles(root);
  const artifacts = [];
  for (const [relativePath, info] of after.entries()) {
    const previous = before.get(relativePath);
    if (previous && previous.mtimeMs === info.mtimeMs && previous.size === info.size) continue;
    artifacts.push({
      id: artifactIdFor(relativePath),
      path: relativePath,
      size: info.size,
      modifiedAt: new Date(info.mtimeMs).toISOString(),
    });
  }
  return artifacts.sort((a, b) => a.path.localeCompare(b.path));
}

function timingSafeEqualText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}

function verifyPassword(password) {
  const result = hashPassword(password, auth.password.salt);
  return timingSafeEqualText(result.hash, auth.password.hash);
}

function signSession(value) {
  return crypto.createHmac("sha256", auth.sessionSecret).update(value).digest("hex");
}

function makeCookie(value) {
  const signed = `${value}.${signSession(value)}`;
  return `${COOKIE_NAME}=${signed}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=604800`;
}

function clearCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

function parseCookies(req) {
  const cookies = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}

function isAuthenticated(req) {
  const raw = parseCookies(req)[COOKIE_NAME];
  if (!raw) return false;
  const [value, signature] = raw.split(".");
  if (!value || !signature) return false;
  return timingSafeEqualText(signature, signSession(value));
}

function securityHeaders(extra = {}) {
  return {
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "cache-control": "no-store",
    ...extra,
  };
}

async function atomicWriteFile(file, content, mode = 0o600) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, content, { mode });
  await fsp.rename(tmp, file);
}

async function atomicWriteJson(file, value) {
  await atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJsonFile(file) {
  return JSON.parse(await fsp.readFile(file, "utf8"));
}

async function preserveCorrupt(file, reason) {
  await fsp.mkdir(CORRUPT_DIR, { recursive: true });
  const relative = path.relative(path.dirname(file).startsWith(DATA_DIR) ? DATA_DIR : RUNTIME_DIR, file).replace(/[^a-zA-Z0-9._-]+/g, "__");
  const target = path.join(CORRUPT_DIR, `${Date.now()}__${relative}`);
  await fsp.rename(file, target).catch(async () => {
    await fsp.cp(file, target, { recursive: true, force: true }).catch(() => {});
  });
  await atomicWriteFile(`${target}.reason.txt`, `${reason}\n`);
  return target;
}

function trashEntryDir(type, entityId, title) {
  const root = type === "notebook" ? TRASH_NOTEBOOKS_DIR : TRASH_SESSIONS_DIR;
  return path.join(root, `${Date.now()}__${entityId}__${slug(title)}`);
}

function assertInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function moveToTrash(source, type, meta) {
  const target = trashEntryDir(type, meta.id, meta.title);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.rename(source, target);
  await atomicWriteJson(path.join(target, "trash.json"), {
    type,
    id: meta.id,
    title: meta.title,
    originalPath: path.relative(source.startsWith(DATA_DIR) ? DATA_DIR : RUNTIME_DIR, source),
    deletedAt: now(),
  });
  return target;
}

async function removeTrashEntry(kind, entryName) {
  const root = kind === "notebooks" ? TRASH_NOTEBOOKS_DIR : kind === "sessions" ? TRASH_SESSIONS_DIR : null;
  if (!root) throw Object.assign(new Error("Invalid trash kind"), { statusCode: 400 });
  const target = path.normalize(path.join(root, entryName));
  if (!assertInside(root, target)) throw Object.assign(new Error("Invalid trash entry"), { statusCode: 400 });
  await fsp.rm(target, { recursive: true, force: false });
}

async function listTrashDir(kind) {
  const root = kind === "notebooks" ? TRASH_NOTEBOOKS_DIR : TRASH_SESSIONS_DIR;
  const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  const result = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const meta = await readJsonFile(path.join(dir, "trash.json")).catch(() => ({}));
    result.push({
      kind,
      entry: entry.name,
      type: meta.type || (kind === "notebooks" ? "notebook" : "session"),
      id: meta.id || entry.name,
      title: meta.title || entry.name,
      deletedAt: meta.deletedAt || "",
      originalPath: meta.originalPath || "",
    });
  }
  return result.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
}

async function trashedNotebookIds() {
  const trash = await listTrashDir("notebooks").catch(() => []);
  return new Set(trash.map((item) => item.id).filter(Boolean));
}

async function readJsonRecoverable(file, fallback, label) {
  try {
    return await readJsonFile(file);
  } catch (error) {
    if (error.code !== "ENOENT") await preserveCorrupt(file, `${label}: ${error.message}`);
    return typeof fallback === "function" ? fallback(error) : fallback;
  }
}

async function ensureAuth() {
  await fsp.mkdir(RUNTIME_DIR, { recursive: true });
  try {
    auth = await readJsonFile(AUTH_FILE);
    if (!auth?.password?.salt || !auth?.password?.hash || !auth?.sessionSecret) {
      throw new Error("auth.json missing required fields");
    }
    return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const password = process.env.WEB_PASSWORD || crypto.randomBytes(12).toString("base64url");
  auth = {
    version: 1,
    password: hashPassword(password),
    sessionSecret: crypto.randomBytes(32).toString("hex"),
    createdAt: now(),
  };
  await atomicWriteJson(AUTH_FILE, auth);
  if (!process.env.WEB_PASSWORD) {
    await atomicWriteFile(INITIAL_PASSWORD_FILE, `${password}\n`);
    console.log(`Initial login password written to ${INITIAL_PASSWORD_FILE}`);
  }
}

function isAllowedWorkdir(value) {
  const resolved = path.resolve(String(value || ROOT));
  return workdirAllowlist.some((allowed) => resolved === allowed || resolved.startsWith(`${allowed}${path.sep}`));
}

function sanitizeConfigOverrides(value) {
  const allowedConfigKeys = new Set();
  for (const plugin of listAgentPlugins()) {
    for (const key of getAgentPlugin(plugin.id).configKeys || []) allowedConfigKeys.add(key);
  }
  const lines = String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const kept = [];
  for (const line of lines) {
    const key = line.split("=")[0].trim();
    if (allowedConfigKeys.has(key)) kept.push(line);
  }
  return kept.join("\n");
}

function sanitizeSettings(input, partial = false) {
  const output = partial ? {} : { ...defaultSettings };
  if (!input || typeof input !== "object" || Array.isArray(input)) return output;
  if (typeof input.agent === "string" && getAgentPlugin(input.agent).id === input.agent) output.agent = input.agent;
  if (typeof input.model === "string") output.model = input.model.slice(0, 80);
  const mode = input.mode || input.reasoningEffort;
  if (typeof mode === "string" && allowedReasoning.has(mode)) {
    output.mode = mode;
  }
  if (typeof input.sandbox === "string" && allowedSandboxes.has(input.sandbox)) output.sandbox = input.sandbox;
  if (typeof input.workdir === "string" && isAllowedWorkdir(input.workdir)) output.workdir = path.resolve(input.workdir);
  if (typeof input.profile === "string") output.profile = input.profile.slice(0, 80);
  if (typeof input.webSearch === "boolean") output.webSearch = input.webSearch;
  const timeoutMs = Number(input.timeoutMs);
  if (Number.isFinite(timeoutMs)) output.timeoutMs = Math.min(Math.max(timeoutMs, 10000), 600000);
  if (typeof input.configOverrides === "string") output.configOverrides = sanitizeConfigOverrides(input.configOverrides);
  return output;
}

function normalizeSessionSettings(settings = {}) {
  const output = sanitizeSettings(settings || {}, true);
  if (output.timeoutMs === LEGACY_TIMEOUT_MS && DEFAULT_TIMEOUT_MS > LEGACY_TIMEOUT_MS) {
    output.timeoutMs = DEFAULT_TIMEOUT_MS;
  }
  return output;
}

function createDefaultNotebook() {
  const timestamp = now();
  return {
    id: id("nb"),
    parentId: null,
    title: "Default notebook",
    notes: "Shared notes for this notebook. These notes are included as context, not as higher-priority instructions.",
    createdAt: timestamp,
    updatedAt: timestamp,
    sessions: [
      {
        id: id("ses"),
        title: "New chat",
        createdAt: timestamp,
        updatedAt: timestamp,
        settings: {},
        messages: [
          {
            id: id("msg"),
            role: "assistant",
            content: "Ready. Create a notebook, start a session, adjust model settings, then send a prompt to the selected agent CLI.",
            createdAt: timestamp,
          },
        ],
        runs: [],
      },
    ],
  };
}

function projectHistoryText() {
  return [
    "# XTool研发 历史需求摘要",
    "",
    "- 起 HTTPS 静态服务，最初展示 `helllo world`。",
    "- 扩展为 Gemini-like Web UI，将请求转交给 agent CLI，当前内置 Codex CLI 插件。",
    "- 支持 notebooks、sessions、上下文保存与展示、notebook notes。",
    "- 支持 agent CLI 图形设置：agent、模型、mode、sandbox、workdir、profile、web search、timeout、安全 config overrides。",
    "- 安装 Superpowers skills，并用子代理做架构和代码 review。",
    "- 服务改为单用户私有，增加预置密码登录。",
    "- 所有数据使用文件存储，改为 notebook/session 可读目录层级。",
    "- 增加鲁棒恢复：非核心数据损坏时保留 corrupt 并恢复可用对象。",
    "- 增加 favicon/logo。",
    "- 增加登录失败 rate limit 和 file audit log。",
    "- 增加回收站：删除 notebook/session 先移动到 trash，支持永久删除。",
    "- 增加手机小屏适配。",
    "- 增加回答下载和 agent run 产物下载。",
    "- 增加本同步 notebook/session，并增加独立于 session 的文件/目录上传。",
    "- 产品名改为 AIAssitant，并将 Codex CLI 访问抽象为内置 agent 插件，便于未来支持其它 agent CLI。",
    "- 增加删除 session 中某一轮对话的能力，用于精简上下文记录。",
    "- 支持二级子笔记本，明确问答存储在 session 的 session.md，并避免用户删除过的 Default notebook 被静默补回。",
    "- 将开发、部署、长期数据和运行时目录迁移到 Linux 系统用户 `wy` 的 home 下，后续服务以 `wy` 运行并由 `wy` 进行 git 提交。",
  ].join("\n");
}

async function syncProjectNotebook() {
  const timestamp = now();
  let notebook = store.notebooks.find((item) => item.title === "XTool研发");
  if (!notebook) {
    notebook = {
      id: id("nb"),
      parentId: null,
      title: "XTool研发",
      notes: "XTool研发项目的需求、设计和实现同步笔记本。该笔记本由服务自动维护。",
      createdAt: timestamp,
      updatedAt: timestamp,
      sessions: [],
    };
    store.notebooks.unshift(notebook);
  }
  let session = notebook.sessions.find((item) => item.title === "需求与设计同步");
  if (!session) {
    session = {
      id: id("ses"),
      title: "需求与设计同步",
      createdAt: timestamp,
      updatedAt: timestamp,
      settings: {},
      messages: [],
      runs: [],
    };
    notebook.sessions.unshift(session);
  }

  const requirements = await fsp.readFile(path.join(ROOT, "docs", "requirements.md"), "utf8").catch((error) => `Unable to read requirements: ${error.message}`);
  const design = await fsp.readFile(path.join(ROOT, "docs", "design.md"), "utf8").catch((error) => `Unable to read design: ${error.message}`);
  session.messages = [
    { id: "xtool_history", role: "assistant", content: projectHistoryText(), createdAt: timestamp },
    { id: "xtool_requirements", role: "assistant", content: requirements, createdAt: timestamp },
    { id: "xtool_design", role: "assistant", content: design, createdAt: timestamp },
  ];
  session.updatedAt = timestamp;
  notebook.updatedAt = timestamp;
  await saveSession(notebook, session);
}

function findMarkdownFileByDirName(dir) {
  return path.join(dir, `${safePathName(path.basename(dir), "notebook")}.md`);
}

function findSessionMarkdownFileByDirName(dir) {
  return path.join(dir, `${safePathName(path.basename(dir), "session")}.md`);
}

function recoveredSession(reason) {
  const timestamp = now();
  return {
    id: id("ses"),
    title: "Recovered session",
    createdAt: timestamp,
    updatedAt: timestamp,
    settings: {},
    messages: [
      {
        id: id("msg"),
        role: "assistant",
        content: `This session was recovered because stored session data was not readable. Reason: ${reason}`,
        createdAt: timestamp,
      },
    ],
    runs: [],
  };
}

async function loadSession(notebook, contentDir, runtimeDir = null) {
  const entries = await fsp.readdir(contentDir, { withFileTypes: true }).catch(() => []);
  const markdown = entries.find((entry) => entry.isFile() && entry.name.endsWith(".md"));
  if (!markdown && !runtimeDir) return null;
  const file = markdown ? path.join(contentDir, markdown.name) : findSessionMarkdownFileByDirName(contentDir);
  const text = await fsp.readFile(file, "utf8").catch(async (error) => {
    if (error.code !== "ENOENT") await preserveCorrupt(file, `session.md: ${error.message}`);
    return "";
  });
  const meta = parseFrontmatter(text);
  if (!meta.id && !meta.title) {
    const session = recoveredSession("missing or corrupt session.md");
    session.contentDir = contentDir;
    session.runtimeDir = runtimeDir || path.join(runtimeNotebookSessionsDir(notebook), session.id);
    await writeSessionDeep(notebook, session);
    return session;
  }
  const sessionId = meta.id || id("ses");
  const session = {
    id: sessionId,
    title: meta.title || "Recovered session",
    createdAt: meta.createdAt || now(),
    updatedAt: meta.updatedAt || now(),
    settings: {},
    messages: messagesFromMarkdown(text),
    runs: [],
    contentDir,
    runtimeDir: runtimeDir || path.join(runtimeNotebookSessionsDir(notebook), sessionId),
  };
  const runtime = await readJsonFile(sessionRuntimeFile(notebook, session)).catch(() => null);
  if (runtime) {
    session.settings = normalizeSessionSettings(runtime.settings || {});
    session.runs = Array.isArray(runtime.runs) ? runtime.runs : [];
  }
  session.messages = session.messages.filter((message) => message && typeof message === "object");
  return session;
}

async function loadNotebook(dir, parentPathIds = []) {
  const file = findMarkdownFileByDirName(dir);
  const text = await fsp.readFile(file, "utf8").catch(async (error) => {
    if (error.code !== "ENOENT") await preserveCorrupt(file, `${path.basename(file)}: ${error.message}`);
    return "";
  });
  const meta = parseFrontmatter(text);
  if (!meta.id && !meta.title) {
    const notebook = createDefaultNotebook();
    notebook.title = "Recovered notebook";
    notebook.dir = dir;
    await writeNotebookDeep(notebook);
    return notebook;
  }
  const notebook = {
    id: meta.id || id("nb"),
    parentId: meta.parentId || null,
    title: meta.title || "Untitled notebook",
    notes: "",
    createdAt: meta.createdAt || now(),
    updatedAt: meta.updatedAt || now(),
    sessions: [],
    children: [],
    dir,
  };
  notebook.notes = noteBodyFromMarkdown(text);
  const pathIds = meta.pathIds || [...parentPathIds, notebook.id];
  const sessionRoot = runtimeNotebookSessionsDir(notebook, pathIds);
  const childEntries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of childEntries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue;
    const childDir = path.join(dir, entry.name);
    const childNotebookFile = findMarkdownFileByDirName(childDir);
    const childSessionFile = findSessionMarkdownFileByDirName(childDir);
    const hasChildNotebook = Boolean(await fsp.stat(childNotebookFile).catch(() => null));
    const hasChildSession = Boolean(await fsp.stat(childSessionFile).catch(() => null));
    if (hasChildNotebook) {
      const child = await loadNotebook(childDir, pathIds);
      child.parentId = notebook.id;
      notebook.children.push(child);
    } else if (hasChildSession) {
      const session = await loadSession(notebook, childDir);
      if (session) notebook.sessions.push(session);
    }
  }
  const runtimeEntries = await fsp.readdir(sessionRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of runtimeEntries) {
    if (!entry.isDirectory()) continue;
    if (notebook.sessions.some((session) => session.id === entry.name)) continue;
    const runtimeDir = path.join(sessionRoot, entry.name);
    const runtimeEntriesForSession = await fsp.readdir(runtimeDir, { withFileTypes: true }).catch(() => []);
    const legacyMarkdown = runtimeEntriesForSession.find((item) => item.isFile() && item.name.endsWith(".md"));
    if (!legacyMarkdown) continue;
    const session = await loadSession(notebook, runtimeDir, runtimeDir);
    if (session) {
      session.contentDir = path.join(sessionParentDir(notebook), safePathName(session.title, "session"));
      session.legacyContentDir = runtimeDir;
      notebook.sessions.push(session);
    }
  }
  return notebook;
}

async function ensureStore() {
  await fsp.mkdir(AUDIT_DIR, { recursive: true });
  await fsp.mkdir(CONFIG_DIR, { recursive: true });
  await fsp.mkdir(NOTEBOOKS_DIR, { recursive: true });
  await fsp.mkdir(CORRUPT_DIR, { recursive: true });
  await fsp.mkdir(TRASH_NOTEBOOKS_DIR, { recursive: true });
  await fsp.mkdir(TRASH_SESSIONS_DIR, { recursive: true });
  await fsp.mkdir(UPLOADS_DIR, { recursive: true });
  await fsp.mkdir(RUNS_DIR, { recursive: true });
  await fsp.mkdir(RUN_OUTPUT_DIR, { recursive: true });
  await fsp.mkdir(RUNTIME_SESSIONS_DIR, { recursive: true });
  await fsp.mkdir(REPO_DIR, { recursive: true });

  const settings = await readJsonRecoverable(SETTINGS_FILE, defaultSettings, "global settings");
  store = { version: 3, settings: sanitizeSettings({ ...defaultSettings, ...settings }), notebooks: [] };
  const deletedNotebookIds = await trashedNotebookIds();

  const entries = await fsp.readdir(NOTEBOOKS_DIR, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue;
    const notebook = await loadNotebook(path.join(NOTEBOOKS_DIR, entry.name));
    if (deletedNotebookIds.has(notebook.id)) continue;
    store.notebooks.push(notebook);
  }
  if (!store.notebooks.length && !(await wasDefaultNotebookDeleted())) {
    store.notebooks.push(createDefaultNotebook());
  }
  await syncProjectNotebook();
  await saveAll();
}

async function wasDefaultNotebookDeleted() {
  const trash = await listTrashDir("notebooks").catch(() => []);
  return trash.some((item) => String(item.title || "").toLowerCase() === "default notebook");
}

async function writeSettings() {
  await atomicWriteJson(SETTINGS_FILE, store.settings);
}

async function uniqueDir(parent, baseName, currentDir = "") {
  const base = safePathName(baseName);
  for (let index = 1; index < 1000; index += 1) {
    const name = index === 1 ? base : `${base} ${index}`;
    const candidate = path.join(parent, name);
    if (currentDir && path.resolve(candidate) === path.resolve(currentDir)) return candidate;
    const stat = await fsp.stat(candidate).catch(() => null);
    if (!stat) return candidate;
  }
  return path.join(parent, `${base} ${Date.now()}`);
}

async function writeNotebookMeta(notebook) {
  const targetDir = await uniqueDir(notebookParentDir(notebook), notebook.title, notebook.dir);
  if (notebook.dir && notebook.dir !== targetDir) {
    await fsp.mkdir(path.dirname(targetDir), { recursive: true });
    await fsp.rename(notebook.dir, targetDir).catch(async (error) => {
      if (error.code !== "ENOENT") throw error;
    });
    notebook.dir = targetDir;
  }
  const dir = notebookDir(notebook);
  notebook.dir = dir;
  await fsp.mkdir(dir, { recursive: true });
  const expectedName = path.basename(notebookMdFile(notebook));
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== expectedName) {
      await fsp.rm(path.join(dir, entry.name), { force: true });
    }
  }
  await atomicWriteFile(notebookMdFile(notebook), notebookToMarkdown(notebook));
}

async function writeSessionDeep(notebook, session) {
  const targetContentDir = await uniqueDir(sessionParentDir(notebook), session.title, session.contentDir);
  if (session.contentDir && session.contentDir !== targetContentDir) {
    await fsp.mkdir(path.dirname(targetContentDir), { recursive: true });
    await fsp.rename(session.contentDir, targetContentDir).catch(async (error) => {
      if (error.code !== "ENOENT") throw error;
    });
    session.contentDir = targetContentDir;
  }
  session.contentDir = targetContentDir;
  session.runtimeDir = sessionRuntimeDir(notebook, session);
  await fsp.mkdir(session.contentDir, { recursive: true });
  await fsp.mkdir(session.runtimeDir, { recursive: true });
  const expectedName = path.basename(sessionMdFile(notebook, session));
  const entries = await fsp.readdir(session.contentDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== expectedName) {
      await fsp.rm(path.join(session.contentDir, entry.name), { force: true });
    }
  }
  await atomicWriteFile(sessionMdFile(notebook, session), sessionToMarkdown(session));
  if (session.legacyContentDir && path.resolve(session.legacyContentDir) !== path.resolve(session.contentDir)) {
    const legacyEntries = await fsp.readdir(session.legacyContentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of legacyEntries) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        await fsp.rm(path.join(session.legacyContentDir, entry.name), { force: true });
      }
    }
    delete session.legacyContentDir;
  }
  await atomicWriteJson(sessionRuntimeFile(notebook, session), {
    id: session.id,
    notebookId: notebook.id,
    notebookPathIds: notebookPathIds(notebook),
    title: session.title,
    updatedAt: session.updatedAt,
    settings: sanitizeSettings(session.settings || {}, true),
    runs: session.runs || [],
  });
}

async function writeNotebookDeep(notebook) {
  await writeNotebookMeta(notebook);
  for (const session of notebook.sessions || []) {
    await writeSessionDeep(notebook, session);
  }
  for (const child of notebook.children || []) {
    child.parentId = notebook.id;
    await writeNotebookDeep(child);
  }
}

async function saveAll() {
  writeQueue = writeQueue.then(async () => {
    await writeSettings();
    for (const notebook of store.notebooks) await writeNotebookDeep(notebook);
  });
  await writeQueue;
}

async function saveNotebook(notebook) {
  writeQueue = writeQueue.then(() => writeNotebookDeep(notebook));
  await writeQueue;
}

async function saveSession(notebook, session) {
  writeQueue = writeQueue.then(async () => {
    await writeNotebookMeta(notebook);
    await writeSessionDeep(notebook, session);
  });
  await writeQueue;
}

async function saveRun(notebook, session, run) {
  await atomicWriteJson(runFile(notebook, session, run.id), run);
}

async function removeSessionRuntime(notebook, session) {
  await fsp.rm(sessionRuntimeDir(notebook, session), { recursive: true, force: true }).catch(() => {});
}

async function removeNotebookRuntime(notebook) {
  for (const item of allNotebooks([notebook])) {
    for (const session of item.sessions || []) await removeSessionRuntime(item, session);
  }
}

async function loadRunById(runId) {
  const direct = await readJsonFile(path.join(RUNS_DIR, `${runId}.json`)).catch(() => null);
  if (direct) return direct;
  for (const notebook of allNotebooks()) {
    for (const session of notebook.sessions) {
      const file = runFile(notebook, session, runId);
      const run = await readJsonFile(file).catch(() => null);
      if (run) return run;
    }
  }
  return null;
}

function findNotebook(notebookId) {
  return allNotebooks().find((notebook) => notebook.id === notebookId);
}

function findSession(sessionId) {
  for (const notebook of allNotebooks()) {
    const session = notebook.sessions.find((item) => item.id === sessionId);
    if (session) return { notebook, session };
  }
  return null;
}

function allNotebooks(notebooks = store.notebooks) {
  const result = [];
  for (const notebook of notebooks || []) {
    result.push(notebook);
    result.push(...allNotebooks(notebook.children || []));
  }
  return result;
}

function publicNotebook(notebook, depth = 0) {
  return {
    id: notebook.id,
    parentId: notebook.parentId || null,
    depth,
    title: notebook.title,
    notes: notebook.notes || "",
    createdAt: notebook.createdAt,
    updatedAt: notebook.updatedAt,
    sessions: notebook.sessions.map((session) => ({
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: session.messages.length,
      running: Boolean(activeRunForSession(session.id)),
      settings: session.settings || {},
    })),
    children: (notebook.children || []).map((child) => publicNotebook(child, depth + 1)),
  };
}

function listSessionRuns(session) {
  return (session.runs || []).slice(-20);
}

function activeRunForSession(sessionId) {
  for (const run of runningRuns.values()) {
    if (run.sessionId === sessionId) return run;
  }
  return null;
}

function publicState() {
  return {
    settings: store.settings,
    agents: listAgentPlugins(),
    workdirAllowlist,
    notebooks: store.notebooks.map((notebook) => publicNotebook(notebook)),
  };
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, securityHeaders({
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...headers,
  }));
  res.end(body);
}

function sendHtml(res, status, html, headers = {}) {
  res.writeHead(status, securityHeaders({
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    ...headers,
  }));
  res.end(html);
}

function sendText(res, status, text, headers = {}) {
  res.writeHead(status, securityHeaders({
    "content-type": "text/plain; charset=utf-8",
    ...headers,
  }));
  res.end(text);
}

function downloadText(res, filename, text) {
  const body = Buffer.from(text, "utf8");
  res.writeHead(200, securityHeaders({
    "content-type": "text/markdown; charset=utf-8",
    "content-length": body.length,
    "content-disposition": `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]+/g, "_")}"`,
  }));
  res.end(body);
}

function downloadFile(res, file, filename, contentType = "application/octet-stream") {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]+/g, "_");
  res.writeHead(200, securityHeaders({
    "content-type": contentType,
    "content-disposition": `attachment; filename="${safeName}"`,
  }));
  fs.createReadStream(file).pipe(res);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("Request body too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Malformed JSON"), { statusCode: 400 });
  }
}

async function readRawBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error("Upload body too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseMultipart(buffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!match) throw Object.assign(new Error("Missing multipart boundary"), { statusCode: 400 });
  const boundary = `--${match[1] || match[2]}`;
  const body = buffer.toString("binary");
  const parts = body.split(boundary).slice(1, -1);
  const files = [];
  for (const part of parts) {
    const trimmed = part.replace(/^\r\n/, "").replace(/\r\n$/, "");
    const index = trimmed.indexOf("\r\n\r\n");
    if (index === -1) continue;
    const rawHeaders = trimmed.slice(0, index);
    const content = trimmed.slice(index + 4);
    const disposition = /content-disposition:\s*form-data;([^\r\n]+)/i.exec(rawHeaders)?.[1] || "";
    const name = /name="([^"]+)"/i.exec(disposition)?.[1] || "";
    const filename = /filename="([^"]*)"/i.exec(disposition)?.[1] || "";
    if (name !== "files" || !filename) continue;
    const relativePath = safeRelativeUploadPath(filename);
    files.push({ relativePath, buffer: Buffer.from(content, "binary") });
  }
  return files;
}

async function listUploads() {
  const entries = await fsp.readdir(UPLOADS_DIR, { withFileTypes: true }).catch(() => []);
  const batches = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(UPLOADS_DIR, entry.name);
    const meta = await readJsonFile(path.join(dir, "upload.json")).catch(() => ({}));
    batches.push({
      id: entry.name,
      createdAt: meta.createdAt || "",
      files: meta.files || [],
    });
  }
  return batches.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function sessionSettings(session) {
  return sanitizeSettings({ ...store.settings, ...normalizeSessionSettings(session.settings || {}) });
}

function contextPreview(notebook, session) {
  const messages = session.messages || [];
  const included = messages.slice(-30);
  return {
    notebookTitle: notebook.title,
    notesIncluded: Boolean(notebook.notes),
    totalMessages: messages.length,
    includedMessages: included.length,
    omittedMessages: Math.max(0, messages.length - included.length),
    messages: included.map((message) => ({
      id: message.id,
      role: message.role,
      createdAt: message.createdAt,
      chars: String(message.content || "").length,
    })),
  };
}

function messageGroupRange(messages, messageId) {
  const index = messages.findIndex((message) => message.id === messageId);
  if (index === -1) return null;
  let start = index;
  while (start > 0 && messages[start].role !== "user") start -= 1;
  if (messages[start].role !== "user") start = index;
  let end = start + 1;
  while (end < messages.length && messages[end].role !== "user") end += 1;
  return { start, end, count: end - start };
}

function createSessionRecord(title, timestamp = now(), settings = {}) {
  return {
    id: id("ses"),
    title: String(title || "New chat").slice(0, 120),
    createdAt: timestamp,
    updatedAt: timestamp,
    settings: normalizeSessionSettings(settings || {}),
    messages: [],
    runs: [],
  };
}

function trimLog(current, chunk) {
  const next = `${current}${chunk}`;
  if (Buffer.byteLength(next) <= MAX_LOG_BYTES) return next;
  return next.slice(-MAX_LOG_BYTES);
}

async function startAgentRun(notebook, session, userMessage, requestSettings = {}) {
  if (activeRunForSession(session.id)) {
    throw Object.assign(new Error("This session is already waiting for an agent."), { statusCode: 409 });
  }
  const settings = sanitizeSettings({ ...sessionSettings(session), ...sanitizeSettings(requestSettings, true) });
  const plugin = getAgentPlugin(settings.agent);
  const run = {
    id: id("run"),
    agent: plugin.id,
    agentLabel: plugin.label,
    notebookId: notebook.id,
    sessionId: session.id,
    userMessageId: userMessage.id,
    status: "running",
    ok: null,
    code: null,
    timedOut: false,
    startedAt: now(),
    finishedAt: null,
    stdoutTail: "",
    stderrTail: "",
    finalMessage: "",
    artifacts: [],
    settings,
    promptPreview: contextPreview(notebook, session),
  };
  const beforeSnapshot = await snapshotFiles(run.settings.workdir || ROOT);
  const outputFile = path.join(RUN_OUTPUT_DIR, `${run.id}-last.txt`);
  const prompt = plugin.buildPrompt({ notebook, session, userContent: userMessage.content, settings: run.settings });
  const args = plugin.buildArgs({ settings: run.settings, outputFile, sanitizeConfigOverrides });
  const timeoutMs = run.settings.timeoutMs || DEFAULT_TIMEOUT_MS;

  session.runs ||= [];
  session.runs.push({ id: run.id, status: run.status, startedAt: run.startedAt, finishedAt: null, userMessageId: userMessage.id });
  await saveRun(notebook, session, run);
  await saveSession(notebook, session);

  if (process.env.AIASSITANT_AGENT_STUB === "1") {
    run.status = "succeeded";
    run.ok = true;
    run.code = 0;
    run.finishedAt = now();
    run.finalMessage = `stub: ${userMessage.content}`;
    await finishRun(run, notebook, session, run.finalMessage, "assistant");
    return run;
  }
  if (process.env.AIASSITANT_AGENT_STUB_TIMEOUT === "1") {
    run.status = "failed";
    run.ok = false;
    run.code = null;
    run.timedOut = true;
    run.stderrTail = `OpenAI Codex v0.130.0\nLatest user request:\n${userMessage.content}`;
    run.finishedAt = now();
    run.finalMessage = run.stderrTail;
    await finishRun(run, notebook, session, run.finalMessage, "error");
    return run;
  }

  let child;
  try {
    child = spawn(plugin.bin, args, {
      cwd: run.settings.workdir || ROOT,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
  } catch (error) {
    run.status = "failed";
    run.ok = false;
    run.finishedAt = now();
    run.finalMessage = error.message;
    await finishRun(run, notebook, session, error.message, "error");
    throw error;
  }

  run.pid = child.pid;
  runningRuns.set(run.id, { run, child, sessionId: session.id, notebook, session });
  await saveRun(notebook, session, run);

  const timer = setTimeout(() => {
    run.timedOut = true;
    stopChild(child);
  }, timeoutMs);

  child.stdout.on("data", (chunk) => { run.stdoutTail = trimLog(run.stdoutTail, chunk.toString()); });
  child.stderr.on("data", (chunk) => { run.stderrTail = trimLog(run.stderrTail, chunk.toString()); });
  child.on("error", async (error) => {
    clearTimeout(timer);
    run.status = "failed";
    run.ok = false;
    run.finishedAt = now();
    run.finalMessage = error.message;
    await finishRun(run, notebook, session, error.message, "error");
  });
  child.on("close", async (code) => {
    clearTimeout(timer);
    let finalMessage = "";
    try {
      finalMessage = (await fsp.readFile(outputFile, "utf8")).trim();
      await fsp.unlink(outputFile).catch(() => {});
    } catch {
      finalMessage = "";
    }
    if (!finalMessage) finalMessage = run.stdoutTail.trim() || run.stderrTail.trim() || plugin.emptyOutputMessage || "(Agent returned no output.)";
    run.code = code;
    run.ok = code === 0 && !run.timedOut && run.status !== "cancelled";
    run.status = run.status === "cancelled" ? "cancelled" : run.ok ? "succeeded" : "failed";
    run.finishedAt = now();
    run.finalMessage = finalMessage;
    run.artifacts = await detectArtifacts(run.settings.workdir || ROOT, beforeSnapshot).catch(() => []);
    await finishRun(run, notebook, session, finalMessage, run.ok ? "assistant" : "error");
  });
  child.stdin.end(prompt);
  return run;
}

function stopChild(child) {
  if (!child || child.killed) return;
  try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
  setTimeout(() => {
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }, 2500).unref();
}

function userFacingRunMessage(run, content) {
  if (run.timedOut) {
    const seconds = Math.round((run.settings?.timeoutMs || DEFAULT_TIMEOUT_MS) / 1000);
    return `Agent run timed out after ${seconds}s. The run metadata keeps the CLI stderr tail for diagnostics.`;
  }
  return content;
}

async function finishRun(run, notebook, session, content, role) {
  runningRuns.delete(run.id);
  const sessionRun = (session.runs || []).find((item) => item.id === run.id);
  if (sessionRun) {
    sessionRun.status = run.status;
    sessionRun.finishedAt = run.finishedAt;
  }
  session.messages.push({
    id: id("msg"),
    role,
    content: userFacingRunMessage(run, content),
    createdAt: run.finishedAt || now(),
    meta: { runId: run.id, status: run.status, ok: run.ok, code: run.code, timedOut: run.timedOut },
  });
  session.updatedAt = run.finishedAt || now();
  notebook.updatedAt = session.updatedAt;
  await saveRun(notebook, session, run);
  await saveSession(notebook, session);
}

function escapeHtml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function loginPage(error = "") {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>AIAssitant Login</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f6f8;color:#17202a;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}form{width:min(420px,calc(100vw - 32px));padding:24px;border:1px solid #d6dde5;border-radius:8px;background:white;box-shadow:0 10px 24px rgba(23,32,42,.08)}h1{margin:0 0 16px;font-size:24px}label{display:grid;gap:8px;color:#687685;font-size:14px}input{height:42px;border:1px solid #d6dde5;border-radius:8px;padding:0 12px;font:inherit}button{margin-top:16px;width:100%;height:42px;border:0;border-radius:8px;background:#176b87;color:white;font-weight:700;cursor:pointer}p{min-height:20px;margin:12px 0 0;color:#a84219}</style></head><body><form method="post" action="/login"><h1>AIAssitant</h1><label><span>登录密码</span><input name="password" type="password" autofocus autocomplete="current-password"></label><button type="submit">登录</button><p>${escapeHtml(error)}</p></form></body></html>`;
}

async function readForm(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `https://${req.headers.host}`);
  let rawPath;
  try { rawPath = decodeURIComponent(url.pathname); } catch { sendText(res, 400, "Malformed URL"); return; }
  const safePath = rawPath === "/" ? "/index.html" : rawPath;
  const filePath = path.normalize(path.join(PUBLIC_DIR, safePath));
  const relative = path.relative(PUBLIC_DIR, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) { sendText(res, 403, "Forbidden"); return; }
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error("not a file");
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, securityHeaders({
      "content-type": MIME_TYPES[ext] || "application/octet-stream",
      "content-length": stat.size,
      "cache-control": "no-cache",
    }));
    fs.createReadStream(filePath).pipe(res);
  } catch {
    sendText(res, 404, "Not found");
  }
}

async function handleLogin(req, res) {
  if (req.method === "GET") {
    if (isAuthenticated(req)) { res.writeHead(302, { location: "/" }); res.end(); return; }
    sendHtml(res, 200, loginPage());
    return;
  }
  if (req.method === "POST") {
    const ip = clientIp(req);
    const failure = loginFailures.get(ip);
    if (failure?.lockedUntil && failure.lockedUntil > Date.now()) {
      await audit(req, "login_rate_limited", { lockedUntil: new Date(failure.lockedUntil).toISOString() });
      res.writeHead(429, { "retry-after": Math.ceil((failure.lockedUntil - Date.now()) / 1000) });
      res.end(loginPage("登录失败次数过多，请稍后再试"));
      return;
    }
    const form = await readForm(req);
    if (verifyPassword(String(form.get("password") || ""))) {
      loginFailures.delete(ip);
      await audit(req, "login_success");
      res.writeHead(302, { "set-cookie": makeCookie(crypto.randomBytes(24).toString("base64url")), location: "/" });
      res.end();
      return;
    }
    const current = loginFailures.get(ip) || { count: 0, firstAt: Date.now(), lockedUntil: 0 };
    if (Date.now() - current.firstAt > LOGIN_WINDOW_MS) {
      current.count = 0;
      current.firstAt = Date.now();
      current.lockedUntil = 0;
    }
    current.count += 1;
    if (current.count >= LOGIN_MAX_FAILURES) current.lockedUntil = Date.now() + LOGIN_LOCK_MS;
    loginFailures.set(ip, current);
    await audit(req, "login_failure", { count: current.count, locked: Boolean(current.lockedUntil) });
    sendHtml(res, 401, loginPage("密码错误"));
    return;
  }
  sendText(res, 405, "Method not allowed");
}

async function handleApi(req, res) {
  const url = new URL(req.url, `https://${req.headers.host}`);
  const parts = url.pathname.split("/").filter(Boolean);

  if (req.method === "POST" && url.pathname === "/api/logout") {
    await audit(req, "logout");
    return sendJson(res, 200, { ok: true }, { "set-cookie": clearCookie() });
  }
  if (req.method === "GET" && url.pathname === "/api/state") return sendJson(res, 200, publicState());

  if (req.method === "GET" && url.pathname === "/api/trash") {
    return sendJson(res, 200, {
      notebooks: await listTrashDir("notebooks"),
      sessions: await listTrashDir("sessions"),
    });
  }

  if (req.method === "GET" && url.pathname === "/api/uploads") {
    return sendJson(res, 200, { uploads: await listUploads() });
  }

  if (req.method === "POST" && url.pathname === "/api/uploads") {
    const raw = await readRawBody(req, MAX_UPLOAD_BYTES);
    const files = parseMultipart(raw, req.headers["content-type"]);
    if (!files.length) return sendJson(res, 400, { error: "No files uploaded" });
    const batchId = `${Date.now()}__${id("upload")}`;
    const batchDir = path.join(UPLOADS_DIR, batchId);
    const saved = [];
    await fsp.mkdir(batchDir, { recursive: true });
    for (const file of files) {
      const target = path.join(batchDir, file.relativePath);
      const relative = path.relative(batchDir, target);
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, file.buffer, { mode: 0o600 });
      saved.push({ path: file.relativePath, size: file.buffer.length });
    }
    const meta = { id: batchId, createdAt: now(), files: saved };
    await atomicWriteJson(path.join(batchDir, "upload.json"), meta);
    await audit(req, "upload_create", { uploadId: batchId, files: saved.length });
    return sendJson(res, 201, { upload: meta });
  }

  if (req.method === "PATCH" && url.pathname === "/api/settings") {
    const body = await readBody(req);
    store.settings = sanitizeSettings({ ...store.settings, ...sanitizeSettings(body, true) });
    await writeSettings();
    await audit(req, "settings_update", { agent: store.settings.agent, sandbox: store.settings.sandbox, workdir: store.settings.workdir, model: store.settings.model });
    return sendJson(res, 200, { settings: store.settings });
  }

  if (req.method === "POST" && url.pathname === "/api/notebooks") {
    const body = await readBody(req);
    const timestamp = now();
    const parentId = body.parentId ? String(body.parentId) : null;
    const parent = parentId ? findNotebook(parentId) : null;
    if (parentId && !parent) return sendJson(res, 404, { error: "Parent notebook not found" });
    if (parent?.parentId) return sendJson(res, 400, { error: "Only one child notebook level is supported" });
    const notebook = {
      id: id("nb"),
      parentId,
      title: String(body.title || "Untitled notebook").slice(0, 120),
      notes: String(body.notes || "").slice(0, 20000),
      createdAt: timestamp,
      updatedAt: timestamp,
      sessions: [],
      children: [],
    };
    if (parent) parent.children.unshift(notebook);
    else store.notebooks.unshift(notebook);
    await writeNotebookDeep(notebook);
    await audit(req, "notebook_create", { notebookId: notebook.id, parentId, title: notebook.title });
    return sendJson(res, 201, { notebook });
  }

  if (req.method === "PATCH" && parts[0] === "api" && parts[1] === "notebooks" && parts.length === 3) {
    const notebook = findNotebook(parts[2]);
    if (!notebook) return sendJson(res, 404, { error: "Notebook not found" });
    const body = await readBody(req);
    if (body.title !== undefined) notebook.title = String(body.title).slice(0, 120);
    if (body.notes !== undefined) notebook.notes = String(body.notes).slice(0, 20000);
    notebook.updatedAt = now();
    await writeNotebookMeta(notebook);
    await audit(req, "notebook_update", { notebookId: notebook.id, title: notebook.title });
    return sendJson(res, 200, { notebook });
  }

  if (req.method === "DELETE" && parts[0] === "api" && parts[1] === "notebooks" && parts.length === 3) {
    const notebook = findNotebook(parts[2]);
    if (!notebook) return sendJson(res, 404, { error: "Notebook not found" });
    const subtree = allNotebooks([notebook]);
    const active = subtree.some((item) => item.sessions.some((session) => activeRunForSession(session.id)));
    if (active) return sendJson(res, 409, { error: "Notebook has a running task." });
    const target = await moveToTrash(notebookDir(notebook), "notebook", notebook);
    await removeNotebookRuntime(notebook);
    if (notebook.parentId) {
      const parent = findNotebook(notebook.parentId);
      if (parent) parent.children = (parent.children || []).filter((item) => item.id !== notebook.id);
    } else {
      store.notebooks = store.notebooks.filter((item) => item.id !== notebook.id);
    }
    await audit(req, "notebook_trash", { notebookId: notebook.id, title: notebook.title, trashPath: path.relative(target.startsWith(DATA_DIR) ? DATA_DIR : RUNTIME_DIR, target) });
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "notebooks" && parts[3] === "sessions" && parts.length === 4) {
    const notebook = findNotebook(parts[2]);
    if (!notebook) return sendJson(res, 404, { error: "Notebook not found" });
    const body = await readBody(req);
    const timestamp = now();
    const session = createSessionRecord(body.title || "New chat", timestamp, body.settings || {});
    notebook.sessions.unshift(session);
    notebook.updatedAt = timestamp;
    await saveSession(notebook, session);
    await audit(req, "session_create", { notebookId: notebook.id, sessionId: session.id, title: session.title });
    return sendJson(res, 201, { session });
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "sessions" && parts.length === 3) {
    const found = findSession(parts[2]);
    if (!found) return sendJson(res, 404, { error: "Session not found" });
    return sendJson(res, 200, {
      notebook: { id: found.notebook.id, title: found.notebook.title, notes: found.notebook.notes || "", createdAt: found.notebook.createdAt, updatedAt: found.notebook.updatedAt },
      session: { ...found.session, running: Boolean(activeRunForSession(found.session.id)), effectiveSettings: sessionSettings(found.session), contextPreview: contextPreview(found.notebook, found.session), runs: listSessionRuns(found.session) },
    });
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "sessions" && parts[3] === "messages" && parts[5] === "download" && parts.length === 6) {
    const found = findSession(parts[2]);
    if (!found) return sendJson(res, 404, { error: "Session not found" });
    const message = found.session.messages.find((item) => item.id === parts[4]);
    if (!message) return sendJson(res, 404, { error: "Message not found" });
    if (!["assistant", "error"].includes(message.role)) return sendJson(res, 400, { error: "Only assistant/error answers can be downloaded" });
    await audit(req, "answer_download", { notebookId: found.notebook.id, sessionId: found.session.id, messageId: message.id });
    const text = [
      `# ${found.session.title}`,
      "",
      `- Notebook: ${found.notebook.title}`,
      `- Role: ${message.role}`,
      `- Created: ${message.createdAt}`,
      message.meta?.runId ? `- Run: ${message.meta.runId}` : "",
      "",
      "---",
      "",
      message.content || "",
      "",
    ].filter((line) => line !== "").join("\n");
    return downloadText(res, `${found.session.title}-${message.id}.md`, text);
  }

  if (req.method === "DELETE" && parts[0] === "api" && parts[1] === "sessions" && parts[3] === "message-groups" && parts.length === 5) {
    const found = findSession(parts[2]);
    if (!found) return sendJson(res, 404, { error: "Session not found" });
    if (activeRunForSession(found.session.id)) return sendJson(res, 409, { error: "Session has a running task." });
    const range = messageGroupRange(found.session.messages || [], parts[4]);
    if (!range) return sendJson(res, 404, { error: "Message not found" });
    const removed = found.session.messages.splice(range.start, range.count);
    const timestamp = now();
    found.session.updatedAt = timestamp;
    found.notebook.updatedAt = timestamp;
    await saveSession(found.notebook, found.session);
    await audit(req, "message_group_delete", {
      notebookId: found.notebook.id,
      sessionId: found.session.id,
      messageId: parts[4],
      removedMessages: removed.length,
    });
    return sendJson(res, 200, {
      ok: true,
      removedMessages: removed.length,
      session: {
        ...found.session,
        running: false,
        effectiveSettings: sessionSettings(found.session),
        contextPreview: contextPreview(found.notebook, found.session),
        runs: listSessionRuns(found.session),
      },
    });
  }

  if (req.method === "PATCH" && parts[0] === "api" && parts[1] === "sessions" && parts.length === 3) {
    const found = findSession(parts[2]);
    if (!found) return sendJson(res, 404, { error: "Session not found" });
    const body = await readBody(req);
    if (body.title !== undefined) found.session.title = String(body.title).slice(0, 120);
    if (body.settings !== undefined) found.session.settings = normalizeSessionSettings(body.settings);
    found.session.updatedAt = now();
    await saveSession(found.notebook, found.session);
    await audit(req, "session_update", { notebookId: found.notebook.id, sessionId: found.session.id, title: found.session.title });
    return sendJson(res, 200, { session: found.session });
  }

  if (req.method === "DELETE" && parts[0] === "api" && parts[1] === "sessions" && parts.length === 3) {
    const found = findSession(parts[2]);
    if (!found) return sendJson(res, 404, { error: "Session not found" });
    if (activeRunForSession(found.session.id)) return sendJson(res, 409, { error: "Session has a running task." });
    const target = await moveToTrash(sessionContentDir(found.notebook, found.session), "session", found.session);
    await removeSessionRuntime(found.notebook, found.session);
    found.notebook.sessions = found.notebook.sessions.filter((item) => item.id !== found.session.id);
    found.notebook.updatedAt = now();
    await writeNotebookMeta(found.notebook);
    await audit(req, "session_trash", { notebookId: found.notebook.id, sessionId: found.session.id, title: found.session.title, trashPath: path.relative(target.startsWith(DATA_DIR) ? DATA_DIR : RUNTIME_DIR, target) });
    return sendJson(res, 200, { ok: true, notebookId: found.notebook.id });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "notebooks" && parts[3] === "messages" && parts.length === 4) {
    const notebook = findNotebook(parts[2]);
    if (!notebook) return sendJson(res, 404, { error: "Notebook not found" });
    if (notebook.sessions.some((session) => activeRunForSession(session.id))) return sendJson(res, 409, { error: "Notebook has a running task." });
    const body = await readBody(req);
    const content = String(body.content || "").trim();
    if (!content) return sendJson(res, 400, { error: "Message content is required" });
    const timestamp = now();
    const session = createSessionRecord(content.slice(0, 60) || "New chat", timestamp, body.settings || {});
    notebook.sessions.unshift(session);
    notebook.updatedAt = timestamp;
    const userMessage = { id: id("msg"), role: "user", content: content.slice(0, 200000), createdAt: timestamp };
    session.messages.push(userMessage);
    session.updatedAt = timestamp;
    await saveSession(notebook, session);
    const run = await startAgentRun(notebook, session, userMessage, body.settings || {});
    await audit(req, "message_create", { notebookId: notebook.id, sessionId: session.id, runId: run.id });
    return sendJson(res, 202, { session, userMessage, run: { id: run.id, status: run.status, startedAt: run.startedAt } });
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "sessions" && parts[3] === "messages" && parts.length === 4) {
    const found = findSession(parts[2]);
    if (!found) return sendJson(res, 404, { error: "Session not found" });
    if (activeRunForSession(found.session.id)) return sendJson(res, 409, { error: "This session is already waiting for an agent." });
    const body = await readBody(req);
    const content = String(body.content || "").trim();
    if (!content) return sendJson(res, 400, { error: "Message content is required" });
    const timestamp = now();
    const userMessage = { id: id("msg"), role: "user", content: content.slice(0, 200000), createdAt: timestamp };
    found.session.messages.push(userMessage);
    if (found.session.title === "New chat") found.session.title = content.slice(0, 60);
    found.session.updatedAt = timestamp;
    found.notebook.updatedAt = timestamp;
    await saveSession(found.notebook, found.session);
    const run = await startAgentRun(found.notebook, found.session, userMessage, body.settings || {});
    await audit(req, "message_create", { notebookId: found.notebook.id, sessionId: found.session.id, runId: run.id });
    return sendJson(res, 202, { userMessage, run: { id: run.id, status: run.status, startedAt: run.startedAt } });
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "runs" && parts.length === 3) {
    const running = runningRuns.get(parts[2]);
    const run = running?.run || await loadRunById(parts[2]);
    if (!run) return sendJson(res, 404, { error: "Run not found" });
    return sendJson(res, 200, { run });
  }

  if (req.method === "GET" && parts[0] === "api" && parts[1] === "runs" && parts[3] === "artifacts" && parts[5] === "download" && parts.length === 6) {
    const run = await loadRunById(parts[2]);
    if (!run) return sendJson(res, 404, { error: "Run not found" });
    const artifact = (run.artifacts || []).find((item) => item.id === parts[4]);
    if (!artifact) return sendJson(res, 404, { error: "Artifact not found" });
    const root = path.resolve(run.settings?.workdir || ROOT);
    const file = path.resolve(root, artifact.path);
    const relative = path.relative(root, file);
    if (relative.startsWith("..") || path.isAbsolute(relative) || isSensitivePath(file)) {
      return sendJson(res, 403, { error: "Artifact is outside the allowed download scope" });
    }
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat?.isFile()) return sendJson(res, 404, { error: "Artifact file no longer exists" });
    if (stat.size > MAX_ARTIFACT_SIZE_BYTES) return sendJson(res, 413, { error: "Artifact is too large" });
    await audit(req, "artifact_download", { runId: run.id, artifactId: artifact.id, path: artifact.path });
    return downloadFile(res, file, path.basename(artifact.path));
  }

  if (req.method === "POST" && parts[0] === "api" && parts[1] === "runs" && parts[3] === "cancel" && parts.length === 4) {
    const running = runningRuns.get(parts[2]);
    if (!running) return sendJson(res, 404, { error: "Running task not found" });
    running.run.status = "cancelled";
    running.run.finishedAt = now();
    stopChild(running.child);
    await saveRun(running.notebook, running.session, running.run);
    await audit(req, "run_cancel", { runId: running.run.id, sessionId: running.session.id });
    return sendJson(res, 200, { run: running.run });
  }

  if (req.method === "DELETE" && parts[0] === "api" && parts[1] === "trash" && parts.length === 4) {
    await removeTrashEntry(parts[2], parts[3]);
    await audit(req, "trash_delete", { kind: parts[2], entry: parts[3] });
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: "API route not found" });
}

async function handle(req, res) {
  try {
    const url = new URL(req.url, `https://${req.headers.host}`);
    if (url.pathname === "/favicon.svg") return await serveStatic(req, res);
    if (url.pathname === "/login") return await handleLogin(req, res);
    if (!isAuthenticated(req)) {
      await audit(req, "unauthenticated", { target: url.pathname });
      if (url.pathname.startsWith("/api/")) return sendJson(res, 401, { error: "Authentication required" });
      res.writeHead(302, { location: "/login" });
      res.end();
      return;
    }
    if (url.pathname.startsWith("/api/")) return await handleApi(req, res);
    return await serveStatic(req, res);
  } catch (error) {
    await audit(req, "server_error", { message: error.message || "Internal server error" });
    return sendJson(res, error.statusCode || 500, { error: error.message || "Internal server error" });
  }
}

async function main() {
  await ensureAuth();
  await ensureStore();
  const options = { cert: await fsp.readFile(CERT_FILE), key: await fsp.readFile(KEY_FILE) };
  const server = https.createServer(options, handle);
  server.requestTimeout = 30_000;
  server.headersTimeout = 35_000;
  server.on("tlsClientError", (error, socket) => {
    audit(null, "tls_client_error", {
      ip: socket?.remoteAddress || "unknown",
      message: error.message,
      code: error.code || "",
    });
  });
  server.on("clientError", (error, socket) => {
    audit(null, "client_error", {
      ip: socket?.remoteAddress || "unknown",
      message: error.message,
      code: error.code || "",
    });
  });
  server.listen(PORT, HOST, () => {
    console.log(`AIAssitant server listening at https://${HOST}:${PORT}`);
    console.log(`Data dir: ${DATA_DIR}`);
    console.log(`Runtime dir: ${RUNTIME_DIR}`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
