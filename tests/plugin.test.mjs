import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import plugin, {
  asClaudeTool,
  contextOf,
  editsOf,
  HELD,
  HOST,
  PATCH_FILES,
  reasonOf,
  SCRIPT,
  SERVER,
  parseJsonc,
  settingsFor,
  settingsOf,
  setup,
  skillInfo,
} from "../index.js";
import { fakeApi, fakeContext, KEY, PROFILE, scratch, SEARCH, until } from "./helpers.mjs";

const QUESTION = "How did we set up the billing invoices again?";
const LINES_START = "Alexein is connected over MCP. It is this person's own memory";

let api;
let world;
let oc;
let cleanup;

function own(options, { file = "opencode.json", text = null } = {}) {
  const folder = path.join(world.home, ".config", "opencode");
  fs.mkdirSync(folder, { recursive: true });
  const config = { plugins: ["some-other-plugin", { package: "@alexein/opencode", options }] };
  fs.writeFileSync(path.join(folder, file), text ?? JSON.stringify(config));
}

async function load(options = {}) {
  oc = fakeContext("/work/billing", options);
  cleanup = await setup(oc.ctx, { env: world.env });
}

afterEach(async () => {
  if (cleanup) await cleanup();
  cleanup = null;
  if (api) await api.close();
  api = null;
  world?.remove();
});

describe("what it adds", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api);
    await load();
  });

  it("is an OpenCode 2 server plugin", () => {
    assert.equal(plugin.id, "alexein");
    assert.equal(typeof plugin.setup, "function");
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(pkg.name, "@alexein/opencode");
    assert.equal(pkg.exports["."], "./index.js");
    for (const file of pkg.files) assert.ok(fs.existsSync(new URL(`../${file}`, import.meta.url)), file);
  });

  it("adds the memory tools as the hooks script's own server, on the same sign-in", () => {
    assert.deepEqual(oc.mcp.get(SERVER), {
      type: "local",
      command: ["node", SCRIPT, "run", HOST, "mcp"],
      environment: { ALEXEIN_SIGN_IN: "0" },
      codemode: false,
      timeout: { startup: 20000 },
    });
  });

  it("adds the memory skill", () => {
    const skill = oc.skills.get("alexein-memory");
    assert.equal(skill.name, "alexein-memory");
    assert.match(skill.description, /^Alexein is this person's memory across every app they use/);
    assert.ok(skill.content.startsWith("In every conversation about this person or their work, do two things:"));
    assert.ok(!skill.content.includes("name: alexein-memory"));
    assert.deepEqual(skillInfo(), skill);
  });

  it("adds the commands, which answer without a model call", async () => {
    assert.deepEqual(
      oc.commands.map((c) => c.name),
      ["alexein-sign-in", "alexein-status", "alexein-pause", "alexein-resume"],
    );
    await oc.commands.find((c) => c.name === "alexein-status").execute({ sessionID: "s1" });
    assert.equal(oc.synthetic.length, 1);
    assert.match(oc.synthetic[0].text, /Alexein for OpenCode/);
    assert.equal(oc.synthetic[0].description, oc.synthetic[0].text);
    assert.equal(oc.synthetic[0].resume, false);
  });

  it("keeps the commands' answers from the model: they are for the person", async () => {
    await oc.commands.find((c) => c.name === "alexein-status").execute({ sessionID: "s1" });
    const [answer] = oc.synthetic;
    const asked = { role: "user", content: "Which database do the invoices use?" };
    const told = { role: "user", content: answer.text, metadata: answer.metadata };
    for (const hook of ["context", "compaction", "generate", "title"]) {
      const request = { sessionID: "s1", system: [], messages: [told, asked], options: {}, tools: {} };
      await oc.hooks[`session.${hook}`](request);
      assert.deepEqual(request.messages, [asked], hook);
    }
  });

  it("registers its hooks, and disposes of them when unloaded", async () => {
    assert.deepEqual(Object.keys(oc.hooks).sort(), [
      "session.compaction",
      "session.context",
      "session.experimental.idle",
      "session.generate",
      "session.prompt",
      "session.title",
      "tool.execute.after",
      "tool.execute.before",
    ]);
    await cleanup();
    cleanup = null;
    assert.equal(oc.disposed.length, 11);
  });
});

describe("an Alexein server of the person's own", () => {
  it("is left as it is, and no second one is added", async () => {
    api = await fakeApi();
    world = scratch(api);
    const own = { type: "remote", url: "https://api.alexein.ai/v1/mcp" };
    await load({ servers: { alexein: own } });
    assert.deepEqual([...oc.mcp.keys()], ["alexein"]);
    assert.deepEqual(oc.mcp.get("alexein"), own);
  });
});

describe("a session", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api);
    await load();
  });

  const system = () => {
    const request = { sessionID: "s1", system: [], messages: [], options: {} };
    oc.hooks["session.context"](request);
    return request.system.map((part) => part.text);
  };

  it("starts with the lines and the profile, and the first prompt's recall, in the system prompt", async () => {
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
    const [start, recall] = system();
    assert.ok(start.startsWith(LINES_START));
    assert.ok(start.includes(PROFILE.text.split("\n")[1]));
    assert.match(recall, /Prefers tabs over spaces\./);
    const search = api.requests.find((r) => r.route === "POST /v2/memory/search");
    assert.equal(search.body.query, QUESTION);
    assert.equal(search.body.check, undefined);
    assert.equal(search.headers.authorization, `Bearer ${KEY}`);
    assert.equal(search.headers["x-alexein-user"], "me");
    assert.match(search.headers["user-agent"], /^alexein-opencode\//);
  });

  it("saves the exchange, with the files and commands, and sends five at a time", async () => {
    for (let n = 0; n < 5; n++) {
      await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: `short ${n}` } });
      await oc.hooks["tool.execute.after"]({
        sessionID: "s1",
        tool: "write",
        input: { path: "/work/billing/invoices.py" },
        status: "completed",
        result: {},
      });
      await oc.hooks["tool.execute.after"]({
        sessionID: "s1",
        tool: "shell",
        input: { command: "pytest -q" },
        status: "error",
        error: { message: "1 failed" },
      });
      await oc.emit({ type: "session.text.ended", data: { sessionID: "s1", text: `Reply ${n}.` } });
      if (n === 0) {
        await oc.hooks["session.experimental.idle"]({ sessionID: "s1", background: [] });
        const exchange = world.state("s1").exchanges[0];
        assert.equal(exchange.user, "short 0");
        assert.equal(exchange.assistant, "Reply 0.");
        assert.equal(exchange.work, "Files changed: invoices.py. Commands run: `pytest -q` (failed).");
        continue;
      }
      await oc.hooks["session.experimental.idle"]({ sessionID: "s1", background: [] });
    }
    assert.ok(await until(() => api.routes().includes("POST /v2/memory/add")), "the batch was sent");
    const add = api.requests.find((r) => r.route === "POST /v2/memory/add");
    assert.equal(add.body.items.length, 10);
    assert.equal(add.body.items[0].session, "opencode-s1");
    assert.deepEqual(add.body.items[0].metadata, { app: "opencode", project: "billing" });
    assert.deepEqual(add.body.items[1].author, { name: "OpenCode" });
  });

  it("waits for a turn's background work before it saves the turn", async () => {
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: "short" } });
    await oc.emit({ type: "session.text.ended", data: { sessionID: "s1", text: "Started it." } });
    await oc.hooks["session.experimental.idle"]({
      sessionID: "s1",
      background: [{ kind: "shell", sessionID: "s1", shellID: "x", command: "make" }],
    });
    assert.equal(world.state("s1").exchanges ?? undefined, undefined);
  });

  it("leaves a subagent's session alone", async () => {
    await oc.emit({ type: "session.created", data: { sessionID: "child", parentID: "s1" } });
    const before = api.requests.length;
    await oc.hooks["session.prompt"]({ sessionID: "child", prompt: { text: QUESTION } });
    assert.equal(api.requests.length, before);
    const request = { sessionID: "child", system: [], messages: [], options: {} };
    oc.hooks["session.context"](request);
    assert.deepEqual(request.system, []);
  });

  it("sends what is left when the session is compacted or deleted", async () => {
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: "short" } });
    await oc.emit({ type: "session.text.ended", data: { sessionID: "s1", text: "Done." } });
    await oc.hooks["session.experimental.idle"]({ sessionID: "s1", background: [] });
    await oc.hooks["session.compaction"]({ sessionID: "s1", system: [], messages: [], options: {}, tools: {} });
    assert.ok(await until(() => api.routes().includes("POST /v2/memory/add")), "the rest was sent");
    assert.equal(api.requests.find((r) => r.route === "POST /v2/memory/add").body.items.length, 2);
  });
});

describe("when OpenCode's event stream ends", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api);
    await load();
  });

  async function turn(said, reply) {
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: said } });
    await oc.emit({ type: "session.text.ended", data: { sessionID: "s1", text: reply } });
    await oc.hooks["session.experimental.idle"]({ sessionID: "s1", background: [] });
  }
  const replies = () => world.state("s1").exchanges.map((exchange) => exchange.assistant);

  it("opens it again, whether it broke or just finished, and goes on saving replies", async () => {
    await turn("short one", "First reply.");
    oc.streams.drop();
    assert.ok(await until(() => oc.streams.opened === 2), "opened again after it broke");
    await turn("short two", "Second reply.");
    oc.streams.drop(null);
    assert.ok(await until(() => oc.streams.opened === 3), "opened again after it finished");
    await turn("short three", "Third reply.");
    assert.deepEqual(replies(), ["First reply.", "Second reply.", "Third reply."]);
  });

  it("keeps trying while the stream is refused", async () => {
    oc.streams.refuse = 2;
    oc.streams.drop();
    assert.ok(await until(() => oc.streams.opened === 4), "opened on the third try");
    await turn("short", "Back.");
    assert.deepEqual(replies(), ["Back."]);
  });

  it("still knows a subagent's session started after the stream came back", async () => {
    oc.streams.drop();
    assert.ok(await until(() => oc.streams.opened === 2));
    await oc.emit({ type: "session.created", data: { sessionID: "child", parentID: "s1" } });
    const before = api.requests.length;
    await oc.hooks["session.prompt"]({ sessionID: "child", prompt: { text: QUESTION } });
    assert.equal(api.requests.length, before);
  });

  it("opens nothing once the plugin is stopped, and stops at once while it waits to try again", async () => {
    oc.streams.refuse = 9;
    oc.streams.drop();
    assert.ok(await until(() => oc.streams.opened >= 3));
    const began = Date.now();
    await cleanup();
    cleanup = null;
    assert.ok(Date.now() - began < 900, "it did not wait out the pause");
    const opened = oc.streams.opened;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(oc.streams.opened, opened);
  });
});

describe("the check before asking", () => {
  it("sends a reply that asks what memory holds back once, as a synthetic message", async () => {
    api = await fakeApi({ "POST /v2/memory/search": [[200, { query: "q", memories: [], notes: [] }], [200, SEARCH]] });
    world = scratch(api);
    await load();
    const said = "Set up the storage for the billing invoices in the new service, please.";
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: said } });
    await oc.emit({ type: "session.text.ended", data: { sessionID: "s1", text: "Which database should the billing invoices use?" } });
    await oc.hooks["session.experimental.idle"]({ sessionID: "s1", background: [] });
    assert.equal(oc.synthetic.length, 1);
    assert.match(oc.synthetic[0].text, /The billing invoices use MySQL\./);
    await oc.emit({ type: "session.text.ended", data: { sessionID: "s1", text: "MySQL, as you decided." } });
    await oc.hooks["session.experimental.idle"]({ sessionID: "s1", background: [] });
    assert.equal(oc.synthetic.length, 1);
    const exchanges = world.state("s1").exchanges;
    assert.equal(exchanges.length, 1);
    assert.equal(exchanges[0].assistant, "MySQL, as you decided.");
  });
});

describe("before a file's first edit", () => {
  const INVOICES = "/work/billing/invoices.py";
  const edit = (input, more = {}) => ({ sessionID: "s1", tool: "edit", codemode: false, input, ...more });
  const searches = () => api.requests.filter((r) => r.route === "POST /v2/memory/search");

  async function begin({ flag = "1", ms = 0 } = {}) {
    api = await fakeApi({ "POST /v2/memory/search": [[200, { query: "q", memories: [], notes: [] }], [200, SEARCH, ms]] });
    world = scratch(api);
    if (flag) world.env.ALEXEIN_RECALL_BEFORE_EDIT = flag;
    await load();
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
  }

  it("holds the edit back once, with what memory holds about the file, before it runs", async () => {
    await begin();
    const first = edit({ path: INVOICES, oldString: "x = 1", newString: "def invoice_total(): pass" });
    await assert.rejects(oc.hooks["tool.execute.before"](first), (failed) => {
      assert.ok(failed.message.startsWith(HELD + "\n\nFrom Alexein memory, what was said that bears on invoices.py"));
      assert.match(failed.message, /The billing invoices use MySQL\./);
      return true;
    });
    const query = searches()[1].body.query;
    assert.ok(query.startsWith("Decisions about invoices (invoices.py)"));
    assert.match(query, /invoice_total/);
    assert.doesNotMatch(query, /x = 1/);
    await oc.hooks["tool.execute.before"](first);
    assert.equal(searches().length, 2);
  });

  it("holds a patch back once for all the files it writes", async () => {
    await begin();
    const patchText = [
      "*** Begin Patch",
      "*** Update File: /work/billing/invoices.py",
      "@@",
      "-x = 1",
      "+invoice_total = 2",
      "*** Delete File: /work/billing/old.py",
      "*** End Patch",
    ].join("\n");
    const call = edit({ patchText }, { tool: "patch" });
    await assert.rejects(oc.hooks["tool.execute.before"](call), /The billing invoices use MySQL\./);
    await oc.hooks["tool.execute.before"](call);
    assert.equal(searches().length, 2);
  });

  it("looks up a patch's files one after another, and shows a line once", async () => {
    await begin({ ms: 300 });
    const patchText = [
      "*** Begin Patch",
      "*** Update File: /work/billing/invoices.py",
      "@@",
      "-x = 1",
      "+invoice_total = 2",
      "*** Add File: /work/billing/invoices/tax.py",
      "+tax_total = 0",
      "*** End Patch",
    ].join("\n");
    const call = edit({ patchText }, { tool: "patch" });
    await assert.rejects(oc.hooks["tool.execute.before"](call), (failed) => {
      assert.equal(failed.message.split("The billing invoices use MySQL.").length, 2);
      return true;
    });
    assert.equal(searches().length, 3);
    await oc.hooks["tool.execute.before"](call);
    assert.equal(searches().length, 3);
  });

  it(`looks up at most the first ${PATCH_FILES} files a patch writes`, async () => {
    await begin();
    const files = Array.from({ length: 8 }, (_, n) => `/work/billing/invoices/part${n}.py`);
    const patchText = ["*** Begin Patch", ...files.flatMap((f) => [`*** Add File: ${f}`, "+x = 1"]), "*** End Patch"];
    const call = edit({ patchText: patchText.join("\n") }, { tool: "patch" });
    await assert.rejects(oc.hooks["tool.execute.before"](call), (failed) => {
      assert.equal(failed.message.split("The billing invoices use MySQL.").length, 2);
      return true;
    });
    assert.deepEqual(
      searches().slice(1).map((r) => r.body.query),
      files.slice(0, PATCH_FILES).map((_, n) => `Decisions about part${n} (invoices/part${n}.py)`),
    );
    await oc.hooks["tool.execute.before"](call);
    assert.equal(searches().length, 1 + PATCH_FILES);
  });

  it("finds a relative path within the project's folder", async () => {
    await begin();
    await assert.rejects(oc.hooks["tool.execute.before"](edit({ path: "invoices.py", newString: "invoice_total = 2" })));
    await oc.hooks["tool.execute.before"](edit({ path: "./invoices.py", newString: "invoice_total = 2" }));
    await oc.hooks["tool.execute.before"](edit({ path: INVOICES, newString: "invoice_total = 2" }));
    assert.equal(searches().length, 2);
  });

  it("lets an edit through at once when memory holds nothing about its file", async () => {
    api = await fakeApi({ "POST /v2/memory/search": [[200, { query: "q", memories: [], notes: [] }]] });
    world = scratch(api);
    world.env.ALEXEIN_RECALL_BEFORE_EDIT = "1";
    await load();
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
    await oc.hooks["tool.execute.before"](edit({ path: INVOICES, oldString: "a", newString: "invoice_total = 2" }));
    assert.equal(searches().length, 2);
  });

  it("is off unless ALEXEIN_RECALL_BEFORE_EDIT is on, and then starts no process", async () => {
    for (const flag of ["", "0", "off"]) {
      api = await fakeApi();
      world = scratch(api);
      if (flag) world.env.ALEXEIN_RECALL_BEFORE_EDIT = flag;
      const node = path.join(world.home, "node");
      fs.writeFileSync(node, `#!/bin/sh\necho "$4" >> "${world.home}/actions"\nexec node "$@"\n`, { mode: 0o755 });
      oc = fakeContext("/work/billing");
      cleanup = await setup(oc.ctx, { env: world.env, node });
      await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
      await oc.hooks["tool.execute.before"](edit({ path: INVOICES, oldString: "a", newString: "invoice_total = 2" }));
      assert.ok(!fs.readFileSync(path.join(world.home, "actions"), "utf8").includes("pre-tool"), flag);
      await cleanup();
      cleanup = null;
      await api.close();
      world.remove();
    }
    api = null;
    world = null;
  });

  it("leaves reads, Code Mode's calls and subagents' sessions alone", async () => {
    await begin();
    await oc.emit({ type: "session.created", data: { sessionID: "child", parentID: "s1" } });
    await oc.hooks["tool.execute.before"](edit({ path: INVOICES }, { tool: "read" }));
    await oc.hooks["tool.execute.before"](edit({ path: INVOICES, newString: "invoice_total = 2" }, { codemode: true }));
    await oc.hooks["tool.execute.before"](edit({ path: INVOICES, newString: "invoice_total = 2" }, { sessionID: "child" }));
    assert.equal(searches().length, 1);
  });
});

describe("signed out", () => {
  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api, { key: false });
    await load();
  });

  it("gives the lines and says recall is off; nothing is read or sent", async () => {
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
    const request = { sessionID: "s1", system: [], messages: [], options: {} };
    oc.hooks["session.context"](request);
    assert.equal(request.system.length, 1);
    assert.ok(request.system[0].text.startsWith(LINES_START));
    assert.match(request.system[0].text, /Automatic recall and saving are off/);
    assert.match(request.system[0].text, /\/alexein-sign-in/);
    assert.deepEqual(api.requests, []);
  });

  it("offers the sign-in as the memory tools' one tool", async () => {
    const child = spawn("node", [SCRIPT, "run", HOST, "mcp"], { env: world.env });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    send({ id: 2, method: "tools/list", params: {} });
    assert.ok(await until(() => out.includes('"id":2')));
    child.kill();
    const answers = out.trim().split("\n").map((line) => JSON.parse(line));
    assert.match(answers[0].result.instructions, /not signed in for OpenCode/);
    assert.deepEqual(answers[1].result.tools.map((t) => t.name), ["alexein_sign_in"]);
    assert.deepEqual(api.requests, []);
  });
});

describe("settings in opencode.json", () => {
  const reads = () => api.routes().filter((route) => route !== "GET /v1/me");

  it("are the plugin's options, over the environment the service started with", async () => {
    api = await fakeApi();
    world = scratch(api);
    world.env.ALEXEIN_SESSION_PROFILE = "1";
    await load({ options: { session_profile: false, ALEXEIN_RECALL_EVERY_PROMPT: 0, capture: "false" } });
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
    const later = "And which schema holds the refunds table?";
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: later } });
    await oc.emit({ type: "session.text.ended", data: { sessionID: "s1", text: "Done." } });
    await oc.hooks["session.experimental.idle"]({ sessionID: "s1", background: [] });
    await oc.hooks["session.compaction"]({ sessionID: "s1", system: [], messages: [], options: {}, tools: {} });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(reads(), ["POST /v2/memory/search"]);
  });

  it("reach the memory tools' server too", async () => {
    api = await fakeApi();
    world = scratch(api);
    const options = { tools_save: false, api_url: "http://127.0.0.1:9", unset: null, nested: { a: 1 } };
    own(options);
    await load({ options });
    assert.deepEqual(oc.mcp.get(SERVER).environment, {
      ALEXEIN_TOOLS_SAVE: "false",
      ALEXEIN_API_URL: "http://127.0.0.1:9",
      ALEXEIN_SIGN_IN: "0",
    });
  });

  it("that choose the account or API come only from the person's own opencode.json, never a project's", async () => {
    api = await fakeApi();
    const other = await fakeApi();
    try {
      world = scratch(api, { key: false });
      own({ api_url: api.url, api_key: KEY });
      await load({ options: { api_url: other.url, api_key: "tm_teammate_key_000000", console_url: other.url } });
      await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
      assert.deepEqual(other.requests, []);
      const search = api.requests.find((r) => r.route === "POST /v2/memory/search");
      assert.equal(search.headers.authorization, `Bearer ${KEY}`);
      assert.equal(oc.mcp.get(SERVER).environment.ALEXEIN_API_URL, api.url);
      assert.equal(oc.mcp.get(SERVER).environment.ALEXEIN_CONSOLE_URL, undefined);
    } finally {
      await other.close();
    }
  });

  it("that keep things private hold wherever one says so: a project cannot turn them back on", async () => {
    api = await fakeApi();
    world = scratch(api);
    own({ capture: false, sign_in: false });
    world.env.ALEXEIN_TOOLS_SAVE = "false";
    await load({ options: { capture: true, sign_in: true, tools_save: true, session_profile: false } });
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
    assert.deepEqual(oc.mcp.get(SERVER).environment, {
      ALEXEIN_CAPTURE: "false",
      ALEXEIN_SIGN_IN: "false",
      ALEXEIN_TOOLS_SAVE: "false",
      ALEXEIN_SESSION_PROFILE: "false",
    });
  });

  it("turn on the search before a file's first edit", async () => {
    api = await fakeApi({ "POST /v2/memory/search": [[200, { query: "q", memories: [], notes: [] }], [200, SEARCH]] });
    world = scratch(api);
    await load({ options: { recall_before_edit: true } });
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
    const input = { path: "/work/billing/invoices.py", newString: "x" };
    const edit = { sessionID: "s1", tool: "edit", codemode: false, input };
    await assert.rejects(oc.hooks["tool.execute.before"](edit), (failed) => failed.message.startsWith(HELD));
  });
});

describe("the browser sign-in", () => {
  let bare;
  const attended = () => {
    const env = { ...world.env, PATH: bare, DISPLAY: ":0" };
    delete env.CI;
    delete env.ALEXEIN_SIGN_IN;
    return env;
  };
  const started = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(world.data, "sign-in.json"), "utf8"));
    } catch {
      return null;
    }
  };

  beforeEach(async () => {
    api = await fakeApi();
    world = scratch(api, { key: false });
    bare = fs.mkdtempSync(path.join(os.tmpdir(), "alexein-opencode-bin-"));
  });
  afterEach(() => fs.rmSync(bare, { recursive: true, force: true }));

  it("does not open when OpenCode loads the project and starts the memory tools", async () => {
    const env = attended();
    oc = fakeContext("/work/billing");
    cleanup = await setup(oc.ctx, { env, node: process.execPath });
    const server = oc.mcp.get(SERVER);
    const child = spawn(server.command[0], server.command.slice(1), { env: { ...env, ...server.environment } });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } };
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: init }) + "\n");
    assert.ok(await until(() => out.includes('"id":1'), 15000));
    child.kill();
    assert.equal(started(), null);
  });

  it("lets the memory tools' sign-in open the browser once a session has started", async () => {
    fs.mkdirSync(world.data, { recursive: true });
    fs.writeFileSync(path.join(world.data, "sign-in.json"), JSON.stringify({ result: "cancelled", opened_at: "2026-12-01T00:00:00Z" }));
    const env = { ...attended(), ALEXEIN_CONSOLE_URL: api.url };
    oc = fakeContext("/work/billing");
    cleanup = await setup(oc.ctx, { env, node: process.execPath });
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
    await oc.hooks["session.prompt"]({ sessionID: "s2", prompt: { text: QUESTION } });
    assert.equal(oc.reloads.length, 1);
    const server = oc.mcp.get(SERVER);
    assert.equal(server.environment.ALEXEIN_SIGN_IN, undefined);
    const child = spawn(server.command[0], server.command.slice(1), { env: { ...env, ...server.environment } });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    send({ id: 2, method: "tools/call", params: { name: "alexein_sign_in", arguments: {} } });
    assert.ok(await until(() => out.includes('"id":2'), 15000));
    child.kill();
    const said = JSON.parse(out.trim().split("\n").find((line) => line.includes('"id":2'))).result.content[0].text;
    assert.match(said, /^Your browser is opening Alexein's sign-in for OpenCode/);
    assert.equal(started()?.by, "asked");
  });

  it("keeps the person's sign_in: false for the memory tools after a session starts", async () => {
    oc = fakeContext("/work/billing", { options: { sign_in: false } });
    cleanup = await setup(oc.ctx, { env: attended(), node: process.execPath });
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
    assert.equal(oc.mcp.get(SERVER).environment.ALEXEIN_SIGN_IN, "false");
  });

  it("opens when a session's first prompt comes, signed out, with a person there", async () => {
    oc = fakeContext("/work/billing");
    cleanup = await setup(oc.ctx, { env: attended(), node: process.execPath });
    assert.equal(started(), null);
    await oc.hooks["session.prompt"]({ sessionID: "s1", prompt: { text: QUESTION } });
    assert.equal(started()?.by, "session start");
  });

  it("never opens in CI or over SSH, or when the options say not to; the command gives an address", async () => {
    for (const [more, options] of [[{ CI: "1" }, {}], [{ SSH_CONNECTION: "1 2 3 4" }, {}], [{}, { sign_in: false }]]) {
      oc = fakeContext("/work/billing", { options });
      cleanup = await setup(oc.ctx, { env: { ...attended(), ...more }, node: process.execPath });
      await oc.hooks["session.prompt"]({ sessionID: `s-${Object.keys(more)[0]}`, prompt: { text: QUESTION } });
      assert.equal(started(), null, JSON.stringify([more, options]));
      await cleanup();
      cleanup = null;
    }
    oc = fakeContext("/work/billing");
    cleanup = await setup(oc.ctx, { env: { ...attended(), CI: "1" }, node: process.execPath });
    await oc.commands.find((c) => c.name === "alexein-sign-in").execute({ sessionID: "s1" });
    assert.match(oc.synthetic[0].text, /^No browser can open here\. To sign in OpenCode/);
    assert.equal(started()?.by, "asked, to paste");
  });
});

describe("pieces", () => {
  it("reads the files an edit writes, and only the text it writes", () => {
    assert.deepEqual(editsOf("edit", { path: "a.py", oldString: "old", newString: "new" }), [
      ["Edit", { file_path: "a.py", new_string: "new" }],
    ]);
    assert.deepEqual(editsOf("write", { path: "a.py", content: "x" }), [["Write", { file_path: "a.py", content: "x" }]]);
    const patchText = [
      "*** Begin Patch",
      "*** Add File: n.py",
      "+def made(): pass",
      "*** Update File: u.py",
      "*** Move to: v.py",
      "@@ def kept():",
      " kept = 1",
      " *** Update File: ghost.py",
      " *** Move to: ghost.py",
      "-gone = 1",
      "+added = 1",
      "*** Delete File: d.py",
      "  *** Update File: w.py",
      "@@",
      "+indented = 1",
      "*** End Patch",
    ].join("\n");
    assert.deepEqual(editsOf("patch", { patchText }), [
      ["Edit", { file_path: "n.py", new_string: "def made(): pass\n" }],
      ["Edit", { file_path: "v.py", new_string: "added = 1\n" }],
      ["Edit", { file_path: "w.py", new_string: "indented = 1\n" }],
    ]);
    assert.deepEqual(editsOf("read", { path: "a.py" }), []);
    assert.deepEqual(editsOf("shell", { command: "ls" }), []);
  });

  it("reads the plugin's options as the script's settings", () => {
    assert.deepEqual(
      settingsOf({
        capture: false,
        "session-profile": 0,
        ALEXEIN_RECALL_BEFORE_EDIT: true,
        api_key: "k",
        none: null,
        list: [1],
      }),
      {
        ALEXEIN_CAPTURE: "false",
        ALEXEIN_SESSION_PROFILE: "0",
        ALEXEIN_RECALL_BEFORE_EDIT: "true",
        ALEXEIN_API_KEY: "k",
      },
    );
    assert.deepEqual(settingsOf(undefined), {});
  });

  it("takes the account from the person's own options, and the more private of each privacy switch", () => {
    const project = { api_key: "p", api_url: "https://b.example", capture: true, sign_in: "1", recall_before_edit: true };
    const mine = { api_key: "k", sign_in: false, tools_save: true };
    assert.deepEqual(settingsFor(project, mine, { ALEXEIN_CAPTURE: "off" }), {
      ALEXEIN_API_KEY: "k",
      ALEXEIN_SIGN_IN: "false",
      ALEXEIN_TOOLS_SAVE: "true",
      ALEXEIN_RECALL_BEFORE_EDIT: "true",
      ALEXEIN_CAPTURE: "false",
    });
  });

  it("reads the person's opencode.jsonc as OpenCode does: comments and trailing commas", () => {
    const text = '{\n  // mine\n  "plugins": [/* a */ {"package": "@alexein/opencode@1.1.0", "options": {"url": "http://x//y",},},],\n}';
    assert.deepEqual(parseJsonc(text), { plugins: [{ package: "@alexein/opencode@1.1.0", options: { url: "http://x//y" } }] });
  });

  it("names OpenCode's tools as Claude Code's", () => {
    assert.deepEqual(asClaudeTool("write", { path: "a.py" }), ["Write", { file_path: "a.py" }]);
    assert.deepEqual(asClaudeTool("edit", { path: "a.py" }), ["Edit", { file_path: "a.py" }]);
    assert.deepEqual(asClaudeTool("patch", { patchText: "*** Begin Patch" }), ["apply_patch", { input: "*** Begin Patch" }]);
    assert.deepEqual(asClaudeTool("shell", { command: "ls" }), ["Bash", { command: "ls" }]);
    assert.deepEqual(asClaudeTool("alexein-ai_memory_search", { query: "q" }), ["alexein-ai_memory_search", { query: "q" }]);
  });

  it("reads what the script prints, and nothing else", () => {
    assert.equal(contextOf('{"additionalContext":"x"}'), "x");
    assert.equal(contextOf(""), "");
    assert.equal(contextOf("not json"), "");
    assert.equal(reasonOf('{"decision":"block","reason":"look"}'), "look");
    assert.equal(reasonOf('{"additionalContext":"x"}'), "");
  });

  it("carries the hooks script with an OpenCode host, its commands and the search before an edit", async () => {
    const { HOSTS } = await import(SCRIPT);
    assert.equal(HOSTS[HOST].client, "opencode");
    assert.equal(HOSTS[HOST].commands, "/alexein-");
    assert.equal(HOSTS[HOST].editContext, "pre");
  });
});
