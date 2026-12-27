// node rewind.mjs AGENT MESSAGE: Paseo drops MESSAGE and all after it, on the phone too. The paseo command has no
// word for this, the client library that comes with it has.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [agent, message] = process.argv.slice(2);
setTimeout(() => (console.error("Paseo did not answer"), process.exit(1)), 20_000).unref();
const libs = process.env.PATH.split(path.delimiter).map((dir) => path.join(dir, "paseo")).filter((file) => fs.existsSync(file))
  .map((file) => path.join(path.dirname(fs.realpathSync(file)), "..", "node_modules", "@getpaseo", "client", "dist", "node", "lean.js"));
const lib = libs.find((file) => fs.existsSync(file)); // the first paseo may be somebody's wrapper
if (!lib) throw new Error("Paseo's client library is not where it was");
const { createLeanHostClient } = await import(pathToFileURL(lib).href);
// The daemon's socket for its own user, without a password.
const home = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");
const { ownerEndpoint } = JSON.parse(fs.readFileSync(path.join(home, "paseo.pid"), "utf8"));
const client = createLeanHostClient(ownerEndpoint, { clientId: `paseo-bridge-${process.pid}`, clientType: "cli" });
try {
  await client.connect();
  await client.rewindAgent(agent, message, "conversation");
  process.exit(0);
} catch (error) {
  console.error(String(error?.message ?? error));
  process.exit(1);
}
