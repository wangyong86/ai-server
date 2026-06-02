const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const CERT = "/home/wy/ai-server-runtime/certs/localhost.pem";
const KEY = "/home/wy/ai-server-runtime/certs/localhost-key.pem";

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

function request({ port, method = "GET", path: requestPath, headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "127.0.0.1",
      port,
      path: requestPath,
      method,
      rejectUnauthorized: false,
      headers: {
        "content-length": Buffer.byteLength(body),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function waitForServer(port, child) {
  const started = Date.now();
  while (Date.now() - started < 5000) {
    if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`);
    try {
      const res = await request({ port, path: "/login" });
      if (res.status === 200) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("server did not start");
}

async function jsonRequest(port, cookie, method, requestPath, payload) {
  const res = await request({
    port,
    method,
    path: requestPath,
    headers: {
      cookie,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload || {}),
  });
  assert.ok(res.status >= 200 && res.status < 300, `${method} ${requestPath} returned ${res.status}: ${res.body}`);
  return JSON.parse(res.body || "{}");
}

async function startTestServer(t, tmp, extraEnv = {}) {
  const dataDir = path.join(tmp, "data");
  const runtimeDir = path.join(tmp, "runtime");
  const password = "test-password";
  const port = 19000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [path.join(ROOT, "server.js")], {
    cwd: ROOT,
    env: {
      ...process.env,
      AIASSITANT_DATA_DIR: dataDir,
      AIASSITANT_RUNTIME_DIR: runtimeDir,
      WEB_CERT: CERT,
      WEB_KEY: KEY,
      WEB_PASSWORD: password,
      WEB_HOST: "127.0.0.1",
      WEB_PORT: String(port),
      WEB_WORKDIR_ALLOWLIST: ROOT,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGTERM");
  });
  await waitForServer(port, child);
  const login = await request({
    port,
    method: "POST",
    path: "/login",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `password=${encodeURIComponent(password)}`,
  });
  assert.equal(login.status, 302);
  return {
    port,
    dataDir,
    runtimeDir,
    cookie: login.headers["set-cookie"][0].split(";")[0],
  };
}

test("repo stores named notebooks and session markdown while runtime stores metadata", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aiassitant-layout-"));
  t.after(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const { port, dataDir, runtimeDir, cookie } = await startTestServer(t, tmp);

  const vast = await jsonRequest(port, cookie, "POST", "/api/notebooks", { title: "Vast", notes: "Vast notes" });
  assert.equal(vast.notebook.sessions.length, 0);
  const dataEngine = await jsonRequest(port, cookie, "POST", "/api/notebooks", { parentId: vast.notebook.id, title: "DataEngine", notes: "Engine notes" });
  assert.equal(dataEngine.notebook.sessions.length, 0);
  const acl = await jsonRequest(port, cookie, "POST", `/api/notebooks/${dataEngine.notebook.id}/sessions`, { title: "ACL" });

  const repoDir = path.join(dataDir, "repos", "default");
  assert.equal(await exists(path.join(repoDir, "Vast", "Vast.md")), true);
  assert.equal(await exists(path.join(repoDir, "Vast", "DataEngine", "DataEngine.md")), true);
  assert.equal(await exists(path.join(repoDir, "Vast", "notebooks")), false);
  assert.equal(await exists(path.join(repoDir, "Vast", "notebook.md")), false);
  assert.equal(await exists(path.join(repoDir, "Vast", "DataEngine", "sessions")), false);
  assert.equal(await exists(path.join(repoDir, "Vast", "DataEngine", "ACL", "ACL.md")), true);

  assert.equal(await exists(path.join(runtimeDir, "sessions", vast.notebook.id, dataEngine.notebook.id, acl.session.id, "ACL.md")), false);
  assert.equal(await exists(path.join(runtimeDir, "sessions", vast.notebook.id, dataEngine.notebook.id, acl.session.id, "session.json")), true);

  const state = await jsonRequest(port, cookie, "GET", "/api/state");
  const loadedVast = state.notebooks.find((notebook) => notebook.id === vast.notebook.id);
  assert.equal(loadedVast.sessions.length, 0);
  assert.equal(loadedVast.children[0].sessions.length, 1);
});

test("child notebook creation is visible in public state", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aiassitant-child-"));
  t.after(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const { port, cookie } = await startTestServer(t, tmp);
  const parent = await jsonRequest(port, cookie, "POST", "/api/notebooks", { title: "Parent" });
  const child = await jsonRequest(port, cookie, "POST", "/api/notebooks", { parentId: parent.notebook.id, title: "Child" });
  const state = await jsonRequest(port, cookie, "GET", "/api/state");
  const loadedParent = state.notebooks.find((notebook) => notebook.id === parent.notebook.id);
  assert.equal(loadedParent.children.length, 1);
  assert.equal(loadedParent.children[0].id, child.notebook.id);
  assert.equal(loadedParent.children[0].title, "Child");
});

test("legacy runtime session markdown migrates into the data repo", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aiassitant-session-migrate-"));
  t.after(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const dataDir = path.join(tmp, "data");
  const runtimeDir = path.join(tmp, "runtime");
  const notebookDir = path.join(dataDir, "repos", "default", "Vast");
  const legacySessionDir = path.join(runtimeDir, "sessions", "nb_vast", "ses_acl");
  await fs.mkdir(notebookDir, { recursive: true });
  await fs.mkdir(legacySessionDir, { recursive: true });
  await fs.writeFile(path.join(notebookDir, "Vast.md"), [
    "---",
    'id: "nb_vast"',
    "parentId: null",
    'title: "Vast"',
    'createdAt: "2026-01-01T00:00:00.000Z"',
    'updatedAt: "2026-01-01T00:00:00.000Z"',
    "---",
    "",
    "# Vast",
    "",
    "## Notes",
    "",
  ].join("\n"));
  await fs.writeFile(path.join(legacySessionDir, "ACL.md"), [
    "---",
    'id: "ses_acl"',
    'title: "ACL"',
    'createdAt: "2026-01-01T00:00:00.000Z"',
    'updatedAt: "2026-01-01T00:00:00.000Z"',
    "---",
    "",
    "# ACL",
    "",
    "<!-- message:id=msg_1 role=user createdAt=2026-01-01T00%3A00%3A00.000Z -->",
    "",
    "## User",
    "",
    "hello",
    "",
    "<!-- /message -->",
    "",
  ].join("\n"));
  await fs.writeFile(path.join(legacySessionDir, "session.json"), JSON.stringify({
    id: "ses_acl",
    notebookId: "nb_vast",
    notebookPathIds: ["nb_vast"],
    title: "ACL",
    updatedAt: "2026-01-01T00:00:00.000Z",
    settings: {},
    runs: [],
  }, null, 2));

  const { port, cookie } = await startTestServer(t, tmp);
  const state = await jsonRequest(port, cookie, "GET", "/api/state");
  const vast = state.notebooks.find((notebook) => notebook.id === "nb_vast");
  assert.equal(vast.sessions.length, 1);
  assert.equal(vast.sessions[0].id, "ses_acl");
  assert.equal(await exists(path.join(dataDir, "repos", "default", "Vast", "ACL", "ACL.md")), true);
  assert.equal(await exists(path.join(runtimeDir, "sessions", "nb_vast", "ses_acl", "ACL.md")), false);
  assert.equal(await exists(path.join(runtimeDir, "sessions", "nb_vast", "ses_acl", "session.json")), true);
});

test("trashed notebooks are filtered by id on startup", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aiassitant-trash-"));
  t.after(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const dataDir = path.join(tmp, "data");
  const runtimeDir = path.join(tmp, "runtime");
  const notebookDir = path.join(dataDir, "repos", "default", "Default notebook");
  await fs.mkdir(notebookDir, { recursive: true });
  await fs.writeFile(path.join(notebookDir, "Default notebook.md"), [
    "---",
    'id: "nb_deleted"',
    "parentId: null",
    'title: "Default notebook"',
    'createdAt: "2026-01-01T00:00:00.000Z"',
    'updatedAt: "2026-01-01T00:00:00.000Z"',
    "---",
    "",
    "# Default notebook",
    "",
    "## Notes",
    "",
  ].join("\n"));
  const trashDir = path.join(runtimeDir, "trash", "notebooks", "1__nb_deleted__default-notebook");
  await fs.mkdir(trashDir, { recursive: true });
  await fs.writeFile(path.join(trashDir, "trash.json"), JSON.stringify({
    type: "notebook",
    id: "nb_deleted",
    title: "Default notebook",
    deletedAt: "2026-01-02T00:00:00.000Z",
  }, null, 2));

  const { port, cookie } = await startTestServer(t, tmp);
  const state = await jsonRequest(port, cookie, "GET", "/api/state");
  assert.equal(state.notebooks.some((notebook) => notebook.id === "nb_deleted"), false);
});

test("posting to an empty notebook creates a session automatically", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aiassitant-empty-"));
  t.after(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const { port, cookie } = await startTestServer(t, tmp, { AIASSITANT_AGENT_STUB: "1" });
  const notebook = await jsonRequest(port, cookie, "POST", "/api/notebooks", { title: "Empty" });
  assert.equal(notebook.notebook.sessions.length, 0);

  const response = await jsonRequest(port, cookie, "POST", `/api/notebooks/${notebook.notebook.id}/messages`, { content: "hello" });
  assert.equal(response.userMessage.content, "hello");
  assert.ok(response.session.id);
  assert.ok(response.run.id);

  const state = await jsonRequest(port, cookie, "GET", "/api/state");
  const created = state.notebooks.find((item) => item.id === notebook.notebook.id);
  assert.equal(created.sessions.length, 1);
});

test("timed out agent runs store a concise error message", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aiassitant-timeout-"));
  t.after(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const { port, cookie } = await startTestServer(t, tmp, { AIASSITANT_AGENT_STUB_TIMEOUT: "1" });
  const notebook = await jsonRequest(port, cookie, "POST", "/api/notebooks", { title: "Timeout" });
  const response = await jsonRequest(port, cookie, "POST", `/api/notebooks/${notebook.notebook.id}/messages`, { content: "slow request" });
  const session = await jsonRequest(port, cookie, "GET", `/api/sessions/${response.session.id}`);
  const error = session.session.messages.find((message) => message.role === "error");
  assert.match(error.content, /timed out/i);
  assert.doesNotMatch(error.content, /OpenAI Codex v/);
  assert.doesNotMatch(error.content, /Latest user request/);
});

test("legacy 180 second session timeout upgrades to the current default", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aiassitant-timeout-upgrade-"));
  t.after(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const { port, runtimeDir, cookie } = await startTestServer(t, tmp, { AIASSITANT_AGENT_STUB: "1" });
  const notebook = await jsonRequest(port, cookie, "POST", "/api/notebooks", { title: "Timeout upgrade" });
  const session = await jsonRequest(port, cookie, "POST", `/api/notebooks/${notebook.notebook.id}/sessions`, {
    title: "Legacy timeout",
    settings: {
      agent: "codex",
      model: "gpt-5.5",
      mode: "high",
      sandbox: "read-only",
      workdir: ROOT,
      timeoutMs: 180000,
    },
  });

  const response = await jsonRequest(port, cookie, "POST", `/api/sessions/${session.session.id}/messages`, { content: "hello" });
  const runPath = path.join(runtimeDir, "sessions", notebook.notebook.id, session.session.id, "runs", `${response.run.id}.json`);
  const run = JSON.parse(await fs.readFile(runPath, "utf8"));
  assert.equal(run.settings.timeoutMs, 600000);
});
