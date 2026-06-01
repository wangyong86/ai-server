const state = {
  notebooks: [],
  settings: {},
  agents: [],
  activeNotebookId: null,
  activeSessionId: null,
  activeSession: null,
  trash: { notebooks: [], sessions: [] },
  uploads: [],
  detailsCollapsed: window.localStorage.getItem("aiassitantDetailsCollapsed") === "true",
  expandedAnswers: new Set(),
  pendingExpandRunIds: new Set(),
  expandedNotebooks: new Set(),
  notebookTreeMode: "active",
  activeRunId: null,
  polling: null,
  sending: false,
};

const el = {
  notebookList: document.querySelector("#notebookList"),
  sessionList: document.querySelector("#sessionList"),
  messageList: document.querySelector("#messageList"),
  contextPreview: document.querySelector("#contextPreview"),
  notebookTitle: document.querySelector("#notebookTitle"),
  notebookNotes: document.querySelector("#notebookNotes"),
  connectionState: document.querySelector("#connectionState"),
  activeSessionMeta: document.querySelector("#activeSessionMeta"),
  runState: document.querySelector("#runState"),
  promptInput: document.querySelector("#promptInput"),
  composer: document.querySelector("#composer"),
  sendBtn: document.querySelector("#sendBtn"),
  cancelRunBtn: document.querySelector("#cancelRunBtn"),
  toggleDetailsBtn: document.querySelector("#toggleDetailsBtn"),
  logoutBtn: document.querySelector("#logoutBtn"),
  expandActiveNotebookBtn: document.querySelector("#expandActiveNotebookBtn"),
  expandAllNotebooksBtn: document.querySelector("#expandAllNotebooksBtn"),
  collapseAllNotebooksBtn: document.querySelector("#collapseAllNotebooksBtn"),
  newNotebookBtn: document.querySelector("#newNotebookBtn"),
  newChildNotebookBtn: document.querySelector("#newChildNotebookBtn"),
  newSessionBtn: document.querySelector("#newSessionBtn"),
  deleteNotebookBtn: document.querySelector("#deleteNotebookBtn"),
  saveNotebookBtn: document.querySelector("#saveNotebookBtn"),
  saveSettingsBtn: document.querySelector("#saveSettingsBtn"),
  saveSessionSettingsBtn: document.querySelector("#saveSessionSettingsBtn"),
  renameSessionBtn: document.querySelector("#renameSessionBtn"),
  deleteSessionBtn: document.querySelector("#deleteSessionBtn"),
  refreshTrashBtn: document.querySelector("#refreshTrashBtn"),
  trashList: document.querySelector("#trashList"),
  refreshUploadsBtn: document.querySelector("#refreshUploadsBtn"),
  uploadForm: document.querySelector("#uploadForm"),
  fileUploadInput: document.querySelector("#fileUploadInput"),
  dirUploadInput: document.querySelector("#dirUploadInput"),
  uploadList: document.querySelector("#uploadList"),
  agentInput: document.querySelector("#agentInput"),
  modelInput: document.querySelector("#modelInput"),
  reasoningInput: document.querySelector("#reasoningInput"),
  sandboxInput: document.querySelector("#sandboxInput"),
  workdirInput: document.querySelector("#workdirInput"),
  profileInput: document.querySelector("#profileInput"),
  timeoutInput: document.querySelector("#timeoutInput"),
  searchInput: document.querySelector("#searchInput"),
  overridesInput: document.querySelector("#overridesInput"),
};

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {}),
    },
  });
  if (response.status === 401) {
    window.location.href = "/login";
    throw new Error("Authentication required");
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed: ${response.status}`);
  return payload;
}

function formatDate(value) {
  if (!value) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function activeNotebook() {
  return findNotebook(state.activeNotebookId);
}

function flattenNotebooks(notebooks = state.notebooks) {
  const result = [];
  for (const notebook of notebooks || []) {
    result.push(notebook);
    result.push(...flattenNotebooks(notebook.children || []));
  }
  return result;
}

function findNotebook(notebookId) {
  return flattenNotebooks().find((notebook) => notebook.id === notebookId) || null;
}

function currentSettings() {
  return {
    agent: el.agentInput.value,
    model: el.modelInput.value.trim(),
    mode: el.reasoningInput.value,
    sandbox: el.sandboxInput.value,
    workdir: el.workdirInput.value.trim(),
    profile: el.profileInput.value.trim(),
    timeoutMs: Number(el.timeoutInput.value || 600000),
    webSearch: el.searchInput.checked,
    configOverrides: el.overridesInput.value,
  };
}

function applySettings(settings) {
  el.agentInput.value = settings.agent || "codex";
  el.modelInput.value = settings.model || "";
  el.reasoningInput.value = settings.mode || settings.reasoningEffort || "high";
  el.sandboxInput.value = settings.sandbox || "read-only";
  el.workdirInput.value = settings.workdir || "";
  el.profileInput.value = settings.profile || "";
  el.timeoutInput.value = settings.timeoutMs || 600000;
  el.searchInput.checked = Boolean(settings.webSearch);
  el.overridesInput.value = settings.configOverrides || "";
}

function activeRun() {
  return state.activeSession?.runs?.find((run) => run.status === "running") || null;
}

function answerStateKey(message) {
  return `${state.activeSession?.id || "session"}:${message.id}`;
}

function setBusy(value) {
  state.sending = value;
  const running = Boolean(activeRun() || state.activeRunId);
  const notebook = activeNotebook();
  el.sendBtn.disabled = value || running || !notebook;
  el.promptInput.disabled = value || running || !notebook;
  el.cancelRunBtn.disabled = !running;
  el.cancelRunBtn.style.display = running ? "inline-flex" : "none";
  const agent = state.agents.find((item) => item.id === (el.agentInput.value || state.settings.agent)) || { label: "Agent CLI" };
  el.runState.textContent = running ? `${agent.label} 正在运行${state.activeRunId ? ` · ${state.activeRunId}` : ""}` : "";
}

function renderAgentOptions() {
  const selected = el.agentInput.value || state.settings.agent || "codex";
  el.agentInput.innerHTML = "";
  const agents = state.agents.length ? state.agents : [{ id: "codex", label: "Codex CLI" }];
  for (const agent of agents) {
    const option = document.createElement("option");
    option.value = agent.id;
    option.textContent = agent.label;
    el.agentInput.appendChild(option);
  }
  el.agentInput.value = agents.some((agent) => agent.id === selected) ? selected : agents[0].id;
}

function childNotebookIds(notebook) {
  return (notebook.children || []).map((child) => child.id);
}

function notebookPathIds(notebookId, notebooks = state.notebooks, path = []) {
  for (const notebook of notebooks || []) {
    const nextPath = [...path, notebook.id];
    if (notebook.id === notebookId) return nextPath;
    const childPath = notebookPathIds(notebookId, notebook.children || [], nextPath);
    if (childPath.length) return childPath;
  }
  return [];
}

function visibleNotebooks(notebooks = state.notebooks, visible = []) {
  const activePath = notebookPathIds(state.activeNotebookId);
  const expanded = new Set([
    ...state.expandedNotebooks,
    ...activePath.slice(0, -1),
  ]);
  for (const notebook of notebooks || []) {
    visible.push(notebook);
    if (expanded.has(notebook.id)) visibleNotebooks(notebook.children || [], visible);
  }
  return visible;
}

function renderNotebookList() {
  el.notebookList.innerHTML = "";
  for (const notebook of visibleNotebooks()) {
    const hasChildren = Boolean(notebook.children?.length);
    const expanded = state.expandedNotebooks.has(notebook.id) || notebookPathIds(state.activeNotebookId).slice(0, -1).includes(notebook.id);
    const button = document.createElement("button");
    button.className = `notebook-item depth-${notebook.depth || 0}${notebook.id === state.activeNotebookId ? " active" : ""}${hasChildren ? " has-children" : ""}`;
    button.innerHTML = `<span class="item-title"></span><span class="item-meta"></span>`;
    button.querySelector(".item-title").textContent = notebook.title;
    button.querySelector(".item-meta").textContent = `${hasChildren ? expanded ? "▾" : "▸" : "•"} ${notebook.sessions.length} 个会话${hasChildren ? ` · ${childNotebookIds(notebook).length} 子笔记本` : ""}`;
    button.addEventListener("click", () => selectNotebook(notebook.id));
    el.notebookList.appendChild(button);
  }
}

function renderSessionList() {
  const notebook = activeNotebook();
  el.sessionList.innerHTML = "";
  if (!notebook) return;
  for (const session of notebook.sessions) {
    const button = document.createElement("button");
    button.className = `session-item${session.id === state.activeSessionId ? " active" : ""}`;
    button.innerHTML = `<span class="item-title"></span><span class="item-meta"></span>`;
    button.querySelector(".item-title").textContent = session.title;
    button.querySelector(".item-meta").textContent = `${session.messageCount} 条消息 · ${formatDate(session.updatedAt)}${session.running ? " · running" : ""}`;
    button.addEventListener("click", () => selectSession(session.id));
    el.sessionList.appendChild(button);
  }
}

function renderNotebookDetails() {
  const notebook = activeNotebook();
  el.notebookTitle.value = notebook ? notebook.title : "";
  el.notebookNotes.value = notebook ? notebook.notes || "" : "";
  el.newSessionBtn.disabled = !notebook;
  el.newChildNotebookBtn.disabled = !notebook || Boolean(notebook.parentId);
  el.newChildNotebookBtn.title = notebook?.parentId ? "当前只支持二级子笔记本" : "在当前笔记本下新建子笔记本";
  el.saveNotebookBtn.disabled = !notebook;
  el.deleteNotebookBtn.disabled = !notebook;
}

function renderMessages(options = {}) {
  const previousScrollTop = el.messageList.scrollTop;
  el.messageList.innerHTML = "";
  const messages = state.activeSession?.messages || [];
  if (!messages.length) {
    const empty = document.createElement("article");
    empty.className = "message";
    empty.innerHTML = `<div class="message-header"><span>system</span><span></span></div><div class="message-body">这个会话还没有消息。</div>`;
    el.messageList.appendChild(empty);
    return;
  }

  for (const message of messages) {
    const article = document.createElement("article");
    const collapsible = ["assistant", "error"].includes(message.role);
    const stateKey = collapsible ? answerStateKey(message) : "";
    if (collapsible && state.pendingExpandRunIds.has(message.meta?.runId)) {
      state.expandedAnswers.add(stateKey);
      state.pendingExpandRunIds.delete(message.meta.runId);
    }
    const collapsed = collapsible && !state.expandedAnswers.has(stateKey);
    article.className = `message ${message.role}${collapsed ? " collapsed" : ""}`;
    article.innerHTML = `<div class="message-header"><span></span><span></span></div><div class="message-body"></div><div class="artifact-list"></div>`;
    article.querySelector(".message-header span:first-child").textContent = message.role;
    const headerRight = article.querySelector(".message-header span:last-child");
    headerRight.textContent = formatDate(message.createdAt);
    if (!message.id.startsWith("local_")) {
      const deleteButton = document.createElement("button");
      deleteButton.className = "message-action danger-text";
      deleteButton.type = "button";
      deleteButton.textContent = "删除本轮";
      deleteButton.addEventListener("click", () => deleteMessageGroup(message));
      headerRight.append(" · ", deleteButton);
    }
    if (collapsible) {
      const collapseButton = document.createElement("button");
      collapseButton.className = "message-action collapse-toggle";
      collapseButton.type = "button";
      collapseButton.textContent = collapsed ? "展开回答" : "折叠回答";
      collapseButton.addEventListener("click", () => {
        const collapsed = article.classList.toggle("collapsed");
        if (collapsed) state.expandedAnswers.delete(stateKey);
        else state.expandedAnswers.add(stateKey);
        collapseButton.textContent = collapsed ? "展开回答" : "折叠回答";
      });
      headerRight.append(" · ", collapseButton);

      const link = document.createElement("a");
      link.className = "download-link";
      link.href = `/api/sessions/${state.activeSession.id}/messages/${message.id}/download`;
      link.textContent = "下载回答";
      headerRight.append(" · ", link);
    }
    article.querySelector(".message-body").textContent = message.content;
    const artifactList = article.querySelector(".artifact-list");
    const run = state.activeSession?.runDetails?.[message.meta?.runId];
    if (run?.artifacts?.length) {
      artifactList.textContent = "产物：";
      for (const artifact of run.artifacts) {
        const link = document.createElement("a");
        link.className = "download-link";
        link.href = `/api/runs/${run.id}/artifacts/${artifact.id}/download`;
        link.textContent = `${artifact.path} (${Math.ceil(artifact.size / 1024)} KB)`;
        artifactList.appendChild(link);
      }
    }
    el.messageList.appendChild(article);
  }
  el.messageList.scrollTop = options.followLatest ? el.messageList.scrollHeight : previousScrollTop;
}

function renderContextPreview() {
  const preview = state.activeSession?.contextPreview;
  if (!preview) {
    el.contextPreview.textContent = "没有可用上下文。";
    return;
  }
  el.contextPreview.innerHTML = "";
  const summary = document.createElement("div");
  summary.className = "context-summary";
  summary.textContent = `发送最近 ${preview.includedMessages}/${preview.totalMessages} 条消息；省略 ${preview.omittedMessages} 条；笔记${preview.notesIncluded ? "会" : "不会"}包含。`;
  el.contextPreview.appendChild(summary);
  const list = document.createElement("div");
  list.className = "context-list";
  for (const message of preview.messages) {
    const row = document.createElement("div");
    row.textContent = `${message.role} · ${formatDate(message.createdAt)} · ${message.chars} chars`;
    list.appendChild(row);
  }
  el.contextPreview.appendChild(list);
}

function renderTrash() {
  const items = [
    ...(state.trash.notebooks || []),
    ...(state.trash.sessions || []),
  ];
  el.trashList.innerHTML = "";
  if (!items.length) {
    el.trashList.textContent = "回收站为空。";
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "trash-item";
    row.innerHTML = `
      <div>
        <span class="item-title"></span>
        <span class="item-meta"></span>
      </div>
      <button class="text-button danger-text" type="button">永久删除</button>
    `;
    row.querySelector(".item-title").textContent = `${item.type === "notebook" ? "笔记本" : "会话"} · ${item.title}`;
    row.querySelector(".item-meta").textContent = `${formatDate(item.deletedAt)} · ${item.originalPath}`;
    row.querySelector("button").addEventListener("click", () => permanentlyDeleteTrash(item));
    el.trashList.appendChild(row);
  }
}

function renderUploads() {
  el.uploadList.innerHTML = "";
  if (!state.uploads.length) {
    el.uploadList.textContent = "还没有上传。";
    return;
  }
  for (const upload of state.uploads) {
    const item = document.createElement("div");
    item.className = "upload-item";
    const files = (upload.files || []).map((file) => `${file.path} (${Math.ceil(file.size / 1024)} KB)`).join("\n");
    item.innerHTML = `<span class="item-title"></span><span class="item-meta"></span>`;
    item.querySelector(".item-title").textContent = formatDate(upload.createdAt);
    item.querySelector(".item-meta").textContent = files || upload.id;
    el.uploadList.appendChild(item);
  }
}

function renderMeta() {
  const session = state.activeSession;
  const notebook = activeNotebook();
  const agent = state.agents.find((item) => item.id === (session?.effectiveSettings?.agent || state.settings.agent)) || { label: "Codex CLI" };
  el.connectionState.textContent = `HTTPS · Authenticated · ${agent.label}`;
  el.activeSessionMeta.textContent = session
    ? `${notebook?.title || ""} / ${session.title} / ${session.messages.length} 条保存消息`
    : "";
}

function render(options = {}) {
  document.body.classList.toggle("details-collapsed", state.detailsCollapsed);
  el.toggleDetailsBtn.textContent = state.detailsCollapsed ? "显示信息" : "隐藏信息";
  renderAgentOptions();
  renderNotebookList();
  renderSessionList();
  renderNotebookDetails();
  renderMessages({ followLatest: Boolean(options.followLatest) });
  renderContextPreview();
  renderTrash();
  renderUploads();
  renderMeta();
  state.activeRunId = activeRun()?.id || state.activeRunId;
  setBusy(state.sending);
}

function toggleDetails() {
  state.detailsCollapsed = !state.detailsCollapsed;
  window.localStorage.setItem("aiassitantDetailsCollapsed", String(state.detailsCollapsed));
  render();
}

async function loadState() {
  const payload = await api("/api/state");
  state.notebooks = payload.notebooks || [];
  state.settings = payload.settings || {};
  state.agents = payload.agents || [];
  if (!state.activeNotebookId && state.notebooks[0]) state.activeNotebookId = state.notebooks[0].id;
  const notebook = activeNotebook();
  if (!state.activeSessionId && notebook?.sessions[0]) state.activeSessionId = notebook.sessions[0].id;
  applySettings(state.settings);
  await loadTrash();
  await loadUploads();
  await loadActiveSession({ followLatest: true });
}

async function loadTrash() {
  state.trash = await api("/api/trash");
  renderTrash();
}

async function loadUploads() {
  const payload = await api("/api/uploads");
  state.uploads = payload.uploads || [];
  renderUploads();
}

async function loadActiveSession(options = {}) {
  if (!state.activeSessionId) {
    state.activeSession = null;
    render();
    return;
  }
  const payload = await api(`/api/sessions/${state.activeSessionId}`);
  state.activeSession = payload.session;
  state.activeSession.runDetails = {};
  const runIds = [...new Set((state.activeSession.messages || []).map((message) => message.meta?.runId).filter(Boolean))];
  await Promise.all(runIds.map(async (runId) => {
    const payload = await api(`/api/runs/${runId}`).catch(() => null);
    if (payload?.run) state.activeSession.runDetails[runId] = payload.run;
  }));
  state.activeRunId = activeRun()?.id || null;
  applySettings(payload.session.effectiveSettings || state.settings);
  render({ followLatest: Boolean(options.followLatest) });
  configurePolling();
}

function configurePolling() {
  if (state.polling) {
    clearInterval(state.polling);
    state.polling = null;
  }
  if (!activeRun()) return;
  state.polling = setInterval(async () => {
    const sessionId = state.activeSessionId;
    await loadActiveSession();
    if (state.activeSessionId !== sessionId && state.polling) {
      clearInterval(state.polling);
      state.polling = null;
    }
  }, 2000);
}

async function selectNotebook(notebookId) {
  state.activeNotebookId = notebookId;
  for (const id of notebookPathIds(notebookId).slice(0, -1)) state.expandedNotebooks.add(id);
  const notebook = activeNotebook();
  state.activeSessionId = notebook?.sessions[0]?.id || null;
  await loadActiveSession({ followLatest: true });
}

function expandActiveNotebookPath() {
  const active = activeNotebook();
  state.expandedNotebooks = new Set(notebookPathIds(state.activeNotebookId).slice(0, -1));
  if (active?.children?.length) state.expandedNotebooks.add(active.id);
  renderNotebookList();
}

function expandAllNotebooks() {
  state.expandedNotebooks = new Set(flattenNotebooks().filter((notebook) => notebook.children?.length).map((notebook) => notebook.id));
  renderNotebookList();
}

function collapseAllNotebooks() {
  state.expandedNotebooks.clear();
  renderNotebookList();
}

async function selectSession(sessionId) {
  state.activeSessionId = sessionId;
  await loadActiveSession({ followLatest: true });
}

async function saveNotebook() {
  const notebook = activeNotebook();
  if (!notebook) return;
  const payload = await api(`/api/notebooks/${notebook.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      title: el.notebookTitle.value.trim() || "Untitled notebook",
      notes: el.notebookNotes.value,
    }),
  });
  Object.assign(notebook, payload.notebook);
  render();
}

async function saveSettings() {
  const payload = await api("/api/settings", {
    method: "PATCH",
    body: JSON.stringify(currentSettings()),
  });
  state.settings = payload.settings;
  applySettings(state.settings);
}

async function saveSessionSettings() {
  if (!state.activeSession) return;
  await api(`/api/sessions/${state.activeSession.id}`, {
    method: "PATCH",
    body: JSON.stringify({ settings: currentSettings() }),
  });
  await loadActiveSession({ followLatest: true });
}

async function createNotebook() {
  await createNotebookWithParent(null);
}

async function createChildNotebook() {
  const parent = activeNotebook();
  if (!parent || parent.parentId) return;
  await createNotebookWithParent(parent.id);
}

async function createNotebookWithParent(parentId) {
  const title = window.prompt("笔记本名称", "New notebook");
  if (title === null) return;
  const payload = await api("/api/notebooks", {
    method: "POST",
    body: JSON.stringify({ title: title.trim() || "New notebook", parentId }),
  });
  if (parentId) {
    const parent = findNotebook(parentId);
    parent.children ||= [];
    parent.children.unshift(payload.notebook);
  } else {
    state.notebooks.unshift(payload.notebook);
  }
  state.activeNotebookId = payload.notebook.id;
  state.activeSessionId = payload.notebook.sessions[0]?.id || null;
  await loadState();
}

async function createSession() {
  const notebook = activeNotebook();
  if (!notebook) return;
  const title = window.prompt("会话名称", "New chat");
  if (title === null) return;
  const payload = await api(`/api/notebooks/${notebook.id}/sessions`, {
    method: "POST",
    body: JSON.stringify({ title: title.trim() || "New chat", settings: currentSettings() }),
  });
  notebook.sessions.unshift({
    ...payload.session,
    messageCount: payload.session.messages.length,
  });
  state.activeSessionId = payload.session.id;
  await loadActiveSession();
}

async function renameSession() {
  if (!state.activeSession) return;
  const title = window.prompt("会话名称", state.activeSession.title);
  if (title === null) return;
  await api(`/api/sessions/${state.activeSession.id}`, {
    method: "PATCH",
    body: JSON.stringify({ title: title.trim() || "New chat" }),
  });
  await loadState();
}

async function deleteNotebook() {
  const notebook = activeNotebook();
  if (!notebook) return;
  if (!window.confirm(`将笔记本「${notebook.title}」移动到回收站？`)) return;
  await api(`/api/notebooks/${notebook.id}`, { method: "DELETE" });
  state.activeNotebookId = null;
  state.activeSessionId = null;
  state.activeSession = null;
  await loadState();
}

async function deleteSession() {
  if (!state.activeSession) return;
  if (!window.confirm(`将会话「${state.activeSession.title}」移动到回收站？`)) return;
  await api(`/api/sessions/${state.activeSession.id}`, { method: "DELETE" });
  state.activeSessionId = null;
  await loadState();
}

async function permanentlyDeleteTrash(item) {
  if (!window.confirm(`永久删除「${item.title}」？此操作不可恢复。`)) return;
  await api(`/api/trash/${item.kind}/${encodeURIComponent(item.entry)}`, { method: "DELETE" });
  await loadTrash();
}

async function uploadFiles(event) {
  event.preventDefault();
  const form = new FormData();
  for (const file of el.fileUploadInput.files) {
    form.append("files", file, file.name);
  }
  for (const file of el.dirUploadInput.files) {
    form.append("files", file, file.webkitRelativePath || file.name);
  }
  if (![...form.keys()].length) return;
  const response = await fetch("/api/uploads", { method: "POST", body: form });
  if (response.status === 401) {
    window.location.href = "/login";
    return;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Upload failed: ${response.status}`);
  el.fileUploadInput.value = "";
  el.dirUploadInput.value = "";
  await loadUploads();
}

async function sendMessage(event) {
  event.preventDefault();
  const sessionId = state.activeSessionId;
  const session = state.activeSession;
  const notebook = activeNotebook();
  if (!notebook || state.sending || activeRun()) return;
  const content = el.promptInput.value.trim();
  if (!content) return;

  await saveNotebook();
  setBusy(true);
  const optimisticUser = {
    id: `local_${Date.now()}`,
    role: "user",
    content,
    createdAt: new Date().toISOString(),
  };
  if (session) session.messages.push(optimisticUser);
  renderMessages();
  el.promptInput.value = "";

  try {
    const endpoint = sessionId ? `/api/sessions/${sessionId}/messages` : `/api/notebooks/${notebook.id}/messages`;
    const payload = await api(endpoint, {
      method: "POST",
      body: JSON.stringify({
        content,
        settings: currentSettings(),
      }),
    });
    state.activeRunId = payload.run.id;
    state.pendingExpandRunIds.add(payload.run.id);
    if (payload.session?.id) state.activeSessionId = payload.session.id;
    await loadActiveSession({ followLatest: true });
  } catch (error) {
    if (session && state.activeSessionId === sessionId) {
      session.messages.push({
        id: `local_error_${Date.now()}`,
        role: "error",
        content: error.message,
        createdAt: new Date().toISOString(),
      });
      renderMessages();
    } else {
      el.runState.textContent = error.message;
    }
  } finally {
    setBusy(false);
  }
}

async function cancelRun() {
  const runId = activeRun()?.id || state.activeRunId;
  if (!runId) return;
  await api(`/api/runs/${runId}/cancel`, { method: "POST", body: "{}" });
  await loadActiveSession({ followLatest: true });
}

async function deleteMessageGroup(message) {
  if (!state.activeSession || activeRun()) return;
  const confirmed = window.confirm("删除这一轮对话？这会从当前 session 的上下文记录中移除该轮消息。");
  if (!confirmed) return;
  await api(`/api/sessions/${state.activeSession.id}/message-groups/${message.id}`, {
    method: "DELETE",
    body: "{}",
  });
  await loadState();
}

async function logout() {
  await api("/api/logout", { method: "POST", body: "{}" }).catch(() => {});
  window.location.href = "/login";
}

el.newNotebookBtn.addEventListener("click", createNotebook);
el.newChildNotebookBtn.addEventListener("click", createChildNotebook);
el.newSessionBtn.addEventListener("click", createSession);
el.deleteNotebookBtn.addEventListener("click", deleteNotebook);
el.saveNotebookBtn.addEventListener("click", saveNotebook);
el.saveSettingsBtn.addEventListener("click", saveSettings);
el.saveSessionSettingsBtn.addEventListener("click", saveSessionSettings);
el.renameSessionBtn.addEventListener("click", renameSession);
el.deleteSessionBtn.addEventListener("click", deleteSession);
el.refreshTrashBtn.addEventListener("click", loadTrash);
el.refreshUploadsBtn.addEventListener("click", loadUploads);
el.uploadForm.addEventListener("submit", uploadFiles);
el.cancelRunBtn.addEventListener("click", cancelRun);
el.toggleDetailsBtn.addEventListener("click", toggleDetails);
el.logoutBtn.addEventListener("click", logout);
el.expandActiveNotebookBtn.addEventListener("click", expandActiveNotebookPath);
el.expandAllNotebooksBtn.addEventListener("click", expandAllNotebooks);
el.collapseAllNotebooksBtn.addEventListener("click", collapseAllNotebooks);
el.composer.addEventListener("submit", sendMessage);
el.notebookTitle.addEventListener("change", saveNotebook);

loadState().catch((error) => {
  el.connectionState.textContent = error.message;
});
