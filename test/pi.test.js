import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { clankTalkExtension } from "../src/js/harnesses/pi-host.js";
import { taintCommand } from "../src/js/taint-cli.js";

// a fake pi: it keeps what the extension registers
function fakePi() {
  const pi = { handlers: {}, tools: {}, active: null };
  pi.on = (name, handler) => {
    pi.handlers[name] = handler;
  };
  pi.registerTool = (tool) => {
    pi.tools[tool.name] = tool;
  };
  pi.commands = {};
  pi.registerCommand = (name, command) => {
    pi.commands[name] = command;
  };
  pi.setActiveTools = (names) => {
    pi.active = names;
  };
  pi.flags = {};
  pi.registerFlag = () => {};
  pi.getFlag = (name) => pi.flags[name];
  return pi;
}

// a fake TypeBox: plain JSON schema
const Type = {
  Object: (properties) => ({ type: "object", properties }),
  String: (options) => ({ type: "string", ...options }),
  Optional: (schema) => ({ ...schema, optional: true }),
};

let root;
let pi;

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "clank-pi-"));
  // with an AGENTS.talk, ClankTalk is on: the only tool
  await fs.writeFile(path.join(root, "AGENTS.talk"), "");
  pi = fakePi();
  clankTalkExtension(pi, Type);
  await pi.handlers.session_start({}, { cwd: root });
});

after(async () => {
  await pi.handlers.session_shutdown({}, {});
  await fs.rm(root, { recursive: true, force: true });
});

async function call(script, ctx = { cwd: root, hasUI: false }) {
  return await pi.tools.clank_talk.execute("id-1", { script }, undefined, undefined, ctx);
}

test("clank_talk is the only tool: the others are blocked", async () => {
  assert.deepEqual(pi.active, ["clank_talk"]);
  assert.equal(await pi.handlers.tool_call({ toolName: "clank_talk" }), undefined);
  const blocked = await pi.handlers.tool_call({ toolName: "bash" });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /Only clank_talk/);
  assert.equal((await pi.handlers.tool_call({ toolName: "mcp__other__x" })).block, true);
});

test("the tool runs a script, and gives the same text as the MCP server", async () => {
  const result = await call("# add\nprint 1 + 1");
  assert.deepEqual(result.content, [{ type: "text", text: "2" }]);
  assert.equal(result.isError, false);
  assert.equal(result.details.status, "done");
  const failed = await call("print 2 * 'x'");
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /--- failed ---\n1:9 Expected a number/);
  assert.equal(pi.tools.clank_talk.executionMode, "sequential");
  assert.match(pi.tools.clank_talk.description, /^Run a ClankTalk script/);
});

test("$ globals stay between calls, as in the MCP server", async () => {
  await call("set $count to 5");
  assert.equal((await call("print $count")).content[0].text, "5");
});

test("ask goes to a pi dialog, and with no UI the answer is null", async () => {
  const asked = [];
  const ui = {
    select: async (question, choices) => {
      asked.push([question, choices]);
      return "yes";
    },
    input: async (question) => {
      asked.push([question]);
      return "blue";
    },
  };
  const ctx = { cwd: root, hasUI: true, ui };
  assert.equal((await call("ask 'Is this a test?' with 'yes' or 'no'\nprint it", ctx)).content[0].text, "yes");
  assert.equal((await call("ask 'Which color?'\nprint it", ctx)).content[0].text, "blue");
  assert.deepEqual(asked, [["Is this a test?", ["yes", "no"]], ["Which color?"]]);
  // no UI: no human, so the agent sees why the answer is null (SAIS 2026-12-18, item 4)
  const noUI = (await call("ask 'Is this a test?' with 'yes' or 'no'\nprint it")).content[0].text;
  assert.ok(noUI.startsWith("null\n") && noUI.includes("No human is available, so nobody answered this question: 'Is this a test?'."), noUI);
  ui.select = async () => undefined;
  assert.equal((await call("ask 'Is this a test?' with 'yes' or 'no'\nprint it", ctx)).content[0].text, "null");
  // a choice shows all of its text, and the answer is the part before ': '
  ui.select = async (question, choices) => choices[1];
  assert.equal((await call("ask 'Deploy where?' with 'staging: the test site' or 'production: the live site'\nprint it", ctx)).content[0].text, "production");
  // with any of: one yes or no dialog for each choice
  const confirmed = [];
  ui.confirm = async (title) => {
    confirmed.push(title);
    return title.startsWith("b.js");
  };
  assert.equal((await call("ask 'Commit which?' with any of 'a.js: new' or 'b.js: changed'\nprint it as json", ctx)).content[0].text, '["b.js"]');
  assert.deepEqual(confirmed, ["a.js: new?", "b.js: changed?"]);
});

test("taint review shows one yes or no dialog for each input", async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "clank-pi-review-"));
  await fs.writeFile(path.join(project, "AGENTS.talk"), "untrusted tool issue with id\n  set the result to 'issue ' + id\nend\n");
  try {
    const other = fakePi();
    clankTalkExtension(other, Type);
    await other.handlers.session_start({}, { cwd: project });
    const asked = [];
    const ui = {
      confirm: async (title, message) => {
        asked.push([title, message]);
        return asked.length === 2;
      },
    };
    const ctx = { cwd: project, hasUI: true, ui };
    await other.tools.clank_talk.execute("id-3", { script: "issue 1\nissue 2" }, undefined, undefined, ctx);
    const result = await other.tools.clank_talk.execute("id-4", { script: "taint review\nprint it" }, undefined, undefined, ctx);
    assert.equal(result.content[0].text, "1");
    assert.deepEqual(asked.map(([title]) => title.replace(/pi-[^/]+/, "S")), ["approve S/1?", "approve S/2?"]);
    assert.match(asked[0][1], /^Approve the untrusted inputs that you trust\.\n\nref +time/);
    await other.handlers.session_shutdown({}, {});
  } finally {
    await fs.rm(project, { recursive: true, force: true });
  }
});

test("/taint runs the full-screen review over pi, and the footer counts the inputs", async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "clank-pi-taint-"));
  await fs.writeFile(path.join(project, "AGENTS.talk"), "untrusted tool issue with id\n  set the result to 'issue ' + id\nend\n");
  try {
    const spawned = [];
    const other = fakePi();
    clankTalkExtension(other, Type, { spawn: (program, args, options) => { spawned.push({ program, args, stdio: options.stdio }); return { status: 0 }; } });
    const status = [];
    const steps = [];
    const tui = { stop: () => steps.push("stop"), start: () => steps.push("start"), requestRender: () => steps.push("render") };
    const ui = {
      setStatus: (key, text) => status.push([key, text]),
      custom: async (factory) => {
        let value;
        factory(tui, {}, {}, (result) => { value = result; });
        return value;
      },
    };
    const ctx = { cwd: project, hasUI: true, ui };
    await other.handlers.session_start({}, ctx);
    assert.deepEqual(status.at(-1), ["clank-talk", "clank-talk: on, untainted"]);
    await other.tools.clank_talk.execute("id-5", { script: "issue 1" }, undefined, undefined, ctx);
    await other.handlers.tool_execution_end({ toolName: "clank_talk" }, ctx);
    assert.deepEqual(status.at(-1), ["clank-talk", "clank-talk: on, tainted 1"]);
    await other.commands.taint.handler("", ctx);
    assert.deepEqual(steps, ["stop", "start", "render"]);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].program, process.execPath);
    assert.match(spawned[0].args[0], /bin[\\/]clank-talk\.js$/);
    assert.deepEqual(spawned[0].args.slice(1), ["taint", "--tui", "--root", project]);
    assert.equal(spawned[0].stdio, "inherit");
    // the human approves in the review; the footer then shows no count
    await taintCommand(["approve", "--all"], project, () => {});
    await other.handlers.agent_end({}, ctx);
    assert.deepEqual(status.at(-1), ["clank-talk", "clank-talk: on, untainted"]);
    // with no UI, /taint does nothing
    await other.commands.taint.handler("", { cwd: project, hasUI: false });
    assert.equal(spawned.length, 1);
    await other.handlers.session_shutdown({}, {});
  } finally {
    await fs.rm(project, { recursive: true, force: true });
  }
});

test("a bad agent name is an error", async () => {
  const result = await pi.tools.clank_talk.execute("id-2", { script: "print 1", agent: "a b" }, undefined, undefined, { cwd: root });
  assert.equal(result.isError, true);
});

test("the description lists the tools from AGENTS.talk, after session_start", async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "clank-pi-tools-"));
  await fs.writeFile(path.join(project, "AGENTS.talk"), "# Runs the tests.\ntool run_tests\nend");
  try {
    const other = fakePi();
    clankTalkExtension(other, Type);
    assert.doesNotMatch(other.tools.clank_talk.description, /run_tests/);
    await other.handlers.session_start({}, { cwd: project });
    assert.match(other.tools.clank_talk.description, /run_tests    Runs the tests\./);
  } finally {
    await fs.rm(project, { recursive: true, force: true });
  }
});

test("--clank-policy sets a harness policy, and a wrong hash refuses every call", async () => {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "clank-pi-policy-"));
  const policyFile = path.join(project, "p.talk");
  await fs.writeFile(policyFile, "policy 'p'\nlimit output keeping the last 3 lines");
  try {
    const other = fakePi();
    clankTalkExtension(other, Type);
    other.flags["clank-policy"] = policyFile;
    await other.handlers.session_start({}, { cwd: project });
    const cut = await other.tools.clank_talk.execute("1", { script: "repeat 10 times\n  print 'x'\nend" }, undefined, undefined, { cwd: project });
    assert.match(cut.content[0].text, /lines cut/);
    other.flags["clank-policy-hash"] = "0".repeat(64);
    await other.handlers.session_start({}, { cwd: project });
    const refused = await other.tools.clank_talk.execute("2", { script: "print 1" }, undefined, undefined, { cwd: project });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /^ClankTalk does not run: the policy .* does not match --clank-policy-hash/);
  } finally {
    await fs.rm(project, { recursive: true, force: true });
  }
});
