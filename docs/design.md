# AIAssitant Design

Last updated: 2026-05-18

## Architecture

The app is a dependency-free Node.js HTTPS server plus a static single-page frontend.

- `server.js` serves HTTPS, authentication, APIs, file persistence, and generic agent run orchestration.
- `public/` contains the browser UI.
- `public/favicon.svg` is an SVG favicon used by the browser tab/bookmark UI and the in-app brand mark. It is intentionally served without authentication because it contains no user data and lets the login page show the browser icon.
- `agent-plugins/` contains built-in agent CLI adapters. The current built-in adapter is `codex`.
- `/home/wy/ai-server-data` contains long-term content intended for independent management and git sync.
- `/home/wy/ai-server-runtime` contains runtime state such as auth, settings, audit logs, uploads, trash, run metadata, and temporary output.
- `/home/wy/ai-server-src` is the source directory. `/home/wy/ai-server-deploy` is the running deployment directory.
- Agent requests are routed to the selected plugin. The current `codex` plugin executes `codex exec`.
- Runs are asynchronous: message creation returns a run id, and the frontend polls for completion.
- The frontend uses responsive CSS media queries for phone-size screens.
- The right-side detail panel can be collapsed client-side; this affects only layout, not persisted server data.

## Storage Layout

Storage is intentionally file-based and human-readable.

```text
/home/wy/ai-server-data/
  repos/
    default/
      repo.md
      <Notebook title>/
        <Notebook title>.md
        <Session title>/
          <Session title>.md
        <Child notebook title>/
          <Child notebook title>.md
          <Session title>/
            <Session title>.md

/home/wy/ai-server-runtime/
  auth.json
  initial-password.txt
  audit/
    YYYY-MM-DD.log
  config/
    settings.json
  uploads/
    <timestamp>__<batch-id>/
  sessions/
    <notebook-id>/
      <session-id>/
        session.json
        runs/
          <run-id>.json
      <child-notebook-id>/
        <session-id>/
          session.json
          runs/
            <run-id>.json
  run-output/
    <run-id>-last.txt
  corrupt/
    ...
  trash/
    notebooks/
      <timestamp>__<notebook-id>__<slug>/
    sessions/
      <timestamp>__<session-id>__<slug>/
```

## Robustness Model

The service distinguishes core config from recoverable business data.

Core config:

- TLS cert/key files.
- Auth config in `/home/wy/ai-server-runtime/auth.json`, unless bootstrapping from `WEB_PASSWORD`.

Recoverable data:

- Global settings.
- Notebook metadata.
- Notebook notes.
- Session metadata.
- Message logs.
- Run metadata.

If recoverable data is corrupt:

1. Preserve the original corrupt file or directory.
2. Create a readable replacement with recovered metadata where possible.
3. Continue startup.
4. Expose the recovered object in the UI rather than failing the whole service.

## Authentication

Login uses a server-side password hash in `/home/wy/ai-server-runtime/auth.json`.

- Password hash uses Node `crypto.scryptSync`.
- Login issues an `HttpOnly`, `Secure`, `SameSite=Strict` cookie.
- All APIs require authentication.
- The main app redirects unauthenticated users to `/login`.
- Login failures are rate-limited per source IP in memory.
- Audit logs are append-only JSONL files in `/home/wy/ai-server-runtime/audit/YYYY-MM-DD.log`.

## Audit Events

The server records security and operational events that matter for a private web agent:

- `login_success`
- `login_failure`
- `login_rate_limited`
- `logout`
- `unauthenticated`
- `settings_update`
- `notebook_create`
- `notebook_update`
- `session_create`
- `session_update`
- `message_create`
- `message_group_delete`
- `run_cancel`
- `notebook_trash`
- `session_trash`
- `trash_delete`
- `tls_client_error`
- `client_error`
- `answer_download`
- `artifact_download`
- `upload_create`
- `server_error`

Audit logs intentionally avoid storing passwords and message content.

## Trash

Delete actions are soft deletes:

- Deleting a notebook moves the whole notebook directory from the content repo to `/home/wy/ai-server-runtime/trash/notebooks/`.
- Deleting a session moves only that session directory from `/home/wy/ai-server-runtime/sessions/` to `/home/wy/ai-server-runtime/trash/sessions/`.
- Each trash entry includes `trash.json` with deletion metadata and original path.
- Permanent delete removes only directories already under `/home/wy/ai-server-runtime/trash/`.
- There is no restore API yet.

## Agent Plugin Architecture

Agent CLI access is intentionally separated from the HTTP/API layer.

- `agent-plugins/index.js` registers available plugins and exposes their public metadata to the UI.
- Each plugin owns CLI-specific prompt construction, argument construction, executable selection, allowed config override keys, default model/mode metadata, and empty-output wording.
- `server.js` owns shared safety and persistence behavior: authentication, rate limiting, audit logs, run lifecycle, timeout, process termination, workdir allowlist, artifact detection, and file downloads.
- Current plugin: `codex`, implemented in `agent-plugins/codex.js`.

Adding another agent CLI should add a new plugin module and register it in `agent-plugins/index.js`. It should not duplicate authentication, notebook storage, audit logging, trash, upload, or download logic.

## Agent Execution Safety

The browser cannot set arbitrary agent execution policy.

Allowed sandbox values:

- `read-only`
- `workspace-write`

Working directories must be inside `WEB_WORKDIR_ALLOWLIST`, defaulting to the app root.

Allowed config override keys:

- `model_reasoning_effort`
- `model_reasoning_summary`
- `model_verbosity`

Notebook notes and prior messages are inserted into prompts as untrusted context.

Default model/mode configuration:

- agent: `codex`
- model: `gpt-5.5`
- mode: `high`
- Codex plugin mapping: model is passed to Codex CLI as `-m <model>`, while mode is passed as `-c model_reasoning_effort="<mode>"`.

## Data Model

Notebook:

- `id`
- `title`
- `createdAt`
- `updatedAt`
- notes
- a content Markdown file named after the notebook, such as `Vast/Vast.md`

Session:

- `id`
- `title`
- `createdAt`
- `updatedAt`
- `settings`
- message transcript Markdown file named after the session, such as `ACL/ACL.md` in the default data repo
- runtime metadata stored as `session.json`
- runtime run records stored in `runs/`

Question/answer storage:

- The default repo stores user-visible notebook structure, notebook notes, and session question/answer transcripts. It is suitable for git sync.
- Notebook directories are named after notebooks. A root notebook named `Vast` with a child notebook named `DataEngine` is stored as `/home/wy/ai-server-data/repos/default/Vast/Vast.md` and `/home/wy/ai-server-data/repos/default/Vast/DataEngine/DataEngine.md`.
- Session directories are named after sessions. A session named `ACL` under child notebook `DataEngine` is stored as `/home/wy/ai-server-data/repos/default/Vast/DataEngine/ACL/ACL.md`.
- If two sibling notebooks have the same title, the later directory gets a numeric suffix such as `Untitled 2`; front matter still preserves the original title.
- If two sibling sessions have the same title, the later directory gets a numeric suffix such as `ACL 2`; front matter still preserves the original title.
- The conversation transcript for a session is stored in the default repo, not under runtime.
- Runtime session metadata for a root notebook session is stored at `/home/wy/ai-server-runtime/sessions/<notebook-id>/<session-id>/session.json`.
- Runtime session metadata for a child notebook session is stored at `/home/wy/ai-server-runtime/sessions/<parent-notebook-id>/<child-notebook-id>/<session-id>/session.json`.
- The Markdown file has YAML-style JSON-valued front matter followed by message blocks marked with HTML comments.
- Run metadata and artifact references are stored under the runtime session directory in `runs/<run-id>.json`.

Child notebooks:

- Only one child level is supported.
- Child notebook directories live directly under their parent notebook directory in the content repo.
- The public state returns notebooks as a tree with `children`, `parentId`, and `depth`.
- A child notebook can have its own sessions, notes, and runs.
- Deleting a parent notebook moves the parent directory, including child notebooks, to trash.
- Creating a child under another child is rejected.
- If a deleted `Default notebook` is already present in trash, startup does not recreate it merely because no root notebooks remain; the service still creates/maintains the automatic `XTool研发` notebook.

Message:

- `id`
- `role`
- `content`
- `createdAt`
- optional `meta`

Message group deletion:

- Endpoint: `DELETE /api/sessions/:sessionId/message-groups/:messageId`
- The server finds the selected message, walks backward to the nearest user message when possible, then removes that user message and all following non-user messages until the next user message.
- If the selected message has no earlier user message, only the selected non-user group is removed.
- The session must not have a running agent task.
- The operation rewrites `session.md`, updates session/notebook timestamps, and records `message_group_delete` in the audit log without message content.
- Run metadata and artifact records are not deleted by this operation.

Run:

- `id`
- `notebookId`
- `sessionId`
- `userMessageId`
- `status`
- `startedAt`
- `finishedAt`
- `agent`
- `agentLabel`
- `settings`
- stdout/stderr tails
- final message
- artifacts: files created or modified under the allowed workdir during the run

## Downloads

The service supports two scoped download types:

- Session answer download: `GET /api/sessions/:sessionId/messages/:messageId/download`
- Run artifact download: `GET /api/runs/:runId/artifacts/:artifactId/download`

The service does not expose a generic server file browser. Run artifacts are captured by comparing a file snapshot of the run workdir before and after agent execution. Downloads are only allowed for artifact ids recorded in that run metadata.

## Project Sync Notebook

The server maintains a normal notebook named `XTool研发`.

- It contains a session named `需求与设计同步`.
- The session is regenerated from current project documents and implementation history when the server starts and when this feature is changed.
- It includes `docs/requirements.md` and `docs/design.md` as assistant messages so they are visible and downloadable in the web UI.

## Uploads

Uploads are independent from sessions.

- Endpoint: `POST /api/uploads`
- Storage: `/home/wy/ai-server-runtime/uploads/<timestamp>__<batch-id>/`
- Directory uploads preserve client relative paths when the browser provides them.
- Uploaded files do not automatically become notebook notes, messages, agent prompt context, or run artifacts.

## Change Discipline

Every meaningful behavior/storage/API change must update:

- `docs/requirements.md` if user-visible requirements changed.
- `docs/design.md` if architecture, persistence, security, or API behavior changed.

If implementation pressure conflicts with these documents, the documents win until the user explicitly changes the requirement.

## Deployment

Source and deployment are separate.

- Source: `/home/wy/ai-server-src`
- Deploy: `/home/wy/ai-server-deploy`
- Content data: `/home/wy/ai-server-data`
- Runtime data: `/home/wy/ai-server-runtime`

Deployment is performed by `scripts/deploy.sh`. It syncs source to deploy, excludes local data and certificates from source, stops the current listener on port 8443, and starts `node server.js` from the deploy directory with `AIASSITANT_DATA_DIR` and `AIASSITANT_RUNTIME_DIR` pointing to the separated data/runtime roots.
