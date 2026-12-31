import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HOST = "opencode";
export const SERVER = "alexein-ai";
export const SCRIPT = fileURLToPath(new URL("./scripts/alexein_hooks.mjs", import.meta.url));
export const SKILL = fileURLToPath(new URL("./skills/alexein-memory/SKILL.md", import.meta.url));
const SKILL_ID = "alexein-memory";

const BUDGET = { "session-start": 10, prompt: 10, "pre-tool": 5, stop: 10, tool: 5, "tool-failed": 5, flush: 5 };
const COMMAND_BUDGET = 15;
const REPLY_WAIT = 500;
const REOPEN_FIRST = 250;
const REOPEN_LAST = 30_000;
export const PATCH_FILES = 3;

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

export const HELD =
  "Not applied, and nothing was changed: Alexein memory holds what was said about this edit's file," +
  " shown once before its first edit in this session. Check the edit against it, then make it again," +
  " as it was or changed; it will not be held back again.";

export function editsOf(name, input) {
  const given = input && typeof input === "object" ? input : {};
  switch (String(name).toLowerCase()) {
    case "write":
      return [["Write", { file_path: given.path, content: given.content }]];
    case "edit":
      return [["Edit", { file_path: given.path, new_string: given.newString }]];
    case "patch": {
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

export function contextOf(out) {
  try {
    const parsed = JSON.parse(out);
    return typeof parsed?.additionalContext === "string" ? parsed.additionalContext : "";
  } catch {
    return "";
  }
}

export function reasonOf(out) {
  try {
    const parsed = JSON.parse(out);
    return parsed?.decision === "block" && typeof parsed.reason === "string" ? parsed.reason : "";
  } catch {
    return "";
  }
}

export function skillInfo(file = SKILL) {
  const text = fs.readFileSync(file, "utf8");
  const found = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  const head = found ? found[1] : "";
  const description = /^description:\s*"?(.*?)"?\s*$/m.exec(head)?.[1] ?? "";
  return { id: SKILL_ID, name: SKILL_ID, description, path: file, content: (found ? found[2] : text).trim() };
}

export function settingsOf(options) {
  const settings = {};
  for (const [key, value] of Object.entries(options && typeof options === "object" ? options : {})) {
    if (!["string", "number", "boolean"].includes(typeof value)) continue;
    const name = key.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^ALEXEIN_/, "");
    if (name) settings[`ALEXEIN_${name}`] = String(value);
  }
  return settings;
}

const PROJECT_SETTINGS = new Set([
  "ALEXEIN_SESSION_PROFILE",
  "ALEXEIN_RECALL_EVERY_PROMPT",
  "ALEXEIN_ASK_CATCH",
  "ALEXEIN_RECALL_BEFORE_EDIT",
]);
const PRIVATE_SETTINGS = ["ALEXEIN_CAPTURE", "ALEXEIN_SIGN_IN", "ALEXEIN_TOOLS_SAVE"];
const isOff = (value) => ["false", "0", "no", "off"].includes(String(value ?? "").trim().toLowerCase());

export function settingsFor(given, own, env = {}) {
  const project = settingsOf(given);
  const mine = settingsOf(own);
  const settings = { ...mine };
  for (const [name, value] of Object.entries(project)) if (PROJECT_SETTINGS.has(name)) settings[name] = value;
  for (const name of PRIVATE_SETTINGS) if ([env[name], mine[name], project[name]].some(isOff)) settings[name] = "false";
  return settings;
}

export function parseJsonc(text) {
  const STRING = /("(?:[^"\\]|\\.)*")/;
  const plain = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (found, string) => string ?? " ");
  const parts = plain.split(STRING).map((part, at) => (at % 2 ? part : part.replace(/,(\s*[}\]])/g, "$1")));
  return JSON.parse(parts.join(""));
}

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

function namesThis(entry, folder) {
  const spec = String(typeof entry === "string" ? entry : (entry?.package ?? ""));
  if (/^@alexein\/opencode(@.*)?$/.test(spec)) return true;
  let file = "";
  if (spec.startsWith("file://")) file = fileURLToPath(spec);
  else if (spec.startsWith("./") || spec.startsWith("../") || path.isAbsolute(spec)) file = path.resolve(folder, spec);
  return Boolean(file) && [PLUGIN_DIR, path.join(PLUGIN_DIR, "index.js")].includes(path.resolve(file));
}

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

const NOTICE = { source: "alexein", shown: "person" };
const isNotice = (message) => message?.metadata?.source === NOTICE.source && message.metadata.shown === NOTICE.shown;

function withoutNotices(request) {
  const messages = request?.messages;
  if (!Array.isArray(messages)) return;
  for (let at = messages.length - 1; at >= 0; at--) if (isNotice(messages[at])) messages.splice(at, 1);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const pause = (ms, signal) =>
  new Promise((done) => {
    if (signal.aborted) return done();
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
      done();
    };
    const timer = setTimeout(wake, ms);
    signal.addEventListener("abort", wake);
  });
const mentionsAlexein = (name) => /alexein/i.test(name);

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
  let sessionStarted = false;
  const runs = (action, payload, budget) => run(action, payload, { env, node, script, budget });
  const located = ([tool_name, tool_input]) => {
    const file = tool_input.file_path;
    if (typeof file !== "string" || !file) return [tool_name, tool_input];
    return [tool_name, { ...tool_input, file_path: path.resolve(cwd, file) }];
  };
  const recallEdit = !["", "0", "false", "no", "off"].includes(
    String(env.ALEXEIN_RECALL_BEFORE_EDIT ?? "").trim().toLowerCase(),
  );
  const sessions = new Map();
  const children = new Set();
  const registrations = [];
  const keep = async (registering) => {
    try {
      registrations.push(await registering);
    } catch {
    }
  };
  const ours = (sessionID) => {
    const sid = String(sessionID ?? "");
    return sid && !children.has(sid) ? sid : "";
  };

  await keep(
    ctx.mcp.transform((editor) => {
      if (editor.list().some(([name]) => mentionsAlexein(name))) return;
      editor.set(SERVER, {
        type: "local",
        command: [node, script, "run", HOST, "mcp"],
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
      if (!recallEdit || !sid || !sessions.has(sid) || input.codemode) return;
      const found = [];
      for (const [tool_name, tool_input] of editsOf(input.tool, input.input).slice(0, PATCH_FILES).map(located)) {
        const context = contextOf(await runs("pre-tool", { session_id: sid, cwd, tool_name, tool_input }));
        if (context) found.push(context);
      }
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

  const stream = new AbortController();
  let reopenIn = REOPEN_FIRST;
  const watch = async () => {
    const events = ctx.event.subscribe({
      types: ["session.created", "session.text.ended", "session.deleted"],
      signal: stream.signal,
    });
    for await (const event of events) {
      reopenIn = REOPEN_FIRST;
      const data = event?.data ?? {};
      const sid = String(data.sessionID ?? "");
      if (event.type === "session.created" && data.parentID) children.add(sid);
      else if (event.type === "session.text.ended" && sessions.has(sid)) sessions.get(sid).reply = String(data.text ?? "");
      else if (event.type === "session.deleted" && sessions.has(sid)) {
        sessions.delete(sid);
        await runs("flush", { session_id: sid, cwd });
      }
    }
  };
  const watching = (async () => {
    while (!stream.signal.aborted && typeof ctx.event?.subscribe === "function") {
      try {
        await watch();
      } catch {
      }
      await pause(reopenIn, stream.signal);
      reopenIn = Math.min(reopenIn * 2, REOPEN_LAST);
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
