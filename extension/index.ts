// Shows a pi session that runs in a terminal in Paseo, live, and lets Paseo steer it.
//
// This extension runs inside the terminal pi. It listens on a unix socket named after the session file and
// speaks pi's RPC dialect there. shim/pi-paseo-shim.js is what Paseo starts instead of `pi`: it connects to
// that socket when the session is open in a terminal, and starts the real pi otherwise. So one process at a
// time writes the session file.
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { askThroughDialogs, type AskPrompt, type Dialog } from "./ask.ts";

// Keep both in step with shim/pi-paseo-shim.js.
const BRIDGE_DIR = process.env.PI_PASEO_BRIDGE_DIR ?? path.join(os.homedir(), ".pi", "paseo-bridge");
const socketFor = (sessionFile: string) =>
  path.join(BRIDGE_DIR, `${crypto.createHash("sha256").update(path.resolve(sessionFile)).digest("hex").slice(0, 20)}.sock`);

const PASEO_HOME = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");
const PASEO_CONFIG = path.join(PASEO_HOME, "config.json");
const SETTINGS = path.join(BRIDGE_DIR, "settings.json");
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHIM = path.join(path.dirname(HERE), "shim", "pi-paseo-shim.js");

// Paseo's pi adapter (dist/server/server/agent/providers/pi/agent.js) reads these out of notifications.
const CAPTURE = "PASEO_ENTRY_CAPTURE";
const SUBMITTED = "PASEO_SUBMITTED_USER_ENTRY";
const COMMAND_RESULT = "PASEO_COMMAND_RESULT";

// What Paseo reads of a running session. An extension's agent_end carries no willRetry, and Paseo then ends the turn
// at agent_end. So one with an error waits here for agent_settled: pi may be about to try again.
const FORWARDED = [
  "agent_start", "turn_start", "message_start", "message_update", "message_end",
  "tool_execution_start", "tool_execution_update", "tool_execution_end", "turn_end", "agent_end", "agent_settled",
] as const;

function log(message: string): void {
  if (!process.env.PI_PASEO_BRIDGE_DEBUG) return;
  try {
    fs.appendFileSync(path.join(BRIDGE_DIR, "debug.log"), `${new Date().toISOString()} ${process.pid} ${message}\n`);
  } catch {}
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function writeJson(file: string, value: unknown): void {
  // Written next to it and renamed: a daemon reading the file never sees half of it.
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
  fs.writeFileSync(`${file}.new`, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(`${file}.new`, file);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part?.type === "text").map((part) => part.text).join("\n\n");
}

const userEntry = (entry: any) => ({ id: entry.id, parentId: entry.parentId ?? null, text: textOf(entry.message.content) });

const paseo = (args: string[]) => run("paseo", args);

/** `output` is what it printed, `trouble` what it complained about: a warning there must not spoil the JSON. */
function run(command: string, args: string[]): Promise<{ code: number | null; output: string; trouble: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
    let output = "";
    let trouble = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (trouble += chunk));
    child.on("error", (error) => resolve({ code: null, output: "", trouble: String(error) }));
    child.on("close", (code) => {
      log(`${command} ${args.join(" ")} -> ${code}: ${(output + trouble).trim().slice(0, 300)}`);
      resolve({ code, output, trouble });
    });
  });
}

type Agent = { id: string; title?: string; running: boolean; archived: boolean };

/** What Paseo has of this session file, whether it began on the phone or here. */
function findAgents(sessionFile: string): Agent[] {
  const root = path.join(PASEO_HOME, "agents");
  const found: Agent[] = [];
  try {
    for (const dir of fs.readdirSync(root)) {
      for (const name of fs.readdirSync(path.join(root, dir))) {
        if (!name.endsWith(".json")) continue;
        const agent = readJson(path.join(root, dir, name));
        if (agent?.provider === "pi" && agent.persistence?.nativeHandle === sessionFile) {
          found.push({ id: agent.id, title: agent.title, running: agent.lastStatus === "running", archived: Boolean(agent.archivedAt) });
        }
      }
    }
  } catch {}
  return found;
}

const findAgent = (sessionFile: string) => findAgents(sessionFile).find((agent) => !agent.archived);

/**
 * Which of Paseo's messages is which of pi's, or nothing when the two conversations differ. A message from the
 * phone has another id there. One that begins with "/" may be a plugin's command, which pi keeps no message of,
 * or a template or skill, which pi has put other words in the place of.
 */
function pairUp(rows: { messageId?: string; text: string }[], users: { id: string; text: string }[]): Map<string, string> | undefined {
  const ids = new Set(users.map((user) => user.id));
  const pairs = new Map<string, string>();
  const failed = new Set<string>();
  const from = (row: number, user: number): boolean => {
    if (row < 0) return user < 0;
    if (failed.has(`${row} ${user}`)) return false;
    const { messageId = "", text } = rows[row]!;
    const command = text.startsWith("/") && !ids.has(messageId);
    const one = users[user];
    if (one && (messageId === one.id || command || (!ids.has(messageId) && text === one.text)) && from(row - 1, user - 1)) {
      pairs.set(one.id, messageId);
      return true;
    }
    if (command && from(row - 1, user)) return true;
    failed.add(`${row} ${user}`);
    return false;
  };
  return from(rows.length - 1, users.length - 1) ? pairs : undefined;
}

/** Whether a daemon runs here. Asking the paseo command costs a second of CPU, this costs nothing. */
function daemonRuns(): boolean {
  try {
    return process.kill(readJson(path.join(PASEO_HOME, "paseo.pid")).pid, 0);
  } catch {
    return false;
  }
}

function errorIn({ output, trouble }: { output: string; trouble: string }): string {
  for (const text of [output, trouble]) {
    try {
      return String(JSON.parse(text).error.message).slice(0, 200);
    } catch {}
  }
  return (trouble || output).trim().split("\n").at(-1)!.slice(0, 200) || "找不到 paseo 命令";
}

/** What Paseo reads of an event. pi's own events carry the whole message so far with every token, twice. */
function slim(event: any): any {
  if (event.type === "turn_end") return { type: "turn_end" };
  if (event.type === "agent_end") {
    const last = event.messages.findLast((one: any) => one.role === "assistant");
    // Stopped by hand. With an error text Paseo calls it a failure and alerts the phone.
    if (last?.stopReason === "aborted") return { type: "agent_end", messages: [{ ...last, errorMessage: undefined }] };
    return { type: "agent_end", messages: last ? [last] : [] };
  }
  if (event.type !== "message_update") return event;
  const { partial: _partial, message: _message, error: _error, ...update } = event.assistantMessageEvent;
  return { type: "message_update", message: { role: "assistant", responseId: event.message.responseId }, assistantMessageEvent: update };
}

// A hook may look at a message for up to two minutes before pi begins (pi-hooks-rules allows that much).
const START_MS = Number(process.env.PI_PASEO_BRIDGE_START_MS ?? 130_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(socketPath);
    probe.once("connect", () => (probe.destroy(), resolve(true)));
    probe.once("error", () => resolve(false));
  });
}

export default function paseoBridge(pi: ExtensionAPI) {
  let ctx: ExtensionContext | null = null;
  let server: net.Server | null = null;
  let socketPath: string | null = null;
  let client: net.Socket | null = null;
  let resuming = false; // Paseo has attached and is still putting back what it remembers of the session
  let compacting = false;
  let aborts = 0;

  // The way to Paseo. It goes away when the daemon restarts, and after an hour without use.
  let linking = false; // a paseo command that opens this session is running
  let cutting = false; // Paseo is dropping what a /tree left behind
  let title: string | undefined; // the record sync() deleted had it, the next one gets it
  let known = false; // Paseo has had this session open since the terminal opened it
  let stopped = false; // used elsewhere, or archived or deleted in Paseo: leave it alone until /paseo-bridge sync
  let asked = false; // /paseo-bridge sync
  let behind = false; // the phone shows something else than the terminal: sync as soon as nobody is busy
  let complained = false;
  let failures = 0;
  let retryAt = 0;
  let timer: NodeJS.Timeout | null = null;

  // The answer in progress, for a Paseo that joins in the middle of it.
  let running = false;
  let failure: any = null; // the agent_end of a failed attempt, until pi gives up
  let responseId: string | undefined;
  const written = new Map<number, { type: "text" | "thinking"; text: string }>();
  let ended: unknown; // the assistant message in `written`, once it is complete
  const tools = new Map<string, unknown[]>(); // start and end of this turn's tool calls
  let held: unknown[] | null = null; // events kept back until Paseo has read the history and listens
  // What Paseo has not seen while it was away. Paseo takes missing turns from the session file only as long as
  // both histories agree, which /tree ends for good; so it gets the file as it was before, and then these.
  let missed: unknown[] | null = null;
  let lastBefore: { id: string; text: string } | undefined; // the last user message when the terminal opened
  let missedFrom = 0; // size of the session file when they began
  let phoneTurnSoon = 0; // Paseo begins a turn of the phone with get_commands; its message follows
  let historyNext = false; // the next get_state comes right before Paseo reads the session file
  const afterRelease: (() => void)[] = [];
  let starting: ((invoked: boolean) => void) | null = null; // the phone's message that pi has not begun on
  const submitted: unknown[] = []; // user messages whose entry id Paseo still waits for
  const dialogs = new Map<string, (answer: string | undefined) => void>();
  const questions = new Map<string, AskPrompt>(); // open ask_user_question calls

  const send = (message: unknown) => {
    if (client && !client.destroyed) client.write(`${JSON.stringify(message)}\n`);
  };
  const reply = (id: unknown, command: string, data?: unknown) =>
    send({ type: "response", id, command, success: true, ...(data === undefined ? {} : { data }) });
  const refuse = (id: unknown, command: string, error: string) => send({ type: "response", id, command, success: false, error });
  /** For what happens in the session: it waits while Paseo is not listening yet. */
  const emit = (message: unknown) => {
    if (held) held.push(message);
    else if (client) send(message);
    else if (missed) record(missed, message);
  };
  function record(events: any[], message: any): void {
    if (message.type === "tool_execution_update") return;
    const update = message.assistantMessageEvent;
    const last = events.at(-1)?.assistantMessageEvent;
    if (last && update?.delta && last.type === update.type && last.contentIndex === update.contentIndex) {
      events[events.length - 1] = { ...message, assistantMessageEvent: { ...update, delta: last.delta + update.delta } };
    } else if (events.push(message) > 20_000) {
      missed = null;
      tell("Paseo 断开太久，中间说的话太多，手机上可能补不全。", "warning");
    }
  }
  const notice = (message: string, notifyType = "info") => ({ type: "extension_ui_request", id: crypto.randomUUID(), method: "notify", message, notifyType });
  const mark = (marker: string, payload: unknown) => notice(`${marker} ${JSON.stringify(payload)}`);
  const tell = (message: string, type: "info" | "warning" | "error" = "info") => ctx?.ui.notify(message, type);
  /** Nobody waits for these, and an error nobody catches ends the terminal's pi. */
  const background = (work: Promise<unknown>) => void work.catch((error) => log(String(error?.stack ?? error)));

  /** Stays above the input line; a notification at the start ends up above the whole conversation. */
  const warn = (message: string) => ctx?.ui.setWidget("paseo-bridge", [`⚠ ${message}`]);

  function captureEntries(reason: string, requestId?: string): void {
    const entries = ctx?.sessionManager.getEntries() ?? [];
    const treeEntries = entries.filter((entry: any) => entry.type === "message" && entry.message?.role === "user").map(userEntry);
    send(mark(CAPTURE, { reason, requestId, treeEntries }));
  }

  /** pi gives a user message its entry id after message_end; the message object stays the same one. */
  function sendSubmitted(): void {
    const entries = ctx?.sessionManager.getEntries() ?? [];
    for (const message of [...submitted]) {
      const entry = entries.find((candidate: any) => candidate.type === "message" && candidate.message === message);
      if (!entry) continue;
      submitted.splice(submitted.indexOf(message), 1);
      emit(mark(SUBMITTED, { entry: userEntry(entry) }));
    }
  }

  /** What brings Paseo from the session file to where the answer is now. */
  function soFar(): unknown[] {
    if (!running) return [];
    const saved = (ctx?.sessionManager.getEntries() ?? []).map((entry: any) => entry.message).filter(Boolean);
    const message = { role: "assistant", responseId, content: [] };
    return [
      { type: "agent_start" },
      { type: "turn_start" },
      ...(written.size && !saved.includes(ended)
        ? [
            { type: "message_start", message },
            ...[...written].map(([contentIndex, { type, text }]) => ({ type: "message_update", message, assistantMessageEvent: { type: `${type}_delta`, contentIndex, delta: text } })),
            ...(ended ? [{ type: "message_end", message: ended }] : []),
          ]
        : []),
      ...[...tools].filter(([id]) => !saved.some((one: any) => one.role === "toolResult" && one.toolCallId === id)).flatMap(([, events]) => events),
    ];
  }

  /** Paseo went away, or was not there yet. */
  function startMissing(): void {
    const file = ctx?.sessionManager.getSessionFile();
    missed = running ? [{ type: "agent_start" }, { type: "turn_start" }, ...[...tools.values()].filter((events) => events.length === 1).flat()] : [];
    missedFrom = file && fs.existsSync(file) ? fs.statSync(file).size : 0;
  }

  /** The session file for Paseo to read: without what it gets as events, and nothing is added meanwhile. */
  function historyFile(): string {
    const content = fs.readFileSync(ctx!.sessionManager.getSessionFile()!);
    const copy = `${socketPath}.history`;
    fs.writeFileSync(copy, missed ? content.subarray(0, missedFrom) : content, { mode: 0o600 });
    return copy;
  }

  /**
   * In a turn that the phone began, Paseo takes any end of a run for the end of that turn, and any user message
   * for the one from the phone. So what it missed goes in as text there.
   */
  function insidePhoneTurn(events: any[]): unknown[] {
    const kept = events.flatMap((event) => {
      if (["agent_start", "turn_start", "turn_end", "agent_end"].includes(event.type)) return [];
      const [marker, entry] = [String(event.message ?? "").split(" ", 1)[0], event.message];
      if (marker !== SUBMITTED) return [event];
      return asText(`（终端里问的）${JSON.parse(entry.slice(SUBMITTED.length)).entry.text}\n\n`);
    });
    return running ? [{ type: "agent_start" }, { type: "turn_start" }, ...kept] : kept;
  }

  /** An error from while Paseo was away is shown, but it is no news to alert the phone about. */
  function withoutAlarm(event: any): unknown[] {
    const error = event.type === "agent_end" && event.messages[0]?.errorMessage;
    return error ? [...asText(`（出错：${error}）\n\n`), { type: "agent_end", messages: [] }] : [event];
  }

  function asText(text: string): unknown[] {
    const message = { role: "assistant", content: [] };
    return [{ type: "message_start", message }, { type: "message_update", message, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } }, { type: "message_end", message }];
  }

  function release(phoneTurn = false): void {
    if (!held) return;
    if (!phoneTurn && Date.now() - phoneTurnSoon < 1500) {
      const socket = client;
      setTimeout(() => client === socket && release(), 1600);
      return;
    }
    // A question that has its answer would open on the phone and stay there.
    const answered = new Set(held.filter((event: any) => event.type === "tool_execution_end" && event.toolName === "ask_user_question").map((event: any) => event.toolCallId));
    const shown = held.filter((event: any) => event.type !== "tool_execution_start" || !answered.has(event.toolCallId));
    const news = missed ? shown.flatMap(withoutAlarm) : shown;
    const events = phoneTurn ? insidePhoneTurn(news) : news;
    held = missed = null;
    fs.rmSync(`${socketPath}.history`, { force: true });
    for (const event of events) send(event);
    for (const question of questions.values()) background(askPaseo(question));
    for (const then of afterRelease.splice(0)) then();
  }

  function state(): Record<string, unknown> {
    const session = ctx!.sessionManager;
    return {
      model: ctx!.model ?? null,
      thinkingLevel: pi.getThinkingLevel(),
      isStreaming: !ctx!.isIdle(),
      isCompacting: compacting && !ctx!.isIdle(),
      sessionFile: session.getSessionFile(),
      sessionId: session.getSessionId(),
      sessionName: session.getSessionName(),
      autoCompactionEnabled: true,
      messageCount: session.getEntries().filter((entry: any) => entry.type === "message").length,
      pendingMessageCount: ctx!.hasPendingMessages() ? 1 : 0,
      contextUsage: ctx!.getContextUsage(),
    };
  }

  async function prompt(command: any): Promise<void> {
    const text = String(command.message ?? "");
    const [name, payload] = text.split(" ", 2);
    if (name === "/paseo_capture_entries" || name === "/paseo_tree") {
      const { requestId, reason } = JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8"));
      // cut() asked for it, after the terminal went back.
      if (name === "/paseo_tree" && cutting) send(mark(COMMAND_RESULT, { requestId, ok: true }));
      else if (name === "/paseo_tree") send(mark(COMMAND_RESULT, { requestId, ok: false, error: "这个对话开在终端里，回退请在终端里用 /tree" }));
      else captureEntries("command", requestId);
      historyNext = reason === "history";
      reply(command.id, "prompt");
      return;
    }
    await submit(command, "followUp");
    // A plugin's command may end without a model run: Paseo finds that out itself when nothing is claimed here.
    if (text.startsWith("/") && pi.getCommands().some((one) => one.source === "extension" && one.name === name.slice(1))) return reply(command.id, "prompt", {});
    if (!ctx!.isIdle()) return reply(command.id, "prompt", { agentInvoked: true });
    // Only the start of a run shows that pi took the message: a plugin may have dealt with it, or it failed.
    starting?.(true);
    const answer = (invoked: boolean) => {
      if (starting === answer) starting = null;
      if (!invoked) send(notice("终端里的 pi 没有开始回答这条消息，原因看终端。", "warning"));
      reply(command.id, "prompt", { agentInvoked: invoked });
    };
    starting = answer;
    while (starting === answer) {
      await sleep(START_MS);
      if (starting === answer && ctx?.isIdle() !== false) answer(false);
    }
  }

  async function submit(command: any, deliverAs: "steer" | "followUp"): Promise<void> {
    // Busy without a run: /compact or the summary of a /tree, and pi refuses messages meanwhile.
    for (const before = aborts; !ctx!.isIdle() && !running; await sleep(50)) if (aborts !== before) throw new Error("停止了，这条消息没有发出去");
    const text = String(command.message ?? "");
    const content = command.images?.length ? [{ type: "text", text }, ...command.images] : text;
    const prompted = command.type === "prompt";
    pi.sendUserMessage(content as any, { ...(prompted ? { expandPromptTemplates: true } : {}), ...(prompted && ctx!.isIdle() ? {} : { deliverAs }) });
  }

  async function handle(command: any): Promise<void> {
    const { id, type } = command;
    if (type === "paseo_bridge" && command.event === "hello") return;
    const restoring = resuming && type === "set_model";
    if (type !== "get_state" && type !== "get_available_models") resuming = false;
    // While Paseo opens a session it only asks and sets things. Someone who writes or stops is listening.
    if (!/^[gs]et_/.test(type) && !String(command.message ?? "").startsWith("/paseo_")) release(type === "prompt");
    switch (type) {
      case "prompt":
        return prompt(command);
      case "steer":
      case "follow_up":
        reply(id, type); // Paseo waits a minute at most, a compaction may take longer
        return submit(command, type === "steer" ? "steer" : "followUp");
      case "abort":
        // An open question does not listen to the abort: it would stay on the terminal's screen.
        for (const toolCallId of questions.keys()) pi.events.emit("rpiv:ask-user:answer", { toolCallId, cancel: true });
        aborts++;
        ctx!.abort();
        // pi answers once the run has ended; Paseo takes an aborted message after the answer for an error.
        for (let i = 0; i < 100 && !ctx!.isIdle(); i++) await sleep(50);
        return reply(id, type);
      case "get_state":
        if (historyNext && held) {
          historyNext = false;
          held = missed ?? soFar();
          const entries = ctx!.sessionManager.getEntries();
          if (!missed) submitted.splice(0, Infinity, ...submitted.filter((message) => !entries.some((entry: any) => entry.message === message)));
          return reply(id, type, { ...state(), sessionFile: historyFile() });
        }
        return reply(id, type, state());
      case "paseo_bridge": // "again": the shim is back after /reload; Paseo noticed nothing
        resuming = false;
        return;
      case "get_messages": {
        const entries = ctx!.sessionManager.buildContextEntries();
        return reply(id, type, { messages: entries.filter((entry: any) => entry.type === "message").map((entry: any) => entry.message) });
      }
      case "get_session_stats":
        return reply(id, type, { contextUsage: ctx!.getContextUsage() });
      case "get_commands":
        phoneTurnSoon = Date.now();
        return reply(id, type, { commands: pi.getCommands() });
      case "get_available_models":
        return reply(id, type, { models: ctx!.modelRegistry.getAvailable() });
      case "set_model": {
        // The terminal's model is the newer choice.
        if (restoring) return reply(id, type, ctx!.model);
        const model = ctx!.modelRegistry.find(command.provider, command.modelId);
        if (!model || !(await pi.setModel(model))) return refuse(id, type, `Model not available: ${command.provider}/${command.modelId}`);
        return reply(id, type, model);
      }
      case "set_thinking_level":
        pi.setThinkingLevel(command.level);
        return reply(id, type);
      case "compact":
        ctx!.compact({
          customInstructions: command.customInstructions,
          onComplete: () => reply(id, type),
          onError: (error: Error) => refuse(id, type, error.message),
        });
        return;
      case "extension_ui_response":
        dialogs.get(id)?.(command.cancelled ? undefined : command.value);
        return;
      default:
        // Word for word what pi says: Paseo recognises it for clear_queue and goes on to abort.
        return refuse(id, type, `Unknown command: ${type}`);
    }
  }

  /** The first words tell a shim from anything else, which must not push Paseo out: it would miss what is said then. */
  function greet(socket: net.Socket, first: string): void {
    if (first.startsWith('{"type":"paseo_bridge"')) return attach(socket, first);
    log("refused a connection that is not the shim's");
    let id: unknown;
    try {
      id = JSON.parse(first.split("\n", 1)[0]).id;
    } catch {}
    const error = "This socket is for Paseo only. From a script: paseo send ID TEXT, paseo stop ID (paseo ls shows the ID)";
    socket.end(`${JSON.stringify({ type: "response", id, success: false, error })}\n`);
  }

  function attach(socket: net.Socket, first: string): void {
    client?.destroy(); // Paseo restarted its side
    client = socket;
    resuming = true;
    stopped = historyNext = false;
    phoneTurnSoon = 0;
    if (!linking) known = true;
    if (!missed) submitted.length = 0;
    held = missed ?? soFar();
    let buffer = "";
    const read = (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines.filter((one) => one.trim())) {
        let command: any;
        try {
          command = JSON.parse(line);
        } catch {}
        if (typeof command?.type !== "string") {
          log(`not a command: ${line.slice(0, 200)}`);
          continue;
        }
        log(`<- ${command.type}`);
        handle(command).catch((error) => refuse(command.id, command.type, String(error?.message ?? error)));
      }
    };
    socket.on("data", read);
    socket.on("close", () => {
      if (client !== socket) return;
      client = null;
      if (!held) startMissing();
      held = starting = null;
      afterRelease.length = 0;
      for (const answer of dialogs.values()) answer(undefined);
      retryAt = Math.max(retryAt, Date.now() + 2000); // an archived session is marked so a moment later
      log("detached");
    });
    captureEntries("session_start");
    // Opened from the phone: nothing tells when Paseo listens. link() knows.
    if (!linking) setTimeout(() => client === socket && !linking && release(), 1000);
    log("attached");
    read(first);
  }

  async function listen(sessionFile: string): Promise<boolean> {
    const at = socketFor(sessionFile);
    fs.mkdirSync(BRIDGE_DIR, { recursive: true, mode: 0o700 });
    if (await isLive(at)) {
      warn("这个对话已经开在另一个终端里了，两边一起用会分成两支。");
      return false;
    }
    fs.rmSync(at, { force: true });
    server = net.createServer((socket) => {
      // The probe of another terminal connects and leaves without a word.
      socket.setEncoding("utf8").once("data", (first) => greet(socket, String(first)));
      socket.on("error", () => {});
    });
    socketPath = at;
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(at, resolve);
    });
    fs.chmodSync(at, 0o600);
    return true;
  }

  function close(reason?: string): void {
    // The shim waits for the socket to come back after /reload, instead of starting a pi of its own.
    if (reason === "reload") client?.end(`${JSON.stringify({ type: "paseo_bridge", event: "reload" })}\n`);
    else client?.end();
    server?.close();
    if (timer) clearInterval(timer);
    if (socketPath) for (const file of [socketPath, `${socketPath}.history`]) fs.rmSync(file, { force: true });
    client = server = socketPath = timer = ctx = held = missed = starting = failure = null;
    title = undefined;
    cutting = running = linking = known = stopped = asked = behind = false;
    questions.clear();
  }

  /** Makes Paseo open this session, which starts the shim. pi writes the file only with the first answer. */
  async function link(): Promise<void> {
    const file = ctx?.sessionManager.getSessionFile();
    const here = server;
    if (client || linking || stopped || !here || !file || !fs.existsSync(file) || !installed()) return;
    const agent = findAgent(file);
    if (!agent && known) {
      stopped = true; // archived or deleted over there; what is said now follows when the phone opens it again
      return;
    }
    if (!agent && !asked && !auto()) return;
    if (!agent) missed = null; // it begins with the whole file
    // Once Paseo has reached this terminal, "running" is the terminal's own answer.
    if (agent?.running && !known) {
      stopped = true;
      missed = null;
      return warn("手机上这个对话还在回复。等它停下，再退出 pi 重新打开，不然会分成两支。");
    }
    linking = true;
    // Setting what is set opens the session like the phone does: it leaves a phone alone that was faster. The
    // first time the session may have a pi of its own over there, and only a reload ends that.
    let result = known && agent ? await paseo(["agent", "update", agent.id, "--thinking", pi.getThinkingLevel(), "--json"]) : null;
    if (server !== here) return; // the terminal has gone on to another session
    if (!client) {
      result = agent
        ? await paseo(["agent", "reload", agent.id, "--json"])
        : await paseo(["import", "--provider", "pi", file, "--cwd", ctx!.cwd, "--json"]);
    }
    if (server !== here) return;
    linking = false;
    release();
    if (client) {
      const id = findAgent(file)?.id;
      if (title && id) background(paseo(["agent", "update", id, "--name", title, "--json"]));
      title = undefined;
      if (agent && !known) background(checkHistory(agent.id));
      known = true;
      failures = 0;
      complained = false;
      return;
    }
    retryAt = Date.now() + Math.min(300_000, 5000 * 2 ** failures++);
    if (!complained) tell(`没连上 Paseo，会自动再试：${!result || result.code === 0 ? "它没有用这个插件的启动脚本，退出 pi 再打开试试" : errorIn(result)}`, "warning");
    complained = true;
  }

  /** Paseo does not say so when the two histories differ and it left out what it did not have. */
  async function checkHistory(agentId: string): Promise<void> {
    const last = lastBefore; // what came later is on its way as events
    const here = server;
    const { code, output } = await paseo(["logs", agentId, "--json"]);
    if (code !== 0 || !last || server !== here) return;
    // A message from the phone has an id of its own there, so only its text can be compared, and not even that
    // when pi has put a template or skill in its place.
    const there = JSON.parse(output).items.filter((item: any) => item.type === "user_message");
    if (there.some((item: any) => item.messageId === last.id) || there.slice(-3).some((item: any) => item.text === last.text || item.text.startsWith("/"))) return;
    behind = true;
  }

  /** Where /end-review returns to, during a /review (pi-review): that is a branch of its own from the beginning. */
  function reviewFrom(branch: any[]): string | undefined {
    const review = branch.findLast((entry) => entry.type === "custom" && entry.customType === "review-session")?.data;
    return review?.active ? review.originId : undefined;
  }

  /** What the phone shows for a place in the session. During a review it keeps the conversation, with the review below. */
  function shown(leaf: string | null): any[] {
    if (!leaf) return [];
    const session = ctx!.sessionManager;
    const branch: any[] = session.getBranch(leaf);
    const from = reviewFrom(branch);
    const origin: any[] = from ? session.getBranch(from) : [];
    return [...origin, ...branch.filter((entry) => !origin.some((other) => other.id === entry.id))];
  }

  /** After a /tree in the terminal: Paseo drops the same messages. */
  async function cut(oldLeaf: string | null): Promise<void> {
    const session = ctx!.sessionManager;
    const agent = findAgent(session.getSessionFile() ?? "");
    const here = server;
    if (!here || !agent || behind) return;
    const before = shown(oldLeaf);
    const after = shown(session.getLeafId());
    const without = (entries: any[], others: any[]) => entries.filter((entry) => entry.type === "message" && !others.some((other) => other.id === entry.id));
    const [gone, back] = [without(before, after), without(after, before)];
    if (!gone.length && !back.length) return;
    // Paseo can only drop the end, from a user message on.
    if (back.length || gone[0].message.role !== "user" || !client || held || running || cutting) return void (behind = true);
    // Paseo must not hear of a new answer meanwhile: it would stop it for this.
    startMissing();
    held = missed;
    cutting = true;
    let done = false;
    try {
      const { code, output } = await paseo(["logs", agent.id, "--json"]);
      if (code !== 0) return;
      const users = before.filter((entry) => entry.type === "message" && entry.message.role === "user").map(userEntry);
      const rows = JSON.parse(output).items.filter((item: any) => item.type === "user_message");
      const target = pairUp(rows, users)?.get(gone[0].id);
      // Without `held` the phone has begun something in the meantime.
      if (!target || !held || server !== here) return;
      done = (await run("node", [path.join(HERE, "rewind.mjs"), agent.id, target])).code === 0;
    } finally {
      if (server === here) {
        cutting = false;
        release();
        if (!done) {
          log("cut failed");
          behind = true;
        }
      }
    }
  }

  /** Puts the whole session on the phone, whatever is there now. Paseo never fills gaps, so it starts over. */
  async function sync(): Promise<void> {
    if (!installed()) return tell("还没装好，先运行 /paseo-bridge install", "warning");
    if (!enabled(ctx!)) return tell("这个对话没有开在终端里，手机上看到的就是完整的。");
    if (!daemonRuns()) return tell("Paseo 没开，先运行 paseo daemon start", "warning");
    if (running || !ctx!.isIdle()) return tell("模型还在忙，等它停下再运行一次。", "warning");
    await open();
    const file = ctx!.sessionManager.getSessionFile();
    const here = server;
    if (!here || !file) return; // open() has said why
    const cwd = ctx!.cwd;
    while (linking || cutting) await sleep(100);
    if (server !== here) return;
    asked = true;
    if (!fs.existsSync(file)) return tell("模型回第一句话以后，这个对话就会出现在手机上。");
    const old = findAgents(file);
    if (old.some((agent) => agent.running) && !known) return tell("手机上这个对话还在回复，等它停下再运行一次。", "warning");
    linking = true; // the timer keeps out
    behind = false;
    tell("正在同步…");
    for (const { id } of old) {
      const result = await paseo(["delete", id, "--json"]);
      if (result.code === 0) continue;
      if (server !== here) break;
      linking = false;
      return tell(`没同步成：${errorIn(result)}`, "error");
    }
    // The terminal has gone on to another session: this one must not stay deleted.
    if (server !== here) return void (await paseo(["import", "--provider", "pi", file, "--cwd", cwd, "--json"]));
    for (let i = 0; i < 50 && client; i++) await sleep(100);
    ctx!.ui.setWidget("paseo-bridge", undefined);
    linking = stopped = known = complained = false;
    retryAt = failures = 0;
    title = old.find((agent) => !agent.archived)?.title ?? old[0]?.title;
    await link();
    if (server !== here || !client) return; // link() has said why, and tries again
    tell("同步好了，手机上是完整的对话。手机上原来开着的那一页要退出来重新点进去。");
  }

  /** Paseo could not follow: sync by itself, between two answers. */
  async function catchUp(): Promise<void> {
    if (!behind || !client || stopped || linking || cutting || running || !ctx!.isIdle() || !daemonRuns()) return;
    // During a review Paseo would import that alone, and lack the conversation when it ends.
    if (reviewFrom(ctx!.sessionManager.getBranch())) return;
    const file = ctx!.sessionManager.getSessionFile() ?? "";
    const [here, before] = [server, findAgent(file)?.id];
    await sync();
    if (server === here && before && findAgent(file)?.id === before) warn("手机上和这里不一样了，输入 /paseo-bridge sync 重新同步");
  }

  function retry(): void {
    if (client || Date.now() < retryAt || ((known || complained) && !daemonRuns())) return;
    background(link());
  }

  const auto = () => readJson(SETTINGS)?.auto !== false;
  const installed = () => Boolean(readJson(PASEO_CONFIG)?.agents?.providers?.pi?.command?.includes(SHIM));

  /** The socket is there whatever the settings say: without it Paseo would start a second pi on this session. */
  async function open(): Promise<void> {
    const file = ctx?.sessionManager.getSessionFile();
    if (server || !file || !(await listen(file))) return;
    if (findAgent(file)) startMissing();
    lastBefore = ctx!.sessionManager.getBranch().filter((entry: any) => entry.type === "message" && entry.message.role === "user").map(userEntry).at(-1);
    timer = setInterval(() => (retry(), background(catchUp())), 3000);
    timer.unref();
  }

  // --- pi events -----------------------------------------------------------------------------------------

  const enabled = (context: ExtensionContext) => context.mode === "tui" && !process.env.PI_PASEO_BRIDGE_OFF;

  pi.on("session_start", async (event, context) => {
    ctx = context;
    if (!enabled(context)) return;
    await open().catch((error) => log(String(error)));
    if (event.reason === "reload") retryAt = Date.now() + 4000; // the shim comes back by itself
    else background(link());
  });
  pi.on("session_shutdown", async (event) => close(event.reason));

  for (const name of FORWARDED) {
    (pi as any).on(name, async (event: any, context: ExtensionContext) => {
      ctx = context;
      if (!server) return;
      const assistant = event.message?.role === "assistant";
      if (name === "agent_start") {
        running = true;
        failure = null;
        starting?.(true);
      }
      if (name === "agent_end") running = false;
      if (name === "turn_start" || name === "agent_end") tools.clear();
      if (name === "message_start" && assistant) sendSubmitted();
      if (name === "message_start" && assistant) {
        written.clear();
        ended = undefined;
      }
      if (name === "message_end" && assistant) ended = event.message;
      if (name === "message_update") {
        const { type, contentIndex, delta } = event.assistantMessageEvent;
        responseId = event.message.responseId;
        if (type === "text_delta" || type === "thinking_delta") {
          const part = written.get(contentIndex) ?? { type: type === "text_delta" ? "text" : "thinking", text: "" };
          part.text += delta;
          written.set(contentIndex, part as any);
        }
      }
      if (name === "message_end" && event.message?.role === "user") submitted.push(event.message);
      if (name === "tool_execution_start") tools.set(event.toolCallId, [event]);
      if (name === "tool_execution_end") tools.get(event.toolCallId)?.push(event);
      const slimmed = slim(event);
      if (name === "agent_end" && slimmed.messages[0]?.errorMessage) failure = slimmed;
      else if (name !== "agent_settled") emit(slimmed);
      else if (failure) {
        // Stopped by hand while waiting to try again: nothing to alert the phone about. Escape then does not count as
        // aborted, but pi has already taken the failed attempt out of the context, which it does only to go on.
        const last: any = ctx.sessionManager.getLeafEntry();
        const goingOn = last?.type === "context_edit" && !failure.compactFailed;
        emit(event.aborted || goingOn ? { type: "agent_end", messages: [] } : failure);
        failure = null;
      }
      if (name === "turn_end") {
        sendSubmitted();
        captureEntries("turn_end");
      }
      if (name === "message_end" || name === "agent_end") retry();
    });
  }

  pi.on("session_before_compact", async (event: any) => {
    compacting = true;
    emit({ type: "compaction_start", reason: event.reason });
  });
  pi.on("session_compact", async (event: any) => {
    compacting = false;
    emit({ type: "compaction_end", reason: event.reason });
  });
  pi.on("session_compact_failed", async () => {
    compacting = false;
    if (failure) failure.compactFailed = true; // the way out of a full context: it does end here
    emit({ type: "compaction_end" });
  });
  let reviewing = false; // this jump begins a /review: nothing is left behind
  pi.on("session_before_tree", async (event) => void (reviewing = event.preparation.label === "code-review"));
  pi.on("session_tree", async (event) => {
    if (!server || reviewing) return;
    // pi writes down where it went back to only with the next message. Until then the file still ends with what
    // was left, and Paseo, or a pi that opens it, would go on from there. Paseo's own rewind does the same.
    if (!event.summaryEntry) pi.appendEntry("paseo_rewind", {});
    background(cut(event.oldLeafId));
  });
  pi.on("thinking_level_select", async (event) => emit({ type: "thinking_level_changed", level: event.level }));

  // --- ask_user_question: the terminal and the phone show it together, the first answer counts ------------

  const dialog: Dialog = (request) =>
    new Promise((resolve) => {
      const id = crypto.randomUUID();
      dialogs.set(id, (answer) => {
        dialogs.delete(id);
        resolve(answer);
      });
      send({ type: "extension_ui_request", id, ...request });
    });

  async function askPaseo(question: AskPrompt): Promise<void> {
    if (!client || held) return; // release() asks then
    const from = client;
    const answer = await askThroughDialogs(question, dialog);
    // Paseo went away, or the terminal was faster: nothing to pass on.
    if (client !== from || !questions.has(question.toolCallId)) return;
    pi.events.emit("rpiv:ask-user:answer", { toolCallId: question.toolCallId, ...answer });
  }

  pi.events.on("rpiv:ask-user:prompt", (payload: any) => {
    if (!server || !payload?.toolCallId) return;
    questions.set(payload.toolCallId, payload);
    background(askPaseo(payload));
  });
  pi.events.on("rpiv:ask-user:blocked", (payload: any) => {
    if (payload?.active !== false || !questions.delete(payload.toolCallId)) return;
    if (!dialogs.size && !held) return;
    // Answered in the terminal: Paseo keeps its copy open until someone closes it there.
    for (const answer of dialogs.values()) answer(undefined);
    const deny = () => {
      const agent = findAgent(ctx?.sessionManager.getSessionFile() ?? "");
      if (client && agent) background(paseo(["permit", "deny", agent.id, `rpiv-question:${payload.toolCallId}`]));
    };
    if (held) afterRelease.push(deny);
    else deny();
  });
  pi.events.on("rpiv:ask-user:answer-result", (payload: any) => {
    if (payload?.ok === false && payload.code !== "not_found") tell(`手机上的回答没能用上：${payload.reason}`, "warning");
  });

  // --- /paseo-bridge -------------------------------------------------------------------------------------

  function setShim(on: boolean): string {
    const config = readJson(PASEO_CONFIG);
    if (!config) return `读不了 ${PASEO_CONFIG}`;
    const current = config.agents?.providers?.pi?.command;
    const ours = Array.isArray(current) && current.some((part) => String(part).endsWith("pi-paseo-shim.js"));
    if (current && !ours) return `${PASEO_CONFIG} 里已经给 pi 写了别的启动命令，没有动它：${JSON.stringify(current)}`;
    if (on) {
      const agents = (config.agents ??= {});
      const providers = (agents.providers ??= {});
      providers.pi = { ...providers.pi, command: ["/usr/bin/env", "node", SHIM] };
    } else if (ours) {
      delete config.agents.providers.pi.command;
      if (!Object.keys(config.agents.providers.pi).length) delete config.agents.providers.pi;
      if (!Object.keys(config.agents.providers).length) delete config.agents.providers;
      if (!Object.keys(config.agents).length) delete config.agents;
    }
    writeJson(PASEO_CONFIG, config);
    return "";
  }

  function status(): string {
    if (!installed()) return "还没装到 Paseo";
    if (!enabled(ctx!)) return "这个对话没有开在终端里";
    const off = !auto() && !asked && !findAgent(ctx!.sessionManager.getSessionFile() ?? "");
    const here = client ? "手机能看到，也能发消息" : !server || stopped || off ? "没有连到手机" : daemonRuns() ? "在等 Paseo 连过来" : "Paseo 没开，开了会自动连上";
    return `这个对话：${here}`;
  }

  async function choose(): Promise<string> {
    const actions: Record<string, string> = installed()
      ? {
          ...(enabled(ctx!) ? { "同步：把这个对话完整地放到手机上": "sync" } : {}),
          [auto() ? "新对话不再自动出现在手机上（现在：会）" : "新对话自动出现在手机上（现在：不会）"]: auto() ? "auto off" : "auto on",
          "卸载：还原 Paseo 的设置": "uninstall",
        }
      : { "安装：让 Paseo 用这个插件": "install" };
    return actions[(await ctx!.ui.select(status(), Object.keys(actions))) ?? ""] ?? "";
  }

  pi.registerCommand("paseo-bridge", {
    description: "终端里的对话同步到 Paseo，直接回车打开选单",
    handler: async (args, context) => {
      ctx = context;
      const typed = args.trim() || (await choose());
      if (!typed) return;
      const [action, value] = typed.split(/\s+/);
      if (action === "install" || action === "uninstall") {
        const problem = setShim(action === "install");
        if (problem) return tell(problem, "error");
        const { code, output } = await paseo(["reload"]);
        if (code !== 0) return tell(`设置已经写好，但 Paseo 没有重新读取：${output.trim().slice(0, 200)}`, "warning");
        tell(action === "install" ? "装好了。退出 pi 再打开，对话就会出现在手机上。" : "已经还原。");
      } else if (action === "auto" && (value === "on" || value === "off")) {
        fs.mkdirSync(BRIDGE_DIR, { recursive: true, mode: 0o700 });
        writeJson(SETTINGS, { ...readJson(SETTINGS), auto: value === "on" });
        tell(value === "on" ? "新对话会自动出现在手机上。" : "新对话不会自动出现在手机上，要用 /paseo-bridge sync。");
      } else if (action === "sync") {
        await sync();
      } else {
        tell("用法：/paseo-bridge，或者直接写 install、uninstall、auto on、auto off、sync", "warning");
      }
    },
  });
}
