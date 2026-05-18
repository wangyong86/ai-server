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

test("repo stores named notebooks while session markdown lives in runtime", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aiassitant-layout-"));
  t.after(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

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
  const cookie = login.headers["set-cookie"][0].split(";")[0];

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

  assert.equal(await exists(path.join(runtimeDir, "sessions", vast.notebook.id, dataEngine.notebook.id, acl.session.id, "ACL.md")), true);
  assert.equal(await exists(path.join(runtimeDir, "sessions", vast.notebook.id, dataEngine.notebook.id, acl.session.id, "session.json")), true);
});
