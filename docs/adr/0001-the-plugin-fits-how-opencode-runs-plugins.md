# 1. The plugin is the OpenCode side of one shared hooks script

Status: accepted. Written down on 2026-12-31 from comments in the code.

## Context

OpenCode runs plugins in a background service, which keeps the environment it was started with, so a variable that a
person sets later never reaches the plugin. It starts a plugin's tool server when it loads a project, before anybody
has written. A reply's text comes only on an event stream, and a synthetic message is sent to the model with the next
prompt.

## Decision

Each hook runs the same script that the other agents' plugins carry, with settings from the plugin's options in
`opencode.json`. The tool server starts with the sign-in turned off, and is started again after the first prompt, when
a person is there. What a command prints is marked and removed from every request, so the model never reads it. With
the setting on, a file's first edit is held back once with what memory holds about it, one file at a time, but never
inside a Code Mode program. If this OpenCode does not have a hook, the rest still works, and an Alexein server that
the person added is left alone. When the event stream ends or breaks, the plugin opens it again, after a quarter of a
second at first and up to half a minute while OpenCode refuses it, because without it every later reply is saved empty
and a subagent's session is taken for the person's.

## Where it applies

### `index.js`

- `import { spawn } from "node:child_process";`: Alexein for OpenCode 2: the person's own memory in every session. OpenCode runs server plugins in its own process and has no command hooks, so this plugin is the agent's side of Alexein's hooks script (`scripts/alexein_hooks.mjs`, the same file the Claude Code, Cursor, Copilot and Antigravity plugins carry). Each hook runs it as `node alexein_hooks.mjs run opencode <action>`, with Claude Code's fields on stdin, and reads `{ additionalContext }` back: prompt a session's first prompt starts it (session-start: how Alexein is used, and the person's profile); every prompt is looked up (prompt) context what those returned goes into the system prompt of each model request tool execute.before with ALEXEIN_RECALL_BEFORE_EDIT=1, a file's first edit in a session (pre-tool): when memory holds something about the file, the edit is held back once with that as its error, so the agent reads it before the edit lands and makes the edit again tool execute.after a file changed or a command run (tool, tool-failed) experimental.idle the turn's reply is recorded (stop); a reply that asks what memory may hold is sent back once as a synthetic message compaction, deletion what the session has not sent goes (flush) It also adds the memory tools, as the script's own MCP server on the same sign-in, and the memory skill. Every hook fails closed and silent: a session never waits on Alexein for longer than the script's own budgets, and never stops on it. OpenCode runs plugins in its background service, which keeps the environment it was started with, so the settings the script reads from its environment come from the plugin's options in opencode.json (`settingsFor`), over that environment. A project's opencode.json can replace the person's options, so what chooses the account comes from their own file only, and a privacy switch turned off anywhere stays off. The browser sign-in opens only from a session's first prompt: the memory tools' server, which OpenCode starts when it loads a project, may open it (when asked) only once a session has started.
- `const REPLY_WAIT = 500;`: How long a turn's end waits for its reply's text, which comes on the event stream.
- `const REOPEN_FIRST = 250;`: How soon the event stream is opened again after it ends, doubled each time until an event comes, up to `REOPEN_LAST`.
- `const edits = [];`: As OpenCode reads a patch (packages/util/src/patch.ts): a header on its line trimmed, but within an update's lines only at the line's start; an update's `*** Move to:` only on the line after its header.
- `const COMMANDS = [`: The commands, each one of the script's: what it printed is shown in the session, with no model call. It is a synthetic message, which OpenCode shows by its description and would send to the model with the next prompt; its NOTICE keeps it out of every request.
- `let sessionStarted = false;`: Whether a person's session has started here: until then the memory tools' server, started as OpenCode loads the project, opens no browser even when asked.
- `}`: An OpenCode without this hook: the rest still works.
- `if (editor.list().some(([name]) => mentionsAlexein(name))) return;`: An Alexein server the person added themselves (`opencode mcp add alexein`) is left as it is.
- `environment: sessionStarted ? settings : { ...settings, ALEXEIN_SIGN_IN: "0" },`: OpenCode starts it as it loads the project, before any session: the sign-in opens from a session's first prompt (session-start) instead, and the server is started again then.
- `sessionStarted = true;`: After session-start, so a sign-in it opened is the one the restarted server waits for.
- `if (!recallEdit || !sid || !sessions.has(sid) || input.codemode) return;`: A Code Mode program's own calls are left alone: holding one back would stop the program partway.
- `for (const [tool_name, tool_input] of editsOf(input.tool, input.input).slice(0, PATCH_FILE`: One file after another, so a line shown for one file is not shown again for the next.
- `if (found.length) throw new Error([HELD, ...found].join("\n\n"));`: OpenCode fails the call with what is thrown, before it asks for permission or runs the tool.
- `if (!state || input.background?.length) return;`: Work still running wakes the session, and this hook, again when it ends.

### `tests/plugin.test.mjs`

- `const reads = () => api.routes().filter((route) => route !== "GET /v1/me");`: OpenCode runs plugins in its background service, which keeps the environment it was started with: a variable set in the person's shell later never reaches it. The plugin's options do.
