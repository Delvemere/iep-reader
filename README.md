# agent-starter

Template for Delvemere projects built by scheduled Claude agents: house rules, the run routine, Haiku helpers, a test workflow and the agent-task issue form.

## This project

<!-- Fill in when you create a project from this template. -->

- **What it is:** 
- **Who it is for:** 
- **How to run it:** 
- **How to test it:** `npm test`
- **Files agents may touch:** 

## What's in the template

| Path | Purpose |
| --- | --- |
| `CLAUDE.md` | House rules every agent follows. |
| `.claude/routine.md` | The step-by-step routine each scheduled run follows. |
| `.claude/settings.json` | Sets the model to sonnet and blocks reading `.env` and secrets. |
| `.claude/agents/` | Haiku helpers: `test-runner` and `code-searcher`. |
| `.github/workflows/tests.yml` | Runs `npm test` on every pull request. |
| `.github/workflows/download-files.yml` | Downloads public PDFs from sites in `config/trusted-sites.txt`. See `docs/downloads.md`. |
| `.github/ISSUE_TEMPLATE/agent-task.md` | Issue form for agent tasks. It adds no labels. |

Tests use Node's built-in test runner (`node --test`), so there is nothing to install.
Replace the placeholder `src/greet.js` and `test/greet.test.js` with your own code.

## Using it with agents

Open an issue from the agent-task form. When it is ready, a human adds the `ready` label. Only issues opened by jp-delvemere are picked up.
