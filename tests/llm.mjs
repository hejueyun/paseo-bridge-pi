// Fake OpenAI server. The last user message says what to do:
//   ASK / ASK2   asks one / two questions        SLOW<n>  streams w0 w1 … for n half seconds (default 40)
//   FAIL         an error that pi does not try again
//   DOWN<n>      hangs up n times (default: always), as a server that is not running; pi tries again
//   WAIT         6 s before the first word
//   TOOL         runs `sleep 3`, then SLOW8      LONG     2,000 words at once
// pi's request for a summary takes 4 s. Anything else is echoed.
import fs from "node:fs";
import http from "node:http";

const hungUp = {};
const text = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? `[${p.type}]`).join(""));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const option = (label) => ({ label, description: `desc ${label}` });
const colour = { question: "Which colour?", header: "Colour", options: [option("Red"), option("Blue")], multiSelect: false };
const size = { question: "Which sizes?", header: "Size", options: [option("Small"), option("Medium"), option("Large")], multiSelect: true };

http.createServer(async (request, response) => {
  if (request.method === "GET") return response.end(JSON.stringify({ data: [{ id: "fake" }, { id: "fake2" }] }));
  let body = "";
  for await (const chunk of request) body += chunk;
  const { model, messages } = JSON.parse(body);
  // pi-time-sense adds a message of its own behind the user's
  const typed = messages.filter((m) => !/^(<automatic|\[Automatic\])/.test(text(m)));
  const last = typed.at(-1);
  const asked = typed.filter((m) => m.role === "user").at(-1);
  fs.appendFileSync(process.env.LOG, `${JSON.stringify({ model, said: typed.filter((m) => m.role === "user").slice(-2).map(text).join(" > "), n: messages.length, last: messages.slice(-2).map((m) => `${m.role}: ${text(m).slice(0, 700)}`).join(" | ") })}\n`);
  if (last.role === "user" && text(last).includes("FAIL")) return response.writeHead(400).end(JSON.stringify({ error: { message: "bad request" } }));
  const down = last.role === "user" && /DOWN(\d*)/.exec(text(last));
  if (down && (hungUp[text(last)] = (hungUp[text(last)] ?? 0) + 1) <= Number(down[1] || Infinity)) return request.socket.destroy();
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (delta, finish = null) => response.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  const call = (name, args) => (send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }), send({}, "tool_calls"));
  const slow = async (n) => {
    send({ role: "assistant", content: "" });
    for (let i = 0; i < n && !response.destroyed; i++) {
      send({ content: `w${i} ` });
      await sleep(500);
    }
    send({}, "stop");
  };
  const said = text(last);
  if (last.role === "user" && said.includes("WAIT")) await sleep(6000);
  if (messages.some((m) => /summar/i.test(text(m).slice(0, 300)) && m.role !== "user")) {
    await sleep(4000);
    send({ role: "assistant", content: "SUMMARY" });
    send({}, "stop");
  } else if (last.role === "user" && said.includes("ASK")) call("ask_user_question", { questions: said.includes("ASK2") ? [colour, size] : [colour] });
  else if (last.role === "user" && said.includes("TOOL")) {
    send({ role: "assistant", content: "BEFORE " });
    call("bash", { command: "sleep 3; echo tool-output" });
  } else if (last.role !== "user" && text(asked).includes("TOOL")) await slow(8);
  else if (last.role === "user" && said.includes("SLOW")) await slow(Number(/SLOW(\d+)/.exec(said)?.[1] ?? 40));
  else if (last.role === "user" && said.includes("LONG")) {
    for (let i = 0; i < 2000; i++) {
      send({ content: `word${i} ` });
      if (i % 20 === 0) await sleep(5);
    }
    send({}, "stop");
  } else {
    send({ role: "assistant", content: `ECHO ${said.slice(0, 300)}` });
    send({}, "stop");
  }
  response.end("data: [DONE]\n\n");
}).listen(Number(process.env.LLM_PORT), "127.0.0.1");
