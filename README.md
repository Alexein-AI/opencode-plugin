# Alexein AI for OpenCode

Gives OpenCode your [Alexein](https://alexein.ai) memory: it searches what you have told Alexein before answering,
and saves new facts as you work, so the next session, and your other apps, pick up where this one left off.

The plugin adds the memory tools, as an MCP server named `alexein-ai` that reaches Alexein at
`https://api.alexein.ai/v1/mcp` with the plugin's own sign-in; a skill, `alexein-memory`, that tells the agent when to
search and when to save; and hooks that bring memory into each session and save it as you work (below). It is for
OpenCode 2, tested with OpenCode 2.5.1, and needs [Node.js](https://nodejs.org) 20 or later on your `PATH`. The full
tool list is at [docs.alexein.ai/mcp/tools](https://docs.alexein.ai/mcp/tools).

## One memory across your AI tools

Alexein is your own memory, not OpenCode's. Connect it to the other AI tools you use too (Claude, ChatGPT, Cursor,
GitHub Copilot, Antigravity and more) and they all share it: a preference you mention in one, a decision you make in
another, or a detail about your project is there in OpenCode the next time it matters, and the other way round. It
also holds what you chose to connect to Alexein, such as Slack, GitHub or email, so answers can come from your team's
conversations and past decisions, not only this chat.

## Install

```
opencode plugin add @alexein/opencode
```

That installs it from npm and adds it to your global settings, for every project. To add it by hand, put it in the
`plugins` list of `~/.config/opencode/opencode.json`:

```json
{
  "plugins": ["@alexein/opencode"]
}
```

If you added Alexein's server yourself before (`opencode mcp add alexein`), the plugin leaves it as it is and adds no
second one; its memory tools then keep their own sign-in. To use the plugin's, remove that entry from `mcp.servers`.

## Settings

OpenCode runs its plugins in a background service that keeps running between sessions, so a variable you set in your
shell does not reach the plugin. Put the plugin's settings in `opencode.json` (or `opencode.jsonc`) instead: replace
`"@alexein/opencode"` in its `plugins` list with an entry that has `options`:

```json
{
  "plugins": [
    { "package": "@alexein/opencode", "options": { "capture": false, "session_profile": false } }
  ]
}
```

OpenCode picks up a change to `opencode.json` by itself; nothing needs restarting. The settings, each described below:
`capture`, `session_profile`, `recall_every_prompt`, `ask_catch`, `recall_before_edit`, `sign_in`, `tools_save`,
`api_url` and `api_key`. Each can also be set as an environment variable (`ALEXEIN_CAPTURE` and so on), which counts
only if it was set when OpenCode's service started; an option in `opencode.json` wins over it.

A project can have an `opencode.json` of its own, and when it lists the plugin, OpenCode gives the plugin that
project's options instead of yours. So the plugin takes each setting from where it is safe:

- **Your account:** `api_key` and `api_url` (and the address of the Alexein app) come only from your own
  `~/.config/opencode/opencode.json`, from `~/.config/alexein/hooks.json`, or from the environment. A project's file
  never chooses whose memory your prompts and sessions go to.
- **Privacy:** `capture`, `sign_in` and `tools_save` are off wherever one of those, or the project's file, turns
  them off. A project can turn them off for itself, never back on.
- **How recall behaves:** `session_profile`, `recall_every_prompt`, `ask_catch` and `recall_before_edit` follow the
  project's file where it sets them, and yours otherwise.

## Sign in

The plugin signs in once, for the memory tools and the hooks together. When you send the first message of a session
while it is not signed in, your browser opens Alexein's sign-in. Sign in (or create a free account at
[memory.alexein.ai](https://memory.alexein.ai)) and select **Allow**; nothing is copied or pasted. Until then the
`alexein-ai` server offers one tool, `alexein_sign_in`, which opens the sign-in again once a session has started; once
you allow it, the memory tools appear by themselves. `/alexein-sign-in` opens it whenever you like. The same sign-in
turns on recall and saving your sessions (below), as the sign-in page says; `"capture": false` stops saving sessions,
while recall and the memory tools keep working. To keep the memory tools read-only (no `memory_add`), set
`"tools_save": false`.

If you leave the sign-in, it opens again at most once a day, three times in all; after **Cancel** it never opens by
itself again. Where OpenCode's service was started over SSH or in CI, or with `"sign_in": false`, no browser opens at
all: there `/alexein-sign-in` and the `alexein_sign_in` tool give an address instead. Open it in a browser on any
computer, sign in and select **Allow**; the page then shows a code, which you give back within 10 minutes with the
command the session shows (`echo <the code> | node ".../alexein_hooks.mjs" run opencode sign-in-code`). If you reach a
service started at your desk from elsewhere (over SSH, or paired with another device), set `"sign_in": false` so a
browser never opens on a screen you are not at; you then sign in with that address, from any computer.

The key a sign-in makes is a personal key labelled **OpenCode · your computer's name**, listed under **My memory ›
Personal keys**, and kept in `~/.alexein/hooks/opencode/`, readable only by you. Instead, a key of your own can go in
`api_key` (a personal key from **My memory › Personal keys**, **Read and write**; see Settings for where to keep it).
It is used only once Alexein says it is a personal key: a project's key (the one your own app uses) would save your
sessions to an app user of that project.

Everything saved can be seen, downloaded and erased in the Alexein app, under **My memory**. To disconnect, remove the
plugin (`opencode plugin remove @alexein/opencode`), or revoke its key (**OpenCode · your computer's name**) under
**My memory › Personal keys**.

## Recall and saving sessions

Until the plugin is signed in, each session starts with a short note on how to use the memory tools, and that recall
is off; nothing is read or sent.

Signed in, or with a key:

- **Profile.** Each session starts with what your memory always holds about you: how you asked to be helped, how you
  write, what you taught an assistant, and what is true now, up to about 2,000 tokens. It waits at most 2 seconds, and
  it is free on every plan. `"session_profile": false` turns it off.
- **Recall.** The first message of each session is looked up in your memory, and the best matches are added to what
  the agent reads for that turn. A later message that turns to a new topic is looked up too, and a reply that ends by
  asking you something memory may hold is sent back once, so the agent looks first. Each adds only what bears on what
  was asked, at most about 600 tokens, waits at most 2.5 seconds, and counts as one retrieval on your plan.
- **Before a file's first edit.** With `"recall_before_edit": true`, memory is also searched before the agent first
  edits a file in a session: the search names the file and up to six names from the edit, such as functions and
  settings, never the file's contents. When memory holds something about the file, that first edit is held back once
  with it, so the agent reads it before anything changes and then makes the edit again; you see a failed edit followed
  by the edit. Each file looked up adds at most about 600 tokens, holds the edit at most 5 seconds, and counts as one
  retrieval. A patch has at most its first three files looked up, one after another, and a line shown for one is not
  shown again for the next: at most three retrievals, about 1,800 tokens and 15 seconds.
- **Saving sessions.** What you ask and the agent's final replies are saved to your memory, with the names of files
  changed and commands run (never their contents or output), five exchanges at a time; what is left goes when the
  session is compacted or deleted, or at a later session start. Anything that looks like a password, key or token is
  removed first. `"capture": false` saves nothing; recall and the memory tools keep working.

`"recall_every_prompt": false` turns off the lookup of later messages and `"ask_catch": false` the check before
asking. `"sign_in": false` never opens a browser: the sign-in gives an address to open instead.

Commands, each answered in the session without a model call. The answer is shown to you only: it is not sent to the
model with your next message.

- `/alexein-pause`: nothing is recorded or sent, and nothing is recalled, until you resume. The memory tools still
  work.
- `/alexein-resume`: turns recall and saving back on.
- `/alexein-sign-in`: opens the browser sign-in now (or, where no browser opens, gives its address).
- `/alexein-status`: whether the plugin is signed in or a key is set, whether recall and saving are on or paused, and
  how many exchanges wait to be sent.

### What it does not do in OpenCode

- **Recall lasts for its turn.** OpenCode's hooks add context to each model request rather than to the conversation,
  so what a message recalled is in view for that message's turn, not the ones after it.
- **Subagents.** Sessions a subagent runs in are not looked up or saved: their messages are the agent's, not yours.

The hooks and the memory tools' server are the same script as the Claude Code plugin's
([claude-plugins](https://github.com/Alexein-AI/claude-plugins)).

## Development

`make test` runs the tests with Node.js alone: the hooks script runs for real against a stand-in for Alexein's API on
`127.0.0.1`, and nothing beyond this computer is reached. `make check` also packs the package as npm would publish it,
without publishing it.

## Help

[docs.alexein.ai](https://docs.alexein.ai) · zainali@alexein.ai · [Privacy](https://alexein.ai/legal/privacy) ·
[Terms](https://alexein.ai/legal/terms)
