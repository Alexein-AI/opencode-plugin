// What the tests share: a stand-in for Alexein's API on 127.0.0.1 that keeps each request and
// answers by route, and a scratch home for the hooks script's state. The script runs for real, as
// OpenCode runs it; nothing beyond this computer is reached, and no browser is ever opened.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { SCRIPT } from "../index.js";

export const KEY = "tm_testkey_0123456789abcdef";

/**
 * The hooks script, run so that it searches before a file's first edit in OpenCode: a module in
 * `folder` that sets the opencode host's `editContext` to "pre" and runs the script. claude-plugins
 * owns that setting; once its next sync brings it here, setting it changes nothing.
 */
export function scriptWithEditRecall(folder) {
  const file = path.join(folder, "alexein_hooks_pre.mjs");
  fs.writeFileSync(
    file,
    `import { HOSTS, main } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};\n` +
      `HOSTS.opencode.editContext = "pre";\n` +
      `process.exitCode = await main(process.argv);\n`,
  );
  return file;
}

export const SEARCH = {
  query: "q",
  memories: [
    { type: "known", text: "Prefers tabs over spaces.", ref: "r1" },
    { type: "fact", text: "The billing invoices use MySQL.", ref: "r2" },
  ],
  notes: [],
};
export const PROFILE = { text: "How they asked to be helped:\n- Short answers, no preamble." };

/**
 * The stand-in API. `answers` maps "METHOD /path" to a list of [status, body] given in turn (the
 * last one again once the list runs out); unknown routes answer 404. A personal key, by default.
 */
export async function fakeApi(answers = {}) {
  const routes = {
    "GET /v1/me": [[200, { kind: "key", org: "o", project: "_abcdefghij" }]],
    "POST /v2/memory/profile": [[200, PROFILE]],
    "POST /v2/memory/search": [[200, SEARCH]],
    "POST /v2/memory/add": [[202, {}]],
    ...answers,
  };
  const api = { requests: [] };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const route = `${req.method} ${req.url.split("?")[0]}`;
      api.requests.push({ route, headers: req.headers, body });
      const list = routes[route];
      const [status, answer] = list ? (list.length > 1 ? list.shift() : list[0]) : [404, { error: "no route" }];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  api.url = `http://127.0.0.1:${server.address().port}`;
  api.close = () => new Promise((resolve) => server.close(resolve));
  api.routes = () => api.requests.map((r) => r.route);
  return api;
}

/** A scratch home, and the environment the script runs in: the key in ALEXEIN_API_KEY unless
 *  `key` is false, the stand-in's address, and never a browser sign-in. */
export function scratch(api, { key = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "alexein-opencode-"));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    ALEXEIN_API_URL: api ? api.url : "http://127.0.0.1:9",
    ALEXEIN_SIGN_IN: "0",
    CI: "1",
    ...(key ? { ALEXEIN_API_KEY: KEY } : {}),
  };
  const data = path.join(home, ".alexein", "hooks", "opencode");
  return {
    home,
    env,
    data,
    state: (sid) => JSON.parse(fs.readFileSync(path.join(data, "sessions", `${sid}.json`), "utf8")),
    remove: () => fs.rmSync(home, { recursive: true, force: true }),
  };
}

/** Waits until `check()` is true, for at most `ms`. */
export async function until(check, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/**
 * OpenCode's plugin context as far as this plugin uses it: transforms that run at once on editors
 * the test can read, hooks kept by name for the test to call, an event stream the test pushes to,
 * and synthetic messages kept.
 */
export function fakeContext(directory, { servers = {} } = {}) {
  const hooks = {};
  const mcp = new Map(Object.entries(servers));
  const skills = new Map();
  const commands = [];
  const synthetic = [];
  const disposed = [];
  const waiting = [];
  const queued = [];
  let ended = false;
  const registration = (name) => ({ dispose: async () => disposed.push(name) });
  const ctx = {
    location: { directory },
    mcp: {
      transform: async (edit) => {
        edit({
          list: () => [...mcp.entries()],
          get: (name) => mcp.get(name),
          set: (name, config) => mcp.set(name, config),
          update: () => {},
          remove: (name) => mcp.delete(name),
        });
        return registration("mcp");
      },
    },
    skill: {
      transform: async (edit) => {
        edit({ list: () => [...skills.values()], get: (id) => skills.get(id), add: (s) => skills.set(s.id, s) });
        return registration("skill");
      },
    },
    command: {
      transform: async (edit) => {
        edit({ add: (c) => commands.push(c) });
        return registration("command");
      },
    },
    session: {
      hook: async (name, callback) => {
        hooks[`session.${name}`] = callback;
        return registration(`session.${name}`);
      },
      synthetic: async (input) => {
        synthetic.push(input);
        return {};
      },
    },
    tool: {
      hook: async (name, callback) => {
        hooks[`tool.${name}`] = callback;
        return registration(`tool.${name}`);
      },
    },
    event: {
      subscribe: ({ types, signal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          signal?.addEventListener("abort", () => {
            ended = true;
            waiting.splice(0).forEach((wake) => wake());
          });
          while (!ended) {
            if (!queued.length) await new Promise((wake) => waiting.push(wake));
            while (queued.length) {
              const event = queued.shift();
              if (!types || types.includes(event.type)) yield event;
            }
          }
        },
      }),
    },
  };
  return {
    ctx,
    hooks,
    mcp,
    skills,
    commands,
    synthetic,
    disposed,
    /** An event on the stream, given time to be read. */
    emit: async (event) => {
      queued.push(event);
      waiting.splice(0).forEach((wake) => wake());
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
  };
}
