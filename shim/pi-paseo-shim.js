#!/usr/bin/env node
// What Paseo starts instead of `pi`. A session that is open in a terminal is reached through the socket of
// extension/index.ts; for anything else the real pi runs with the same arguments. When the terminal closes, the
// next message from Paseo starts the real pi on that session, so the conversation goes on from the phone.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const BRIDGE_DIR = process.env.PI_PASEO_BRIDGE_DIR ?? path.join(os.homedir(), ".pi", "paseo-bridge");
const at = args.findIndex((arg) => arg === "--session");
const session = at >= 0 ? args[at + 1] : args.find((arg) => arg.startsWith("--session="))?.slice("--session=".length);

const socketPath = session && path.join(BRIDGE_DIR, `${crypto.createHash("sha256").update(path.resolve(session)).digest("hex").slice(0, 20)}.sock`);

function connect() {
  return new Promise((resolve) => {
    if (!socketPath) return resolve(null);
    const socket = net.connect(socketPath);
    const timer = setTimeout(() => (socket.destroy(), resolve(null)), 1000);
    socket.once("connect", () => (clearTimeout(timer), resolve(socket)));
    socket.once("error", () => (clearTimeout(timer), resolve(null)));
  });
}

/** What Paseo asked for when it started this. After a terminal the session file knows better. */
function withoutChoices() {
  return args.filter((arg, i) => !/^--(thinking|model)(=|$)/.test(arg) && !/^--(thinking|model)$/.test(args[i - 1] ?? ""));
}

function startPi(stdio, piArgs) {
  const child = spawn(process.env.PI_REAL_BIN ?? "pi", piArgs, { stdio });
  child.on("error", (error) => {
    process.stderr.write(`pi-paseo-shim: ${error.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  return child;
}

/** Calls onLine for each whole line; both sides speak one JSON object per line. */
function lines(stream, onLine) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const parts = buffer.split("\n");
    buffer = parts.pop();
    for (const line of parts) if (line.trim()) onLine(line);
  });
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

const first = await connect();
if (!first) startPi("inherit", args);
else {
  const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  let target = null; // where Paseo's lines go: the terminal's socket, or the stdin of a real pi
  const waiting = new Map(); // commands the terminal has not answered
  let terminal = false; // the target is the terminal's socket
  let running = false;
  let lastState = null; // the terminal's last answer to get_state
  let reloading = false; // the terminal's pi said it is only loading its plugins again
  let back = null; // waiting for it

  async function untilBack() {
    for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) {
      const socket = await connect();
      if (!socket) continue;
      return use(socket, "again");
    }
  }

  function use(socket, event = "hello") {
    target = socket;
    terminal = true;
    socket.write(`${JSON.stringify({ type: "paseo_bridge", event })}\n`); // the terminal listens to nobody else
    lines(socket, (line) => {
      const message = parse(line);
      if (!message) return;
      if (message.type === "paseo_bridge") return void (reloading = true);
      if (message.type === "response") {
        waiting.delete(message.id);
        if (message.command === "get_state" && message.success && !message.data.sessionFile?.endsWith(".history")) lastState = message.data;
        if (message.command === "prompt" && message.data?.agentInvoked) running = true;
      }
      if (message.type === "agent_start") running = true;
      if (message.type === "agent_end") running = false;
      process.stdout.write(`${line}\n`);
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      target = null;
      for (const [id, command] of waiting) out({ type: "response", id, command, success: false, error: "终端里的 pi 关掉了" });
      waiting.clear();
      if (running) out({ type: "agent_end", messages: [] });
      running = false;
      if (reloading) back = untilBack().then(() => (back = null));
      reloading = false;
    });
  }
  use(first);

  let queue = Promise.resolve();
  lines(process.stdin, (line) => {
    queue = queue.then(async () => {
      const message = parse(line);
      if (!message) return;
      if (!target) await back;
      if (!target) {
        // Paseo looking at the session is no reason to load a pi.
        if (message.type === "get_state" && lastState) {
          return out({ type: "response", id: message.id, command: message.type, success: true, data: { ...lastState, isStreaming: false, isCompacting: false, pendingMessageCount: 0 } });
        }
        if (message.type === "get_session_stats" || message.type === "extension_ui_response") {
          if (message.type === "get_session_stats") out({ type: "response", id: message.id, command: message.type, success: false, error: "终端里的 pi 关掉了" });
          return;
        }
        const again = await connect(); // the session is open in a terminal again
        if (again) use(again);
        else {
          target = startPi(["pipe", "inherit", "inherit"], withoutChoices()).stdin;
          terminal = false;
        }
      }
      if (terminal && message.id !== undefined && message.type !== "extension_ui_response") waiting.set(message.id, message.type);
      target.write(`${line}\n`);
    });
  });
  process.stdin.on("end", () => queue.then(() => (terminal || !target ? process.exit(0) : target.end())));
}
