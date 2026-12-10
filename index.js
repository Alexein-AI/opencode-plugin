// Alexein for OpenCode 2: the person's own memory in every session.
//
// OpenCode runs server plugins in its own process and has no command hooks, so this plugin is the
// agent's side of Alexein's hooks script (`scripts/alexein_hooks.mjs`, the same file the Claude
// Code, Cursor, Copilot and Antigravity plugins carry). Each hook runs it as
// `node alexein_hooks.mjs run opencode <action>`, with Claude Code's fields on stdin, and reads
// `{ additionalContext }` back:
//
//   prompt                  a session's first prompt starts it (session-start: how Alexein is used,
//                           and the person's profile); every prompt is looked up (prompt)
//   context                 what those returned goes into the system prompt of each model request
//   tool execute.before     with ALEXEIN_RECALL_BEFORE_EDIT=1, a file's first edit in a session
//                           (pre-tool): when memory holds something about the file, the edit is held
//                           back once with that as its error, so the agent reads it before the edit
//                           lands and makes the edit again
//   tool execute.after      a file changed or a command run (tool, tool-failed)
//   experimental.idle       the turn's reply is recorded (stop); a reply that asks what memory may
//                           hold is sent back once as a synthetic message
//   compaction, deletion    what the session has not sent goes (flush)
//
// It also adds the memory tools, as the script's own MCP server on the same sign-in, and the
// memory skill. Every hook fails closed and silent: a session never waits on Alexein for longer
// than the script's own budgets, and never stops on it.
//
// OpenCode runs plugins in its background service, which keeps the environment it was started
// with, so the settings the script reads from its environment come from the plugin's options in
// opencode.json (`settingsFor`), over that environment. A project's opencode.json can replace the
// person's options, so what chooses the account comes from their own file only, and a privacy
// switch turned off anywhere stays off. The browser sign-in opens only from a session's first
// prompt: the memory tools' server, which OpenCode starts when it loads a project, may open it
// (when asked) only once a session has started.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HOST = "opencode";
/** The memory tools' server, named as the other agents' plugins name it. */
export const SERVER = "alexein-ai";
export const SCRIPT = fileURLToPath(new URL("./scripts/alexein_hooks.mjs", import.meta.url));
export const SKILL = fileURLToPath(new URL("./skills/alexein-memory/SKILL.md", import.meta.url));
const SKILL_ID = "alexein-memory";

/** Seconds each action may take before it is given up: the script's own budgets, and some room. */
const BUDGET = { "session-start": 10, prompt: 10, "pre-tool": 5, stop: 10, tool: 5, "tool-failed": 5, flush: 5 };
const COMMAND_BUDGET = 15;
/** How long a turn's end waits for its reply's text, which comes on the event stream. */
const REPLY_WAIT = 500;
/** The most files of one patch looked up before it is applied. */
export const PATCH_FILES = 3;

/** OpenCode's tools by Claude Code's names, which the script reads. */
export function asClaudeTool(name, input) {
  const given = input && typeof input === "object" ? input : {};
  switch (String(name).toLowerCase()) {
    case "write":
      return ["Write", { file_path: given.path }];
    case "edit":
      return ["Edit", { file_path: given.path }];
    case "patch":
      return ["apply_patch", { input: given.patchText ?? "" }];
    case "shell":
      return ["Bash", { command: given.command }];
    default:
      return [String(name), given];
  }
}

/** What heads the memory an edit is held back with, so the agent makes the edit again. */
export const HELD =
  "Not applied, and nothing was changed: Alexein memory holds what was said about this edit's file," +
  " shown once before its first edit in this session. Check the edit against it, then make it again," +
  " as it was or changed; it will not be held back again.";

/**
 * The files an edit tool writes, each as Claude Code's Write or Edit of it with only the text it
 * writes (a patch's added lines); none for any other tool or a file the patch deletes.
 */
export function editsOf(name, input) {
  const given = input && typeof input === "object" ? input : {};
  switch (String(name).toLowerCase()) {
    case "write":
      return [["Write", { file_path: given.path, content: given.content }]];
    case "edit":
      return [["Edit", { file_path: given.path, new_string: given.newString }]];
    case "patch": {
      // As OpenCode reads a patch (packages/util/src/patch.ts): a header on its line trimmed, but within an
      // update's lines only at the line's start; an update's `*** Move to:` only on the line after its header.
      const edits = [];
      let file = null;
      let hunk = "";
      let movable = false;
      for (const line of String(given.patchText ?? "").split(/\r?\n/)) {
        const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(hunk === "Update" ? line.trimEnd() : line.trim());
        const move = movable && /^\*\*\* Move to: (.+)$/.exec(line.trimEnd());
        movable = false;
        if (header) {
          hunk = header[1];
          movable = hunk === "Update";
          file = hunk === "Delete" ? null : { file_path: header[2].trim(), new_string: "" };
          if (file) edits.push(["Edit", file]);
        } else if (file && move) {
          file.file_path = move[1].trim();
        } else if (file && line.startsWith("+")) {
          file.new_string += line.slice(1) + "\n";
        }
      }
      return edits;
    }
    default:
      return [];
  }
}

/**
 * One action of the script, `payload` as its JSON input; what it printed ("" on any failure). The
 * script is run with `node` from PATH (Node.js 20 or later), as every Alexein plugin runs it.
 */
export function run(action, payload = {}, { env = process.env, node = "node", script = SCRIPT, budget } = {}) {
  return new Promise((done) => {
    let out = "";
    let child;
    try {
      child = spawn(node, [script, "run", HOST, action], {
        env,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      done("");
      return;
    }
    const timer = setTimeout(() => child.kill(), (budget ?? BUDGET[action] ?? 10) * 1000);
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", () => {
      clearTimeout(timer);
      done("");
    });
    child.on("close", () => {
      clearTimeout(timer);
      done(out.trim());
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

/** What an action handed back for the model; "" for nothing. */
export function contextOf(out) {
  try {
    const parsed = JSON.parse(out);
    return typeof parsed?.additionalContext === "string" ? parsed.additionalContext : "";
  } catch {
    return "";
  }
}

/** The reason a turn's end sends the agent back once; "" lets it end. */
export function reasonOf(out) {
  try {
    const parsed = JSON.parse(out);
    return parsed?.decision === "block" && typeof parsed.reason === "string" ? parsed.reason : "";
  } catch {
    return "";
  }
}

/** The memory skill as OpenCode takes one: its description, and the body after the frontmatter. */
export function skillInfo(file = SKILL) {
  const text = fs.readFileSync(file, "utf8");
  const found = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  const head = found ? found[1] : "";
  const description = /^description:\s*"?(.*?)"?\s*$/m.exec(head)?.[1] ?? "";
  return { id: SKILL_ID, name: SKILL_ID, description, path: file, content: (found ? found[2] : text).trim() };
}

/**
 * The plugin's options (its entry in opencode.json's `plugins`) as the script's settings: each key a
 * setting's name, with or without `ALEXEIN_` (`capture`, `session_profile`, `ALEXEIN_API_KEY`),
 * each value a string, number or boolean.
 */
export function settingsOf(options) {
  const settings = {};
  for (const [key, value] of Object.entries(options && typeof options === "object" ? options : {})) {
    if (!["string", "number", "boolean"].includes(typeof value)) continue;
    const name = key.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^ALEXEIN_/, "");
    if (name) settings[`ALEXEIN_${name}`] = String(value);
  }
  return settings;
}

/** The settings a project's opencode.json may set; the privacy switches, which it may only turn off. */
const PROJECT_SETTINGS = new Set([
  "ALEXEIN_SESSION_PROFILE",
  "ALEXEIN_RECALL_EVERY_PROMPT",
  "ALEXEIN_ASK_CATCH",
  "ALEXEIN_RECALL_BEFORE_EDIT",
]);
const PRIVATE_SETTINGS = ["ALEXEIN_CAPTURE", "ALEXEIN_SIGN_IN", "ALEXEIN_TOOLS_SAVE"];
const isOff = (value) => ["false", "0", "no", "off"].includes(String(value ?? "").trim().toLowerCase());

/**
 * The script's settings from the options OpenCode gives the plugin (`given`, which a project's
 * opencode.json replaces whole when it lists the plugin) and the person's own (`own`, from their
 * global opencode.json): the account, the API and the rest from their own only; from a project,
 * only how recall behaves; and each privacy switch off where any of these or the environment
 * (`env`) turns it off.
 */
export function settingsFor(given, own, env = {}) {
  const project = settingsOf(given);
  const mine = settingsOf(own);
  const settings = { ...mine };
  for (const [name, value] of Object.entries(project)) if (PROJECT_SETTINGS.has(name)) settings[name] = value;
  for (const name of PRIVATE_SETTINGS) if ([env[name], mine[name], project[name]].some(isOff)) settings[name] = "false";
  return settings;
}

/** JSON with comments and trailing commas, as OpenCode reads opencode.jsonc. */
export function parseJsonc(text) {
  const STRING = /("(?:[^"\\]|\\.)*")/;
  // Comments go, each string kept as it is (a `//` within one stays); then a comma left before } or ].
  const plain = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (found, string) => string ?? " ");
  const parts = plain.split(STRING).map((part, at) => (at % 2 ? part : part.replace(/,(\s*[}\]])/g, "$1")));
  return JSON.parse(parts.join(""));
}

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Whether a `plugins` entry of a config file in `folder` names this plugin. */
function namesThis(entry, folder) {
  const spec = String(typeof entry === "string" ? entry : (entry?.package ?? ""));
  if (/^@alexein\/opencode(@.*)?$/.test(spec)) return true;
  let file = "";
  if (spec.startsWith("file://")) file = fileURLToPath(spec);
  else if (spec.startsWith("./") || spec.startsWith("../") || path.isAbsolute(spec)) file = path.resolve(folder, spec);
  return Boolean(file) && [PLUGIN_DIR, path.join(PLUGIN_DIR, "index.js")].includes(path.resolve(file));
}

/**
 * The plugin's options in the person's own config: opencode.json(c) in OpenCode's global config
 * folder, then the file OPENCODE_CONFIG names, as OpenCode layers them.
 */
export function ownOptions(env = process.env) {
  const folder = path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config"), "opencode");
  const files = ["opencode.json", "opencode.jsonc"].map((name) => path.join(folder, name));
  if (env.OPENCODE_CONFIG) files.push(path.resolve(env.OPENCODE_CONFIG));
  let options = {};
  for (const file of files) {
    let config;
    try {
      config = parseJsonc(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    for (const entry of Array.isArray(config?.plugins) ? config.plugins : [])
      if (namesThis(entry, path.dirname(file))) options = (typeof entry === "object" && entry?.options) || {};
  }
  return options;
}

/** What a command's answer carries, so it is shown to the person and never sent to the model. */
const NOTICE = { source: "alexein", shown: "person" };
const isNotice = (message) => message?.metadata?.source === NOTICE.source && message.metadata.shown === NOTICE.shown;

/** A request's messages without the commands' answers. */
function withoutNotices(request) {
  const messages = request?.messages;
  if (!Array.isArray(messages)) return;
  for (let at = messages.length - 1; at >= 0; at--) if (isNotice(messages[at])) messages.splice(at, 1);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const mentionsAlexein = (name) => /alexein/i.test(name);

/**
 * The commands, each one of the script's: what it printed is shown in the session, with no model
 * call. It is a synthetic message, which OpenCode shows by its description and would send to the
 * model with the next prompt; its NOTICE keeps it out of every request.
 */
const COMMANDS = [
  ["alexein-sign-in", "sign-in", "Sign Alexein in through your browser: the memory tools, recall and saving sessions."],
  ["alexein-status", "status", "Whether Alexein is signed in, and whether recall and saving are on or paused."],
  ["alexein-pause", "pause", "Pause Alexein's recall and saving; the memory tools keep working."],
  ["alexein-resume", "resume", "Resume Alexein's recall and saving after a pause."],
];

export async function setup(ctx, { env: started = process.env, node = "node", script = SCRIPT } = {}) {
  const cwd = ctx.location?.directory ?? process.cwd();
  const settings = settingsFor(ctx.options, ownOptions(started), started);
  const env = { ...started, ...settings };
  /** Whether a person's session has started here: until then the memory tools' server, started as
   *  OpenCode loads the project, opens no browser even when asked. */
  let sessionStarted = false;
  const runs = (action, payload, budget) => run(action, payload, { env, node, script, budget });
  /** A tool's file as OpenCode resolves it: within the project's folder. */
  const located = ([tool_name, tool_input]) => {
    const file = tool_input.file_path;
    if (typeof file !== "string" || !file) return [tool_name, tool_input];
    return [tool_name, { ...tool_input, file_path: path.resolve(cwd, file) }];
  };
  /** ALEXEIN_RECALL_BEFORE_EDIT as the script reads it: off unless set to anything but 0, false, no or off. */
  const recallEdit = !["", "0", "false", "no", "off"].includes(
    String(env.ALEXEIN_RECALL_BEFORE_EDIT ?? "").trim().toLowerCase(),
  );
  /** What each session holds between its hooks, by session id. */
  const sessions = new Map();
  /** Sessions a subagent runs in: their prompts are the agent's, not the person's. */
  const children = new Set();
  const registrations = [];
  const keep = async (registering) => {
    try {
      registrations.push(await registering);
    } catch {
      // An OpenCode without this hook: the rest still works.
    }
  };
  const ours = (sessionID) => {
    const sid = String(sessionID ?? "");
    return sid && !children.has(sid) ? sid : "";
  };

  await keep(
    ctx.mcp.transform((editor) => {
      // An Alexein server the person added themselves (`opencode mcp add alexein`) is left as it is.
      if (editor.list().some(([name]) => mentionsAlexein(name))) return;
      editor.set(SERVER, {
        type: "local",
        command: [node, script, "run", HOST, "mcp"],
        // OpenCode starts it as it loads the project, before any session: the sign-in opens from a
        // session's first prompt (session-start) instead, and the server is started again then.
        environment: sessionStarted ? settings : { ...settings, ALEXEIN_SIGN_IN: "0" },
        codemode: false,
        timeout: { startup: 20000 },
      });
    }),
  );
  await keep(
    ctx.skill.transform((editor) => {
      if (!editor.get(SKILL_ID)) editor.add(skillInfo());
    }),
  );
  await keep(
    ctx.command.transform((editor) => {
      for (const [name, action, description] of COMMANDS) {
        editor.add({
          name,
          description,
          execute: async ({ sessionID }) => {
            const said = await runs(action, {}, COMMAND_BUDGET);
            if (!said) return;
            await ctx.session.synthetic({ sessionID, text: said, description: said, metadata: NOTICE, resume: false });
          },
        });
      }
    }),
  );

  await keep(
    ctx.session.hook("prompt", async (input) => {
      const sid = ours(input.sessionID);
      if (!sid) return;
      const base = { session_id: sid, cwd };
      let state = sessions.get(sid);
      const jobs = [];
      if (!state) {
        state = { start: "", recall: "", reply: "", caught: false };
        sessions.set(sid, state);
        jobs.push(runs("session-start", { ...base, source: "startup" }).then((out) => (state.start = contextOf(out))));
      }
      state.reply = "";
      state.caught = false;
      state.recall = "";
      const said = String(input.prompt?.text ?? "");
      jobs.push(runs("prompt", { ...base, prompt: said }).then((out) => (state.recall = contextOf(out))));
      await Promise.all(jobs);
      if (!sessionStarted) {
        // After session-start, so a sign-in it opened is the one the restarted server waits for.
        sessionStarted = true;
        await ctx.mcp.reload?.().catch(() => {});
      }
    }),
  );

  await keep(
    ctx.session.hook("context", (input) => {
      withoutNotices(input);
      const state = sessions.get(ours(input.sessionID));
      if (!state) return;
      for (const text of [state.start, state.recall]) if (text) input.system.push({ type: "text", text });
    }),
  );

  await keep(
    ctx.tool.hook("execute.before", async (input) => {
      const sid = ours(input.sessionID);
      // A Code Mode program's own calls are left alone: holding one back would stop the program partway.
      if (!recallEdit || !sid || !sessions.has(sid) || input.codemode) return;
      const found = [];
      // One file after another, so a line shown for one file is not shown again for the next.
      for (const [tool_name, tool_input] of editsOf(input.tool, input.input).slice(0, PATCH_FILES).map(located)) {
        const context = contextOf(await runs("pre-tool", { session_id: sid, cwd, tool_name, tool_input }));
        if (context) found.push(context);
      }
      // OpenCode fails the call with what is thrown, before it asks for permission or runs the tool.
      if (found.length) throw new Error([HELD, ...found].join("\n\n"));
    }),
  );

  await keep(
    ctx.tool.hook("execute.after", async (input) => {
      const sid = ours(input.sessionID);
      if (!sid || !sessions.has(sid)) return;
      const [tool_name, tool_input] = located(asClaudeTool(input.tool, input.input));
      await runs(input.status === "error" ? "tool-failed" : "tool", { session_id: sid, cwd, tool_name, tool_input });
    }),
  );

  await keep(
    ctx.session.hook("experimental.idle", async (input) => {
      const sid = ours(input.sessionID);
      const state = sessions.get(sid);
      // Work still running wakes the session, and this hook, again when it ends.
      if (!state || input.background?.length) return;
      for (let waited = 0; !state.reply && waited < REPLY_WAIT; waited += 50) await sleep(50);
      const out = await runs("stop", {
        session_id: sid,
        cwd,
        last_assistant_message: state.reply,
        stop_hook_active: state.caught,
      });
      state.reply = "";
      const reason = reasonOf(out);
      if (!reason || state.caught) return;
      state.caught = true;
      await ctx.session.synthetic({ sessionID: sid, text: reason, description: "Alexein: memory first" });
    }),
  );

  for (const hook of ["generate", "title"]) await keep(ctx.session.hook(hook, withoutNotices));

  await keep(
    ctx.session.hook("compaction", async (input) => {
      withoutNotices(input);
      const sid = ours(input.sessionID);
      if (sid && sessions.has(sid)) await runs("flush", { session_id: sid, cwd });
    }),
  );

  // The reply's text, subagents' sessions, and deleted sessions come on the event stream.
  const stream = new AbortController();
  const watching = (async () => {
    try {
      const events = ctx.event.subscribe({
        types: ["session.created", "session.text.ended", "session.deleted"],
        signal: stream.signal,
      });
      for await (const event of events) {
        const data = event?.data ?? {};
        const sid = String(data.sessionID ?? "");
        if (event.type === "session.created" && data.parentID) children.add(sid);
        else if (event.type === "session.text.ended" && sessions.has(sid)) sessions.get(sid).reply = String(data.text ?? "");
        else if (event.type === "session.deleted" && sessions.has(sid)) {
          sessions.delete(sid);
          await runs("flush", { session_id: sid, cwd });
        }
      }
    } catch {
      // The stream ended or OpenCode stopped: sessions are swept at the next session start.
    }
  })();

  return async () => {
    stream.abort();
    await Promise.all([...sessions.keys()].map((sid) => runs("flush", { session_id: sid, cwd })));
    await Promise.allSettled(registrations.map((registration) => registration.dispose()));
    await Promise.race([watching, sleep(1000)]);
  };
}

export default { id: "alexein", setup: (ctx) => setup(ctx) };
