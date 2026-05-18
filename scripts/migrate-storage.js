#!/usr/bin/env node
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

const sourceData = path.resolve(process.argv[2] || "/home/ec2-user/ai-server/data");
const targetData = path.resolve(process.argv[3] || "/home/ec2-user/ai-server-data");
const runtime = path.resolve(process.argv[4] || "/home/ec2-user/ai-server-runtime");
const repo = process.argv[5] || "default";

const repoDir = path.join(targetData, "repos", repo);
const notebooksDir = path.join(repoDir, "notebooks");

function slug(value) {
  const cleaned = String(value || "untitled")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "untitled";
}

function entityDir(parent, id, title) {
  return path.join(parent, `${id}__${slug(title)}`);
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

async function copyIfExists(source, target) {
  try {
    const stat = await fsp.stat(source);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    if (stat.isDirectory()) await fsp.cp(source, target, { recursive: true, force: true });
    else await fsp.copyFile(source, target);
  } catch {}
}

async function migrateSession(sourceDir, targetRoot) {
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
  const targetDir = entityDir(targetRoot, meta.id, meta.title || "New chat");
  await writeFile(path.join(targetDir, "session.md"), sessionMarkdown(meta, messages));
  await writeFile(path.join(runtime, "sessions", `${meta.id}.json`), `${JSON.stringify({
    id: meta.id,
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
  const targetDir = entityDir(targetRoot, meta.id, meta.title || "Untitled notebook");
  await writeFile(path.join(targetDir, "notebook.md"), notebookMarkdown(meta, notes));
  let sessions = 0;
  const sessionRoot = path.join(sourceDir, "sessions");
  const sessionEntries = await fsp.readdir(sessionRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of sessionEntries) {
    if (entry.isDirectory()) sessions += await migrateSession(path.join(sessionRoot, entry.name), path.join(targetDir, "sessions"));
  }
  let notebooks = 1;
  const childRoot = path.join(sourceDir, "notebooks");
  const childEntries = await fsp.readdir(childRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of childEntries) {
    if (!entry.isDirectory()) continue;
    const child = await migrateNotebook(path.join(childRoot, entry.name), path.join(targetDir, "notebooks"), meta.id);
    notebooks += child.notebooks;
    sessions += child.sessions;
  }
  return { notebooks, sessions };
}

async function main() {
  await fsp.mkdir(notebooksDir, { recursive: true });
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
  const sourceNotebooks = path.join(sourceData, "notebooks");
  const entries = await fsp.readdir(sourceNotebooks, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const count = await migrateNotebook(path.join(sourceNotebooks, entry.name), notebooksDir, null);
    total.notebooks += count.notebooks;
    total.sessions += count.sessions;
  }
  await writeFile(path.join(repoDir, "repo.md"), [
    frontmatter({ id: repo, title: repo, migratedAt: new Date().toISOString(), sourceData }),
    "",
    `# ${repo}`,
    "",
    `Migrated from ${sourceData}.`,
    "",
  ].join("\n"));
  console.log(JSON.stringify({ sourceData, targetData, runtime, repo, ...total }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
