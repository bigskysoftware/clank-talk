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
  const sameLine = messages((await run("# t\nwrite | hello to @/b.txt", { root })).errors);
  assert.ok(sameLine.some((message) => message.startsWith("Expected 'to'") && message.endsWith(hint)), sameLine.join("\n"));
});

test('3: a raw string that ends at a """ in the text names the cause, with one error', async () => {
  const root = await project();
  const result = await run('# raw\nwrite """x"""\ny = 1\n""" to @/c.py', { root });
  assert.deepEqual(result.errors.map((error) => [error.message.split(".")[0], error.line, error.column]), [['This raw string ended at line 2, column 11, because the text holds """', 2, 7]]);
  assert.match(result.errors[0].message, /use a \| block: write, then each line with \| in front, then 'to @\/c\.py' on its own line\.$/);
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

// see tmp/SAIS_FIXES_2026-12-19.md

test("0.1.8 1: '| to <file>' as the last block line is the target, with a warning", async () => {
  const root = await project();
  const result = await run('# t\nwrite\n| """Release tags."""\n|\n| import re\n|   to @/release.py\nprint read @/release.py', { root });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(messages(result.warnings), ["Put 'to @/release.py' on its own line after the block, without |. The script ran."]);
  assert.equal(result.warnings[0].line, 6);
  assert.equal(await fs.readFile(path.join(root, "release.py"), "utf8"), '"""Release tags."""\n\nimport re');
  // a block on the line of its command, and append, too
  const same = await run("# t\nappend | x\n| to @/release.py", { root });
  assert.deepEqual(same.errors, []);
  assert.equal(await fs.readFile(path.join(root, "release.py"), "utf8"), '"""Release tags."""\n\nimport re' + "x");
  // a block with a target after it keeps a 'to' line as text
  await run("# t\nwrite\n| go\n| to @/x\nto @/b.txt", { root });
  assert.equal(await fs.readFile(path.join(root, "b.txt"), "utf8"), "go\nto @/x");
  // only 'to <target>': '""" to <target>' stays an error
  const quoted = await run('# t\nwrite\n| x\n| """ to @/c.txt', { root });
  assert.ok(quoted.errors.length > 0);
});

test('0.1.8 2: a raw string that starts with a docstring names the | block and the target', async () => {
  const root = await project();
  const result = await run('# t\nwrite """Release tags."""\n\nimport re\n""" to @/release.py', { root });
  assert.deepEqual(messages(result.errors), ['This raw string ended at line 2, column 23, because the text holds """. For a Python file with docstrings, use a | block: write, then each line with | in front, then \'to @/release.py\' on its own line.']);
  // 6 quotes, with text on the same line
  const six = await run('# t\nwrite """"""Release tags."""\nimport re\n""" to @/release.py', { root });
  assert.deepEqual(messages(six.errors), ['Unterminated raw string: it opens with 6 quotes. For a Python file with docstrings, use a | block: write, then each line with | in front, then \'to @/release.py\' on its own line.']);
  // no target line: @/file
  const none = await run('# t\nprint """"""x', { root });
  assert.deepEqual(messages(none.errors), ['Unterminated raw string: it opens with 6 quotes. For a Python file with docstrings, use a | block: write, then each line with | in front, then \'to @/file\' on its own line.']);
});