#!/usr/bin/env node
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

const sourceData = path.resolve(process.argv[2] || "/home/wy/ai-server/data");
const targetData = path.resolve(process.argv[3] || "/home/wy/ai-server-data");
const runtime = path.resolve(process.argv[4] || "/home/wy/ai-server-runtime");
const repo = process.argv[5] || "default";

const repoDir = path.join(targetData, "repos", repo);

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

async function uniqueDir(parent, baseName) {
  const base = safePathName(baseName);
  for (let index = 1; index < 1000; index += 1) {
    const name = index === 1 ? base : `${base} ${index}`;
    const candidate = path.join(parent, name);
    const stat = await fsp.stat(candidate).catch(() => null);
    if (!stat) return candidate;
  }
  return path.join(parent, `${base} ${Date.now()}`);
}

function yamlEscape(value) {
  return JSON.stringify(value ?? "");
}

function frontmatter(data) {
  return [
    "---",
    ...Object.entries(data).map(([key, value]) => `${key}: ${yamlEscape(value)}`),
    "---",
  ].join("\n");
}

function markdownFence(value) {
  return String(value || "").replaceAll("```", "`\u200b``");
}

function attrEncode(value) {
  return encodeURIComponent(String(value ?? ""));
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

function notebookMarkdown(meta, notes) {
  return [
    frontmatter({
      id: meta.id,
      parentId: meta.parentId || null,
      title: meta.title,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
    }),
    "",
    `# ${meta.title}`,
    "",
    "## Notes",
    "",
    notes || "",
    "",
  ].join("\n");
}

function sessionMarkdown(meta, messages) {
  return [
    frontmatter({
      id: meta.id,
      title: meta.title,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
    }),
    "",
    `# ${meta.title}`,
    "",
    ...messages.map(messageToMarkdown),
    "",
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

function attrDecode(value) {
  try { return decodeURIComponent(String(value || "")); } catch { return String(value || ""); }
}

function unmarkdownFence(value) {
  return String(value || "").replaceAll("`\u200b``", "```");
}

function messagesFromMarkdown(text) {
  const messages = [];
  const re = /<!-- message:([\s\S]*?) -->\s*## [^\n]*\n\n([\s\S]*?)\n<!-- \/message -->/g;
  for (const match of text.matchAll(re)) {
    const attrs = {};
    for (const part of String(match[1] || "").matchAll(/([a-zA-Z0-9_]+)=([^\s]+)/g)) attrs[part[1]] = attrDecode(part[2]);
    const message = {
      id: attrs.id || `msg_${Date.now()}`,
      role: attrs.role || "assistant",
      content: unmarkdownFence(match[2].trimEnd()),
      createdAt: attrs.createdAt || new Date().toISOString(),
    };
    const meta = {};
    if (attrs.runId) meta.runId = attrs.runId;
    if (attrs.status) meta.status = attrs.status;
    if (Object.keys(meta).length) message.meta = meta;
    messages.push(message);
  }
  return messages;
}

async function readJson(file, fallback = null) {
  try { return JSON.parse(await fsp.readFile(file, "utf8")); } catch { return fallback; }
}

async function readText(file, fallback = "") {
  try { return await fsp.readFile(file, "utf8"); } catch { return fallback; }
}

async function writeFile(file, content) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content, { mode: 0o600 });
}

async function markdownFileIn(dir, fallback) {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const entry = entries.find((item) => item.isFile() && item.name.endsWith(".md"));
  return entry ? path.join(dir, entry.name) : path.join(dir, fallback);
}

async function copyIfExists(source, target) {
  try {
    const stat = await fsp.stat(source);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    if (stat.isDirectory()) await fsp.cp(source, target, { recursive: true, force: true });
    else await fsp.copyFile(source, target);
  } catch {}
}

async function archiveLegacyFlatSessionFiles() {
  const sessionsDir = path.join(runtime, "sessions");
  const entries = await fsp.readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
  const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json"));
  if (!files.length) return null;
  const archive = path.join(runtime, `legacy-sessions-${Date.now()}`);
  await fsp.mkdir(archive, { recursive: true });
  for (const entry of files) {
    await fsp.rename(path.join(sessionsDir, entry.name), path.join(archive, entry.name));
  }
  return archive;
}

async function migrateSession(sourceDir, targetRoot, notebookPathIds = []) {
  const meta = await readJson(path.join(sourceDir, "session.json"));
  if (!meta?.id) return 0;
  const text = await readText(path.join(sourceDir, "messages.jsonl"));
  const messages = [];
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") messages.push(parsed);
    } catch {}
  }
  const targetDir = path.join(targetRoot, meta.id);
  await writeFile(path.join(targetDir, `${safePathName(meta.title || "New chat", "session")}.md`), sessionMarkdown(meta, messages));
  await writeFile(path.join(targetDir, "session.json"), `${JSON.stringify({
    id: meta.id,
    notebookId: notebookPathIds.at(-1) || null,
    notebookPathIds,
    title: meta.title,
    updatedAt: meta.updatedAt,
    settings: meta.settings || {},
    runs: meta.runs || [],
  }, null, 2)}\n`);
  const runsDir = path.join(sourceDir, "runs");
  const entries = await fsp.readdir(runsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".json")) {
      await copyIfExists(path.join(runsDir, entry.name), path.join(runtime, "runs", entry.name));
    }
  }
  return 1;
}

async function migrateNotebook(sourceDir, targetRoot, parentId = null) {
  const meta = await readJson(path.join(sourceDir, "notebook.json"));
  if (!meta?.id) return { notebooks: 0, sessions: 0 };
  meta.parentId = parentId;
  const notes = await readText(path.join(sourceDir, "notes.md"));
  const targetDir = await uniqueDir(targetRoot, meta.title || "Untitled notebook");
  await writeFile(path.join(targetDir, `${safePathName(path.basename(targetDir), "notebook")}.md`), notebookMarkdown(meta, notes));
  let sessions = 0;
  const sessionRoot = path.join(sourceDir, "sessions");
  const sessionEntries = await fsp.readdir(sessionRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of sessionEntries) {
    if (entry.isDirectory()) sessions += await migrateSession(path.join(sessionRoot, entry.name), path.join(runtime, "sessions", meta.id), [meta.id]);
  }
  let notebooks = 1;
  const childRoot = path.join(sourceDir, "notebooks");
  const childEntries = await fsp.readdir(childRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of childEntries) {
    if (!entry.isDirectory()) continue;
    const child = await migrateNotebook(path.join(childRoot, entry.name), targetDir, meta.id);
    notebooks += child.notebooks;
    sessions += child.sessions;
  }
  return { notebooks, sessions };
}

async function migrateRepoSession(sourceDir, targetRoot, notebookPathIds) {
  const file = await markdownFileIn(sourceDir, "session.md");
  const text = await readText(file);
  const meta = parseFrontmatter(text);
  if (!meta?.id) return 0;
  const targetDir = path.join(targetRoot, meta.id);
  await writeFile(path.join(targetDir, `${safePathName(meta.title || "New chat", "session")}.md`), sessionMarkdown(meta, messagesFromMarkdown(text)));
  const runtimeMeta = await readJson(path.join(runtime, "sessions", `${meta.id}.json`), {});
  await writeFile(path.join(targetDir, "session.json"), `${JSON.stringify({
    id: meta.id,
    notebookId: notebookPathIds.at(-1) || null,
    notebookPathIds,
    title: meta.title,
    updatedAt: meta.updatedAt,
    settings: runtimeMeta.settings || {},
    runs: runtimeMeta.runs || [],
  }, null, 2)}\n`);
  return 1;
}

async function migrateRepoNotebook(sourceDir, targetRoot, parentId = null, parentPathIds = []) {
  const file = await markdownFileIn(sourceDir, "notebook.md");
  const text = await readText(file);
  const meta = parseFrontmatter(text);
  if (!meta?.id) return { notebooks: 0, sessions: 0 };
  meta.parentId = parentId;
  const title = meta.title || "Untitled notebook";
  const targetDir = await uniqueDir(targetRoot, title);
  const pathIds = [...parentPathIds, meta.id];
  await writeFile(path.join(targetDir, `${safePathName(path.basename(targetDir), "notebook")}.md`), notebookMarkdown(meta, noteBodyFromMarkdown(text)));
  let sessions = 0;
  const sessionRoot = path.join(sourceDir, "sessions");
  const sessionEntries = await fsp.readdir(sessionRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of sessionEntries) {
    if (entry.isDirectory()) sessions += await migrateRepoSession(path.join(sessionRoot, entry.name), path.join(runtime, "sessions", ...pathIds), pathIds);
  }
  let notebooks = 1;
  const childRoot = path.join(sourceDir, "notebooks");
  const childEntries = await fsp.readdir(childRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of childEntries) {
    if (!entry.isDirectory()) continue;
    const child = await migrateRepoNotebook(path.join(childRoot, entry.name), targetDir, meta.id, pathIds);
    notebooks += child.notebooks;
    sessions += child.sessions;
  }
  return { notebooks, sessions };
}

async function main() {
  const oldRepoNotebooks = path.join(repoDir, "notebooks");
  const migratingExistingRepo = await fsp.stat(oldRepoNotebooks).then((stat) => stat.isDirectory()).catch(() => false);
  const nextRepoDir = migratingExistingRepo ? `${repoDir}.next-${Date.now()}` : repoDir;
  await fsp.mkdir(runtime, { recursive: true });
  await copyIfExists(path.join(sourceData, "auth.json"), path.join(runtime, "auth.json"));
  await copyIfExists(path.join(sourceData, "initial-password.txt"), path.join(runtime, "initial-password.txt"));
  await copyIfExists(path.join(sourceData, "config"), path.join(runtime, "config"));
  await copyIfExists(path.join(sourceData, "audit"), path.join(runtime, "audit"));
  await copyIfExists(path.join(sourceData, "uploads"), path.join(runtime, "uploads"));
  await copyIfExists(path.join(sourceData, "trash"), path.join(runtime, "trash"));
  await copyIfExists(path.join(path.dirname(sourceData), "certs"), path.join(runtime, "certs"));
  await copyIfExists(path.join(sourceData, "runs"), path.join(runtime, "runs"));

  let total = { notebooks: 0, sessions: 0 };
  const sourceNotebooks = migratingExistingRepo ? oldRepoNotebooks : path.join(sourceData, "notebooks");
  const entries = await fsp.readdir(sourceNotebooks, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const count = migratingExistingRepo
      ? await migrateRepoNotebook(path.join(sourceNotebooks, entry.name), nextRepoDir, null, [])
      : await migrateNotebook(path.join(sourceNotebooks, entry.name), nextRepoDir, null);
    total.notebooks += count.notebooks;
    total.sessions += count.sessions;
  }
  await writeFile(path.join(nextRepoDir, "repo.md"), [
    frontmatter({ id: repo, title: repo, migratedAt: new Date().toISOString(), sourceData }),
    "",
    `# ${repo}`,
    "",
    `Migrated from ${sourceData}.`,
    "",
  ].join("\n"));
  if (migratingExistingRepo) {
    const backup = `${repoDir}.legacy-${Date.now()}`;
    await fsp.rename(repoDir, backup);
    await fsp.rename(nextRepoDir, repoDir);
    total.backup = backup;
  }
  const legacySessions = await archiveLegacyFlatSessionFiles();
  if (legacySessions) total.legacySessions = legacySessions;
  console.log(JSON.stringify({ sourceData, targetData, runtime, repo, ...total }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
