const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");

class ClassList {
  constructor(element) {
    this.element = element;
    this.classes = new Set();
  }

  add(...names) {
    for (const name of names) this.classes.add(name);
    this.sync();
  }

  remove(...names) {
    for (const name of names) this.classes.delete(name);
    this.sync();
  }

  contains(name) {
    return this.classes.has(name);
  }

  toggle(name, force) {
    const active = force === undefined ? !this.classes.has(name) : Boolean(force);
    if (active) this.classes.add(name);
    else this.classes.delete(name);
    this.sync();
    return active;
  }

  setFromString(value) {
    this.classes = new Set(String(value || "").split(/\s+/).filter(Boolean));
    this.sync();
  }

  sync() {
    this.element.attributes.class = [...this.classes].join(" ");
  }
}

class Element {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.eventListeners = {};
    this.classList = new ClassList(this);
    this._textContent = "";
    this._innerHTML = "";
    this.style = {};
    this.dataset = {};
    this.disabled = false;
    this.value = "";
    this.checked = false;
    this.scrollTop = 0;
    this.scrollHeight = 0;
  }

  set id(value) {
    this.setAttribute("id", value);
  }

  get id() {
    return this.attributes.id || "";
  }

  set className(value) {
    this.classList.setFromString(value);
  }

  get className() {
    return this.attributes.class || "";
  }

  set textContent(value) {
    this._textContent = String(value || "");
    this.children = [];
    this._innerHTML = "";
  }

  get textContent() {
    return this.children.length
      ? this.children.map((child) => child.textContent).join("")
      : this._textContent;
  }

  set innerHTML(value) {
    this._innerHTML = String(value || "");
    this._textContent = "";
    this.children = [];
    parseHtml(this.ownerDocument, this, this._innerHTML);
  }

  get innerHTML() {
    return this._innerHTML;
  }

  append(...items) {
    for (const item of items) {
      if (item instanceof Element) {
        item.parentNode = this;
        this.children.push(item);
      } else if (item !== null && item !== undefined) {
        const text = new Element("#text", this.ownerDocument);
        text.textContent = String(item);
        text.parentNode = this;
        this.children.push(text);
      }
    }
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === "class") this.classList.setFromString(value);
    if (name === "id") this.ownerDocument.elementsById.set(String(value), this);
  }

  getAttribute(name) {
    return this.attributes[name] || null;
  }

  addEventListener(type, listener) {
    this.eventListeners[type] ||= [];
    this.eventListeners[type].push(listener);
  }

  click() {
    for (const listener of this.eventListeners.click || []) listener({ target: this });
  }

  querySelector(selector) {
    return querySelectorAll(this, selector)[0] || null;
  }

  querySelectorAll(selector) {
    return querySelectorAll(this, selector);
  }
}

class Document {
  constructor() {
    this.elementsById = new Map();
    this.body = this.createElement("body");
  }

  createElement(tagName) {
    return new Element(tagName, this);
  }

  querySelector(selector) {
    if (selector.startsWith("#")) return this.elementsById.get(selector.slice(1)) || null;
    return this.body.querySelector(selector);
  }

  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }
}

function parseHtml(document, parent, html) {
  const stack = [parent];
  const tokenRe = /<\/?([a-z0-9-]+)([^>]*)>|([^<]+)/gi;
  let match;
  while ((match = tokenRe.exec(html))) {
    if (match[3]) {
      const text = match[3].trim();
      if (text) stack.at(-1).append(text);
      continue;
    }
    const closing = match[0].startsWith("</");
    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const element = document.createElement(match[1]);
    const attrs = match[2] || "";
    for (const attr of attrs.matchAll(/([a-z0-9-]+)="([^"]*)"/gi)) {
      element.setAttribute(attr[1], attr[2]);
    }
    stack.at(-1).appendChild(element);
    if (!match[0].endsWith("/>")) stack.push(element);
  }
}

function descendants(root) {
  const result = [];
  for (const child of root.children) {
    result.push(child, ...descendants(child));
  }
  return result;
}

function matchesSimple(element, selector) {
  if (selector.startsWith("#")) return element.id === selector.slice(1);
  if (selector.startsWith(".")) {
    return selector.slice(1).split(".").every((className) => element.classList.contains(className));
  }
  if (/^[a-z0-9-]+\.[a-z0-9_-]+$/i.test(selector)) {
    const [tagName, className] = selector.split(".");
    return element.tagName.toLowerCase() === tagName.toLowerCase() && element.classList.contains(className);
  }
  const [tag, pseudo] = selector.split(":");
  if (tag && element.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  if (pseudo === "first-child") return element.parentNode?.children[0] === element;
  if (pseudo === "last-child") return element.parentNode?.children.at(-1) === element;
  return true;
}

function querySelectorAll(root, selector) {
  const parts = selector.trim().split(/\s+/);
  let current = [root];
  for (const part of parts) {
    const next = [];
    for (const item of current) {
      next.push(...descendants(item).filter((element) => matchesSimple(element, part)));
    }
    current = next;
  }
  return current;
}

async function loadApp() {
  const document = new Document();
  const ids = [
    "notebookList", "sessionList", "messageList", "contextPreview", "notebookTitle",
    "notebookNotes", "connectionState", "activeSessionMeta", "runState", "promptInput",
    "composer", "sendBtn", "cancelRunBtn", "toggleDetailsBtn", "logoutBtn",
    "expandActiveNotebookBtn", "expandAllNotebooksBtn", "collapseAllNotebooksBtn",
    "newNotebookBtn", "newChildNotebookBtn", "newSessionBtn", "deleteNotebookBtn",
    "saveNotebookBtn", "saveSettingsBtn", "saveSessionSettingsBtn", "renameSessionBtn",
    "deleteSessionBtn", "refreshTrashBtn", "trashList", "refreshUploadsBtn",
    "uploadForm", "fileUploadInput", "dirUploadInput", "uploadList", "agentInput",
    "modelInput", "reasoningInput", "sandboxInput", "workdirInput", "profileInput",
    "timeoutInput", "searchInput", "overridesInput",
  ];
  for (const id of ids) {
    const element = document.createElement(id === "agentInput" ? "select" : "div");
    element.id = id;
    document.body.appendChild(element);
  }
  const code = await fs.readFile(path.join(ROOT, "public", "app.js"), "utf8");
  const context = {
    document,
    window: {
      localStorage: {
        getItem: () => null,
        setItem: () => {},
      },
      location: {},
    },
    fetch: async () => ({ status: 200, ok: true, json: async () => ({}) }),
    Intl,
    Date,
    FormData: class FormData {},
    setInterval,
    clearInterval,
  };
  vm.createContext(context);
  vm.runInContext(`${code}\nthis.__app = { document, state, currentSettings, applySettings, render, renderMessages, renderNotebookList, expandActiveNotebookPath, expandAllNotebooks, collapseAllNotebooks };`, context);
  return context.__app;
}

test("assistant and error messages render collapsed by default", async () => {
  const app = await loadApp();
  app.state.activeSession = {
    id: "ses_test",
    messages: [
      { id: "msg_user", role: "user", content: "Question", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "msg_assistant", role: "assistant", content: "Answer", createdAt: "2026-01-01T00:01:00.000Z" },
      { id: "msg_error", role: "error", content: "Failure", createdAt: "2026-01-01T00:02:00.000Z" },
    ],
    runDetails: {},
  };

  app.renderMessages();

  assert.equal(app.document.querySelector(".message.user").classList.contains("collapsed"), false);
  assert.equal(app.document.querySelector(".message.assistant").classList.contains("collapsed"), true);
  assert.equal(app.document.querySelector(".message.error").classList.contains("collapsed"), true);
  assert.equal(app.document.querySelector(".message.assistant .collapse-toggle").textContent, "展开回答");
});

test("answer collapse toggle expands and collapses the message", async () => {
  const app = await loadApp();
  app.state.activeSession = {
    id: "ses_test",
    messages: [
      { id: "msg_assistant", role: "assistant", content: "Answer", createdAt: "2026-01-01T00:01:00.000Z" },
    ],
    runDetails: {},
  };

  app.renderMessages();
  const message = app.document.querySelector(".message.assistant");
  const toggle = app.document.querySelector(".message.assistant .collapse-toggle");

  toggle.click();
  assert.equal(message.classList.contains("collapsed"), false);
  assert.equal(toggle.textContent, "折叠回答");

  toggle.click();
  assert.equal(message.classList.contains("collapsed"), true);
  assert.equal(toggle.textContent, "展开回答");
});

test("expanded answer remains expanded after messages re-render", async () => {
  const app = await loadApp();
  app.state.activeSession = {
    id: "ses_test",
    messages: [
      { id: "msg_assistant", role: "assistant", content: "Answer", createdAt: "2026-01-01T00:01:00.000Z" },
    ],
    runDetails: {},
  };

  app.renderMessages();
  app.document.querySelector(".message.assistant .collapse-toggle").click();
  app.renderMessages();

  const message = app.document.querySelector(".message.assistant");
  const toggle = app.document.querySelector(".message.assistant .collapse-toggle");
  assert.equal(message.classList.contains("collapsed"), false);
  assert.equal(toggle.textContent, "折叠回答");
});

test("new answer for a pending run is expanded automatically", async () => {
  const app = await loadApp();
  app.state.pendingExpandRunIds = new Set(["run_new"]);
  app.state.activeSession = {
    id: "ses_test",
    messages: [
      { id: "msg_assistant", role: "assistant", content: "Answer", createdAt: "2026-01-01T00:01:00.000Z", meta: { runId: "run_new" } },
    ],
    runDetails: {},
  };

  app.renderMessages();

  const message = app.document.querySelector(".message.assistant");
  const toggle = app.document.querySelector(".message.assistant .collapse-toggle");
  assert.equal(message.classList.contains("collapsed"), false);
  assert.equal(toggle.textContent, "折叠回答");

  app.renderMessages();
  assert.equal(app.document.querySelector(".message.assistant").classList.contains("collapsed"), false);
});

test("message render preserves scroll position unless asked to follow latest", async () => {
  const app = await loadApp();
  app.state.activeSession = {
    id: "ses_test",
    messages: [
      { id: "msg_user", role: "user", content: "Question", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "msg_assistant", role: "assistant", content: "Answer", createdAt: "2026-01-01T00:01:00.000Z" },
    ],
    runDetails: {},
  };
  const list = app.document.querySelector("#messageList");
  list.scrollTop = 120;
  list.scrollHeight = 900;

  app.renderMessages();
  assert.equal(list.scrollTop, 120);

  app.renderMessages({ followLatest: true });
  assert.equal(list.scrollTop, 900);
});

test("full render preserves message scroll unless explicitly following latest", async () => {
  const app = await loadApp();
  app.state.notebooks = [{ id: "nb_test", title: "Notebook", sessions: [], children: [] }];
  app.state.activeNotebookId = "nb_test";
  app.state.agents = [{ id: "codex", label: "Codex CLI" }];
  app.state.activeSession = {
    id: "ses_test",
    messages: [
      { id: "msg_user", role: "user", content: "Question", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "msg_assistant", role: "assistant", content: "Answer", createdAt: "2026-01-01T00:01:00.000Z" },
    ],
    runs: [],
    runDetails: {},
  };
  const list = app.document.querySelector("#messageList");
  list.scrollTop = 220;
  list.scrollHeight = 1100;

  app.render();
  assert.equal(list.scrollTop, 220);

  app.render({ followLatest: true });
  assert.equal(list.scrollTop, 1100);
});

test("default timeout is 600 seconds", async () => {
  const app = await loadApp();

  app.applySettings({});

  assert.equal(app.document.querySelector("#timeoutInput").value, 600000);
  assert.equal(app.currentSettings().timeoutMs, 600000);
});

test("notebook tree defaults to top level and expands only active path", async () => {
  const app = await loadApp();
  app.state.notebooks = [
    {
      id: "parent_a",
      title: "Parent A",
      sessions: [],
      children: [
        { id: "child_a", title: "Child A", sessions: [], children: [], depth: 1, parentId: "parent_a" },
      ],
    },
    {
      id: "parent_b",
      title: "Parent B",
      sessions: [],
      children: [
        { id: "child_b", title: "Child B", sessions: [], children: [], depth: 1, parentId: "parent_b" },
      ],
    },
  ];

  app.renderNotebookList();
  assert.deepEqual(
    app.document.querySelectorAll(".notebook-item").map((item) => item.querySelector(".item-title").textContent),
    ["Parent A", "Parent B"],
  );

  app.state.activeNotebookId = "child_a";
  app.renderNotebookList();
  assert.deepEqual(
    app.document.querySelectorAll(".notebook-item").map((item) => item.querySelector(".item-title").textContent),
    ["Parent A", "Child A", "Parent B"],
  );
});

test("notebook tree controls expand current and all notebooks", async () => {
  const app = await loadApp();
  app.state.notebooks = [
    {
      id: "parent_a",
      title: "Parent A",
      sessions: [],
      children: [
        { id: "child_a", title: "Child A", sessions: [], children: [], depth: 1, parentId: "parent_a" },
      ],
    },
    {
      id: "parent_b",
      title: "Parent B",
      sessions: [],
      children: [
        { id: "child_b", title: "Child B", sessions: [], children: [], depth: 1, parentId: "parent_b" },
      ],
    },
  ];
  app.state.activeNotebookId = "parent_a";

  app.expandActiveNotebookPath();
  assert.deepEqual(
    app.document.querySelectorAll(".notebook-item").map((item) => item.querySelector(".item-title").textContent),
    ["Parent A", "Child A", "Parent B"],
  );

  app.expandAllNotebooks();
  assert.deepEqual(
    app.document.querySelectorAll(".notebook-item").map((item) => item.querySelector(".item-title").textContent),
    ["Parent A", "Child A", "Parent B", "Child B"],
  );

  app.collapseAllNotebooks();
  assert.deepEqual(
    app.document.querySelectorAll(".notebook-item").map((item) => item.querySelector(".item-title").textContent),
    ["Parent A", "Parent B"],
  );
});
