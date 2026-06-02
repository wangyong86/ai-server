# AIAssitant Development Guide

Last updated: 2026-06-02

## Repository Workflow

- Source code and issue tracking are linked to the remote code repository.
- Make source changes in `/home/wy/ai-server-src`.
- After every source, documentation, or test change, create a focused git commit before moving on to the next task.
- Keep unrelated changes out of the same commit.
- Do not commit user-created notebook/session data unless that data change is explicitly part of the requested work.
- The default data repo is user content. Inspect its changes separately from source changes before committing.
- Deploy runtime updates from `/home/wy/ai-server-src` to `/home/wy/ai-server-deploy`; do not edit deployed files as the source of truth.

## Verification

- Run the smallest verification command that proves the change before committing.
- For server or frontend code changes, run the relevant syntax checks and tests before deploy.
- For documentation-only changes, at minimum inspect the diff and run a whitespace check.

## Commit Messages

- Use concise commit messages that describe the completed change.
- Prefer conventional prefixes already used in this repository, such as `docs:`, `fix:`, `feat:`, or `data:`.
