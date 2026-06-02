# AIAssitant Requirements

Last updated: 2026-05-18

## Product Goal

Build `AIAssitant`, a private HTTPS web interface that behaves like a lightweight Gemini-style chat workspace while forwarding assistant work to a pluggable agent CLI. The first built-in agent CLI plugin is Codex CLI.

## Historical Requirements

1. Serve an HTTPS web server on this machine, initially for a static "helllo world" page.
2. Replace the static page with a web app that forwards page requests to an agent CLI.
3. Provide notebooks. A notebook can contain multiple sessions.
4. Save and display session context.
5. Provide notebook notes. Notebook notes are included as context for agent requests.
6. Provide a graphical subset of agent CLI settings such as agent selection, model, mode, sandbox, working directory, profile, web search, timeout, and safe config overrides.
7. Install Superpowers skills.
8. Use subagents for deep design/code review when requested.
9. Stop the service immediately when requested.
10. The service is private for one user, but it may be exposed on the public instance address.
11. Add preset-password login before reopening the service.
12. Use file storage only. Do not introduce SQLite or another database.
13. Improve robustness: depend only on a minimal core configuration. If non-core data is corrupt, preserve the corrupt file/directory, recover usable data, and continue.
14. Maintain this requirements document and the design document on each meaningful change.
15. If a new requested change conflicts with earlier requirements or design, stop and ask for a decision before implementing.
16. File storage should use a simple directory hierarchy that makes notebooks, sessions, and their relationships obvious for offline reading.
17. The service should have a browser-visible logo/favicon.
18. Add login failure rate limiting and file-based audit logs.
19. Allow deleting sessions and notebooks by moving them into a trash directory first.
20. Provide permanent deletion for items already in trash.
21. The web UI must remain usable on phone-size screens.
22. Allow downloading a single assistant/error answer from a session.
23. Allow downloading files produced or modified by a specific agent run, without exposing arbitrary server file browsing.
24. Maintain a notebook named `XTool研发` with a synchronized session containing the project requirement history, design document, and requirements document.
25. Provide upload of files and directories independent of any notebook/session.
26. The default Codex plugin model should be `gpt-5.5`; the default mode should be `high`.
27. The right-side global/detail information panel should be collapsible.
28. The product name shown in the UI and browser title must be `AIAssitant`, not `Codex Web`.
29. Access to Codex must be implemented as an agent CLI plugin so future agent CLIs can be added through the same interface.
30. Allow deleting one conversation turn inside a session to simplify saved context.
31. Support one child notebook level under a root notebook.
32. A user-deleted `Default notebook` must not be silently recreated on startup.
33. Separate long-term content storage from runtime state.
34. Store long-term content as `repo -> notebook -> child notebook -> session`; session transcripts are git-managed content.
35. Store each session transcript in one append-friendly Markdown file named after the session inside the default data repo.
36. Separate source and deployment directories. Future code changes should be made in the source directory and deployed into the running deployment directory.
37. Manage source code with git when git is available on the host.
38. Follow `docs/development-guide.md`: source and issue tracking are linked to the remote code repository, and every source/documentation/test change must be committed before moving on.

## Current Core Requirements

- The service must require login before serving the app or APIs.
- The login secret must be stored server-side only.
- All state must be stored as ordinary files. Long-term content and runtime state must be separated.
- Long-term content root: `/home/wy/ai-server-data/repos/default`.
- Runtime state root: `/home/wy/ai-server-runtime`.
- Source root: `/home/wy/ai-server-src`.
- Deploy root: `/home/wy/ai-server-deploy`.
- Development workflow rules are documented in `docs/development-guide.md`; every completed source/documentation/test change must be committed.
- Core startup may depend on only:
  - TLS certificate/key files.
  - `/home/wy/ai-server-runtime/auth.json`, or `WEB_PASSWORD` for first-time auth bootstrap.
  - The application source files.
- Notebook/session/message/run data corruption must not prevent startup.
- Corrupt data must be preserved under a `corrupt/` directory or with a `.corrupt.<timestamp>` suffix.
- Recovered placeholder data should be explicit and readable offline.
- The directory structure must be human-readable without special tooling.
- Dangerous agent execution settings must be constrained by server-side allowlists.
- `danger-full-access` must not be available through the web UI/API.
- The browser tab/bookmark icon should use a static asset served from `public/`.
- Login failures must be rate-limited per source IP.
- Security-relevant events must be recorded to file-based audit logs under `/home/wy/ai-server-runtime/audit/`.
- Deleting a notebook or session must preserve its files under `/home/wy/ai-server-runtime/trash/`.
- Permanent deletion must only apply to items already in `/home/wy/ai-server-runtime/trash/`.
- Small screens must avoid horizontal overflow and keep core actions reachable.
- Answer downloads must be scoped to an existing session message.
- Generated-file downloads must be scoped to files detected as created or modified during a specific agent run.
- The `XTool研发` notebook/session must be updated when requirements/design changes are made.
- Uploads must be stored outside session data and must not automatically enter conversation context.
- Default settings must keep agent, model, and mode separate: agent `codex`, model `gpt-5.5`, mode `high`.
- The detail panel collapse state may be kept client-side.
- The Codex integration must remain an implementation detail of the built-in `codex` agent plugin. New agent CLIs should be added by creating additional plugins instead of hardcoding new CLI logic into the HTTP/API layer.
- Deleting one conversation turn from a session should remove the selected user/assistant/error message group from the session Markdown file so future context is shorter. Run metadata and recorded artifacts remain under runtime session storage.
- Child notebooks are limited to one level: root notebook -> child notebook. Deeper nesting is rejected.
- The default repo is git-managed user content. Notebook directories are named with their notebook titles, notebook Markdown files are named with their notebook titles, session directories are named with their session titles, and there is no required `notebooks/` or `sessions/` wrapper directory.
- Session question/answer messages are stored under `/home/wy/ai-server-data/repos/default/<notebook-title>/[<child-notebook-title>/]<session-title>/<session-title>.md`; session metadata is stored under `/home/wy/ai-server-runtime/sessions/<notebook-id>/[<child-notebook-id>/]<session-id>/session.json`, and run metadata is stored under that runtime session directory's `runs/` directory.
- If the trash contains a deleted `Default notebook`, startup should not recreate another Default notebook merely because the root notebook list is empty.
- Deploy updates must copy source code from `/home/wy/ai-server-src` to `/home/wy/ai-server-deploy` and restart the service from the deploy directory.

## Conflict Policy

Before implementing future changes, compare the request against this file and `docs/design.md`.

If a request conflicts with an existing requirement or design decision, ask for clarification instead of silently changing behavior.
