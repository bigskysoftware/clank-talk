import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { run } from "../src/js/clank-talk.js";
import { clockText } from "../src/js/runtime.js";

// fixes from the SAIS eval runs; see tmp/SAIS_FIXES_2026-12-18.md and src/md/features/language.md

const dirs = [];

after(async () => {
  for (const dir of dirs) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function project(files = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "clank-sais-"));
  dirs.push(root);
  for (const name of Object.keys(files)) {
    await fs.writeFile(path.join(root, name), files[name]);
  }
  return root;
}

const messages = (list) => list.map((item) => item.message);

test("1: a command word with more on its line says to run the command on its own line", async () => {
  const root = await project();
  assert.deepEqual(messages((await run("print git status", { root })).errors), ["'git status' is a command, not a value. Run it on its own line, then use 'it': git status / print it"]);
  // alone at the end of the line, it is likely a name
  assert.equal(messages((await run("print stop", { root })).errors)[0], "Expected a value, found the command word 'stop'. If it is a name, write 'the stop'");
  assert.equal(messages((await run("print stop then print 1", { root })).errors)[0], "Expected a value, found the command word 'stop'. If it is a name, write 'the stop'");
});

test("2: a | block on the line of its command works, with a warning", async () => {
  const root = await project();
  const same = await run("# t\nwrite | hello\n| world\nto @/a.txt", { root });
  assert.deepEqual(same.errors, []);
  assert.deepEqual(messages(same.warnings), ["Put the | block on the line after 'write'. The script ran."]);
  const next = await run("# t\nwrite\n| hello\n| world\nto @/b.txt", { root });
  assert.deepEqual(next.warnings, []);
  assert.equal(await fs.readFile(path.join(root, "a.txt"), "utf8"), await fs.readFile(path.join(root, "b.txt"), "utf8"));
  // in replace ... with too
  const replaced = await run("# t\nreplace 'hello' with | bye\nin @/a.txt", { root });
  assert.deepEqual(replaced.errors, []);
  assert.equal(await fs.readFile(path.join(root, "a.txt"), "utf8"), "bye\nworld");
});

test("2: 'to <file>' inside a block names the fix", async () => {
  const root = await project();
  const hint = "Put 'to @/b.txt' on its own line after the block, without |";
  const inBlock = messages((await run("# t\nwrite\n| x = 1\n|  to @/b.txt", { root })).errors);
  assert.ok(inBlock.some((message) => message.startsWith("Expected 'to'") && message.endsWith(hint)), inBlock.join("\n"));
  const sameLine = messages((await run("# t\nwrite | hello to @/b.txt", { root })).errors);
  assert.ok(sameLine.some((message) => message.startsWith("Expected 'to'") && message.endsWith(hint)), sameLine.join("\n"));
});

test('3: a raw string that ends at a """ in the text names the cause, with one error', async () => {
  const root = await project();
  const result = await run('# raw\nwrite """x"""\ny = 1\n""" to @/c.py', { root });
  assert.deepEqual(result.errors.map((error) => [error.message.split(".")[0], error.line, error.column]), [['This raw string ended at line 2, column 11, because the text holds """', 2, 7]]);
  assert.match(result.errors[0].message, /use a \| text block/);
  // a raw string that is fine gives no such error
  assert.deepEqual((await run('# raw\nwrite """a "b" c""" to @/d.txt', { root })).errors, []);
});

test("4: ask with no human gives null, the script goes on, and the output says why", async () => {
  const root = await project();
  const result = await run("# a\nask 'Send 4.00?' with any of 'Yes' or 'No'\nprint it\nprint 'next'", { root });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.output, ["null", "next"]);
  assert.deepEqual(messages(result.warnings), ["No human is available, so nobody answered this question: 'Send 4.00?'."]);
  // a human who gives no answer: no such message
  const ignored = await run("# a\nask 'Send?' with 'Yes' or 'No'\nprint it", { root, ask: async () => null });
  assert.deepEqual(ignored.warnings, []);
  // a host that fails to ask: no human there either
  const broken = await run("# a\nask 'Send?'", { root, ask: async () => { throw new Error("no UI"); } });
  assert.deepEqual(messages(broken.warnings), ["No human is available, so nobody answered this question: 'Send?'."]);
});

test("5: list all <folder> works with no 'of'", async () => {
  const root = await project({ "a.txt": "a" });
  await fs.mkdir(path.join(root, "sub"));
  await fs.writeFile(path.join(root, "sub", "b.txt"), "b");
  const plain = await run("list all @/", { root });
  assert.deepEqual(plain.errors, []);
  assert.deepEqual(plain.output, (await run("list all of @/", { root })).output);
});

test("6: the # line warning says that the script ran", async () => {
  const root = await project();
  const result = await run("write 'x' to @/a.txt", { root, audit: { scripts: 0, records: [] } });
  assert.ok(result.warnings.some((warning) => warning.message.endsWith("The script ran.")));
  assert.equal(await fs.readFile(path.join(root, "a.txt"), "utf8"), "x");
});

test("7: today and now are the local clock, and the audit has the value", async () => {
  const root = await project();
  const audit = { scripts: 0, records: [] };
  const result = await run("# c\nprint today\nprint now", { root, audit });
  assert.deepEqual(result.errors, []);
  const date = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  assert.equal(result.output[0], date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()));
  assert.match(result.output[1], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  assert.ok(result.output[1].startsWith(result.output[0]) || result.output[1] > result.output[0]);
  assert.deepEqual(audit.records.filter((record) => record.kind === "clock").map((record) => [record.target, record.details]), [["today", result.output[0]], ["now", result.output[1]]]);
  // a variable of that name hides it
  assert.deepEqual((await run("# c\nset today to 'x'\nprint today", { root })).output, ["x"]);
});

test("7: now has the offset of the local zone", () => {
  const date = new Date(2026, 11, 18, 14, 5, 0);
  const offset = -date.getTimezoneOffset();
  const zone = (offset < 0 ? "-" : "+") + String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0") + ":" + String(Math.abs(offset) % 60).padStart(2, "0");
  assert.equal(clockText("now", date), "2026-12-18T14:05:00" + zone);
  assert.equal(clockText("today", date), "2026-12-18");
});