// The human's side of session taint: npx clank-talk taint ... ; see src/md/features/taint.md
// The agent cannot run this: it has no shell in ClankTalk, and scripts cannot change .talk/.

import fs from "node:fs/promises";
import nodePath from "node:path";
import { parse } from "./parser.js";
import * as untrusted from "./untrusted.js";
import { projectFetchWarnings, projectJudge } from "./runtime.js";
import { runTui } from "./taint-tui.js";
import { openFile, writePage } from "./taint-page.js";
import { viewText } from "./taint-view.js";
import { changedFiles } from "./diff.js";

export const USAGE = `Usage: clank-talk taint [command] [--root <dir>]

  clank-talk taint                     list the untrusted inputs, with their source and status
  clank-talk taint show <ref>          show one input: source, time and text
  clank-talk taint show --page <ref>   the text view: HTML as text with what it hides, JSON pretty
  clank-talk taint show --html <ref>   open a read-only page of the input in the browser
  clank-talk taint approve <ref> ...   approve inputs
  clank-talk taint approve --all       approve all inputs: clears all taints
  clank-talk taint clear               approve all inputs, and say which
  clank-talk taint approve --clean     approve the inputs that the judge found clean
  clank-talk taint unapprove <ref> ... take back approvals: the inputs taint the session again
  clank-talk taint add --session <name> --source <text>   text on stdin taints a session (for apps such as mr-klanky)
  clank-talk taint judge <ref> ...     the judge reads inputs, and gives clean, suspect or unsure
  clank-talk taint judge --all         the judge reads the inputs that it did not read and that are not approved
  clank-talk taint changes             the files changed while inputs were not approved, with the diff and the inputs
  clank-talk taint changes --json      the same as JSON, for a program such as a CI step
  clank-talk taint on | off            turn session taint on or off for this project
  clank-talk taint --tui               a full-screen review: read, mark and approve inputs (q to quit)
  clank-talk taint --json              the state and the inputs as JSON, for a program
  clank-talk taint --line              one short line for a status bar: taint off, untainted, or tainted <n> (inputs to review)

A <ref> is <session>/<n>, such as claude-code-4f2a/3, or <n> for the newest session.`;

// the "taint" line of AGENTS.talk: "on", "off", "required", or null
async function agentsTaintLine(root) {
  let source;
  try {
    source = await fs.readFile(nodePath.join(root, "AGENTS.talk"), "utf8");
  } catch (err) {
    return null;
  }
  try {
    const { script } = parse(source, { definitions: true });
    const line = (script && script.definitions ? script.definitions : []).find((definition) => definition.type === "taint");
    return line === undefined ? null : line.mode;
  } catch (err) {
    return null;
  }
}

function sizeText(bytes) {
  if (bytes < 1024) {
    return bytes + " B";
  }
  return bytes >= 1024 * 1024 ? Math.ceil(bytes / (1024 * 1024)) + " MB" : Math.ceil(bytes / 1024) + " KB";
}

function statusText(entry) {
  return entry.approved ? "approved" : "new";
}

function judgeText(entry) {
  if (!entry.verdict) {
    return "-";
  }
  return entry.verdict.reason ? entry.verdict.result + ": " + entry.verdict.reason : entry.verdict.result;
}

// all inputs: [{ session, entry }], oldest session first
async function allInputs(root) {
  const found = [];
  for (const session of await untrusted.sessions(root)) {
    for (const entry of await untrusted.inputs(root, session)) {
      found.push({ session, entry });
    }
  }
  return found;
}

// <session>/<n>, or <n> for the newest session
async function findRef(root, ref) {
  const sessions = await untrusted.sessions(root);
  const slash = ref.lastIndexOf("/");
  const session = slash === -1 ? sessions[sessions.length - 1] : ref.slice(0, slash);
  const n = Number(slash === -1 ? ref : ref.slice(slash + 1));
  if (session === undefined || !Number.isInteger(n)) {
    return null;
  }
  const entry = (await untrusted.inputs(root, session)).find((item) => item.n === n);
  return entry === undefined ? null : { session, entry };
}

// the tainted changes by file, in the order of the first change: { path, first, last, kinds, sessions, inputs, approved, changes }
// each input has its status now: new, approved (with by and at), or gone (the store no longer has it)
// the path and the sources are printable, because the agent chose them
async function taintedFiles(root) {
  const byRef = new Map((await allInputs(root)).map(({ session, entry }) => [session + "/" + entry.n, entry]));
  const files = new Map();
  for (const change of await untrusted.taintedChanges(root)) {
    let file = files.get(change.path);
    if (file === undefined) {
      file = { path: untrusted.printable(change.path), first: String(change.time), last: String(change.time), kinds: [], sessions: [], refs: [], changes: [] };
      files.set(change.path, file);
    }
    file.last = String(change.time);
    for (const [list, value] of [[file.kinds, change.kind], [file.sessions, change.session], ...change.refs.map((ref) => [file.refs, ref])]) {
      if (!list.includes(String(value))) {
        list.push(String(value));
      }
    }
    file.changes.push(change);
  }
  return [...files.values()].map(({ refs, ...file }) => {
    const inputs = refs.map((ref) => {
      const entry = byRef.get(ref);
      if (entry === undefined) {
        return { ref: untrusted.printable(ref), status: "gone" };
      }
      const source = untrusted.printable(entry.source);
      return entry.approved ? { ref, status: "approved", by: entry.approvedBy || null, at: entry.approvedAt || null, source } : { ref, status: "new", source };
    });
    return { ...file, kinds: file.kinds.map((kind) => untrusted.printable(kind)), sessions: file.sessions.map((session) => untrusted.printable(session)), inputs, approved: inputs.every((input) => input.status !== "new") };
  });
}

// the full diff of one file's tainted changes: the first text before against the last text after
function fileDiff(changes) {
  const path = untrusted.printable(changes[0].path);
  if (changes.some((change) => change.cut)) {
    return path + "  (a change was too big to keep: compare it with git)";
  }
  return untrusted.printable(changedFiles(changes.map((change) => ({ path, before: change.before, after: change.after })), { fileLines: Infinity, allLines: Infinity }), true);
}

// runs one taint command; out takes lines of text; gives the exit code
// options.lendModel: for tests, a model in place of the one in AGENTS.talk
// options.input, options.output: for tests, the terminal for --tui
export async function taintCommand(args, root, out, options = {}) {
  const [command = "list", ...rest] = args;
  const agentsLine = await agentsTaintLine(root);

  // a policy that requires taint leaves a note in .talk/, because the command line cannot see the policy
  const policy = await untrusted.policyRequires(root);

  const commandLine = await untrusted.commandLineMode(root);
  // the state and where it comes from: ["on", "the default"]
  let state;
  if (policy !== null) {
    state = ["required", "required by the policy " + untrusted.printable(policy)];
  } else if (agentsLine === "required") {
    state = ["required", "required by AGENTS.talk"];
  } else if (commandLine !== null) {
    state = [commandLine, "from the command line"];
  } else {
    state = [agentsLine || "on", agentsLine === null ? "the default" : "from AGENTS.talk"];
  }

  // for a status bar: taint off, untainted, or tainted <n> with n inputs to review
  if (command === "--line") {
    const waiting = (await allInputs(root)).filter(({ entry }) => !entry.approved).length;
    out(state[0] === "off" ? "taint off" : waiting === 0 ? "untainted" : "tainted " + waiting);
    return 0;
  }

  // for a program, such as the /taint pane of the Claude Code plugin: the state and the inputs, as JSON
  // the source and the judge's reason are printable, because a program can show them in a terminal
  if (command === "--json") {
    const inputs = (await allInputs(root)).map(({ session, entry }) => ({
      ref: session + "/" + entry.n,
      time: entry.time,
      status: statusText(entry),
      approved: Boolean(entry.approved),
      size: sizeText(entry.size) + (entry.cut ? " (cut)" : ""),
      judge: untrusted.printable(judgeText(entry)),
      source: untrusted.printable(entry.source),
    }));
    out(JSON.stringify({ taint: state[0] === "required" ? "on" : state[0], why: state[1], warnings: await projectFetchWarnings(root), inputs }));
    return 0;
  }

  if (command === "--tui") {
    return await runTui(root, options.input || process.stdin, options.output || process.stdout, out, options);
  }

  if (command === "list") {
    out("taint: " + (state[0] === "required" ? "on" : state[0]) + " (" + state[1] + ")");
    for (const warning of await projectFetchWarnings(root)) {
      out("warning: " + warning);
    }
    const inputs = await allInputs(root);
    if (inputs.length === 0) {
      out("No untrusted inputs.");
      return 0;
    }
    out("");
    // columns: ref, time, status, size, judge, source; the source is last, as it can be long
    const rows = [["ref", "time", "status", "size", "judge", "source"]];
    for (const { session, entry } of inputs) {
      rows.push([session + "/" + entry.n, entry.time, statusText(entry), sizeText(entry.size) + (entry.cut ? " (cut)" : ""), untrusted.printable(judgeText(entry)), untrusted.printable(entry.source)]);
    }
    for (const line of untrusted.table(rows)) {
      out(line);
    }
    const waiting = inputs.filter(({ entry }) => !entry.approved).length;
    out("");
    out(waiting + " not approved. Show one with: npx clank-talk taint show <ref>");
    return 0;
  }

  // the files changed while inputs were not approved: one entry for each file, with the diff and the inputs
  // an approval later keeps the entry, and shows who approved and when; see src/md/features/taint.md
  if (command === "changes") {
    const unknown = rest.find((arg) => arg !== "--json");
    if (unknown !== undefined) {
      out("Unknown option " + unknown + ".\n\n" + USAGE);
      return 1;
    }
    const files = await taintedFiles(root);
    if (rest.includes("--json")) {
      out(JSON.stringify({ files: files.map(({ changes, ...file }) => ({ ...file, diff: fileDiff(changes) })) }));
      return 0;
    }
    if (files.length === 0) {
      out("No files changed while inputs were not approved.");
      return 0;
    }
    out(files.length + (files.length === 1 ? " file" : " files") + " changed while inputs were not approved.");
    for (const file of files) {
      const diff = fileDiff(file.changes).split("\n");
      out("");
      out(diff[0]);
      out("  changed: " + file.first + (file.last !== file.first ? " to " + file.last : "") + ", " + file.kinds.join(", ") + ", session " + file.sessions.join(", "));
      for (const input of file.inputs) {
        const status = input.status === "approved" ? "approved" + (input.by ? " by " + input.by : "") + (input.at ? " at " + untrusted.localTime(new Date(input.at)) : "") : input.status;
        out("  input " + input.ref + ": " + status + (input.source ? ', "' + input.source + '"' : ""));
      }
      for (const line of diff.slice(1)) {
        out(line);
      }
    }
    const waiting = files.filter((file) => !file.approved).length;
    out("");
    out(waiting === 0 ? "All their inputs are approved." : waiting + (waiting === 1 ? " file has" : " files have") + " inputs that are not approved. Review them with: npx clank-talk taint");
    return 0;
  }

  if (command === "show") {
    // --body: the text alone; --page: the text view (HTML as text, JSON pretty); --html: a page in the browser
    const flags = rest.filter((arg) => arg.startsWith("--"));
    const refs = rest.filter((arg) => !arg.startsWith("--"));
    const unknown = flags.find((flag) => !["--body", "--page", "--html"].includes(flag));
    if (unknown !== undefined) {
      out("Unknown option " + unknown + ".\n\n" + USAGE);
      return 1;
    }
    const found = refs.length === 1 ? await findRef(root, refs[0]) : null;
    if (found === null) {
      out("No untrusted input " + (refs[0] || "") + ". List them with: npx clank-talk taint");
      return 1;
    }
    if (flags.length > 0) {
      const stored = await untrusted.inputText(root, found.session, found.entry);
      // the store keeps the source and the time first, then a blank line, then the text
      const start = stored.indexOf("\n\n");
      const body = start === -1 ? stored : stored.slice(start + 2);
      if (flags.includes("--html")) {
        const ref = found.session + "/" + found.entry.n;
        const file = await writePage(root, found.session, found.entry, { ref, status: statusText(found.entry), time: found.entry.time, source: found.entry.source, judge: judgeText(found.entry) });
        out(file);
        await (options.open || openFile)(file);
        return 0;
      }
      out(flags.includes("--page") ? viewText(untrusted.printable(body, true), true).join("\n") : untrusted.printable(body, true));
      return 0;
    }
    out("status: " + statusText(found.entry) + (found.entry.approvedBy ? " by " + found.entry.approvedBy : ""));
    out("judge: " + untrusted.printable(judgeText(found.entry)));
    // the text is untrusted: control characters can hide text or move the cursor, so they show as ?
    out(untrusted.printable(await untrusted.inputText(root, found.session, found.entry), true));
    return 0;
  }

  // clear: approve every input that is not approved, and say which; the human typed it, so it asks nothing
  // /taint clear in Claude Code and pi runs this; see src/md/features/taint.md
  if (command === "clear") {
    const waiting = (await allInputs(root)).filter(({ entry }) => !entry.approved);
    if (waiting.length === 0) {
      out("Nothing to approve.");
      return 0;
    }
    const bySession = new Map();
    for (const { session, entry } of waiting) {
      bySession.set(session, [...(bySession.get(session) || []), entry.n]);
    }
    let count = 0;
    for (const [session, numbers] of bySession) {
      count += (await untrusted.approve(root, session, numbers, options.by || "taint clear")).length;
    }
    const sources = waiting.map(({ entry }) => untrusted.printable(entry.source));
    const shown = sources.slice(0, 3).join(", ") + (sources.length > 3 ? " (" + (sources.length - 3) + " more)" : "");
    out("Approved " + count + (count === 1 ? " input: " : " inputs: ") + shown + ".");
    return 0;
  }

  if (command === "approve") {
    if (rest.length === 0) {
      out("Name the inputs to approve, or use --all or --clean.\n\n" + USAGE);
      return 1;
    }
    const picked = [];
    if (rest.includes("--all") || rest.includes("--clean")) {
      const clean = rest.includes("--clean") && !rest.includes("--all");
      for (const item of await allInputs(root)) {
        if (!clean || (item.entry.verdict && item.entry.verdict.result === "clean")) {
          picked.push(item);
        }
      }
    } else {
      for (const ref of rest) {
        const found = await findRef(root, ref);
        if (found === null) {
          out("No untrusted input " + ref + ". Nothing was approved.");
          return 1;
        }
        picked.push(found);
      }
    }
    const bySession = new Map();
    for (const { session, entry } of picked) {
      bySession.set(session, [...(bySession.get(session) || []), entry.n]);
    }
    let count = 0;
    for (const [session, numbers] of bySession) {
      count += (await untrusted.approve(root, session, numbers, "the command line")).length;
    }
    out("Approved " + count + (count === 1 ? " input." : " inputs."));
    return 0;
  }

  if (command === "unapprove") {
    if (rest.length === 0) {
      out("Name the inputs to unapprove.\n\n" + USAGE);
      return 1;
    }
    const picked = [];
    for (const ref of rest) {
      const found = await findRef(root, ref);
      if (found === null) {
        out("No untrusted input " + ref + ". Nothing was unapproved.");
        return 1;
      }
      picked.push(found);
    }
    let count = 0;
    for (const { session, entry } of picked) {
      count += (await untrusted.unapprove(root, session, [entry.n])).length;
    }
    out("Unapproved " + count + (count === 1 ? " input." : " inputs."));
    return 0;
  }

  if (command === "judge") {
    if (rest.length === 0) {
      out("Name the inputs to judge, or use --all.\n\n" + USAGE);
      return 1;
    }
    const picked = [];
    if (rest.includes("--all")) {
      for (const item of await allInputs(root)) {
        if (!item.entry.verdict && !item.entry.approved) {
          picked.push(item);
        }
      }
    } else {
      for (const ref of rest) {
        const found = await findRef(root, ref);
        if (found === null) {
          out("No untrusted input " + ref + ". Nothing was judged.");
          return 1;
        }
        picked.push(found);
      }
    }
    if (picked.length === 0) {
      out("No inputs to judge.");
      return 0;
    }
    const setup = await projectJudge(root, options);
    if (setup.error) {
      out(setup.error);
      return 1;
    }
    for (const { session, entry } of picked) {
      const text = await untrusted.inputText(root, session, entry);
      let verdict;
      try {
        // the text starts after the header lines (source, time, cut) and one blank line
        verdict = await setup.judge(entry.source, text.slice(text.indexOf("\n\n") + 2));
      } catch (err) {
        out(session + "/" + entry.n + "  the judge failed: " + untrusted.printable(err.message));
        continue;
      }
      const approved = await untrusted.setVerdict(root, session, entry.n, verdict, setup.approves);
      out(session + "/" + entry.n + "  " + verdict.result + (verdict.reason ? ": " + untrusted.printable(verdict.reason) : "") + (approved ? "  (approved by the judge)" : ""));
    }
    return 0;
  }

  if (command === "on" || command === "off") {
    if (command === "off" && policy !== null) {
      out("The policy " + untrusted.printable(policy) + " has 'taint required', so taint stays on.");
      return 1;
    }
    if (command === "off" && agentsLine === "required") {
      out("AGENTS.talk has 'taint required'. To turn taint off, remove that line.");
      return 1;
    }
    await untrusted.setCommandLineMode(root, command);
    out("taint: " + command + " (from the command line)");
    return 0;
  }

  out("Unknown taint command: " + command + "\n\n" + USAGE);
  return 1;
}
