import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { runCycle } from "../src/controller/cycle.ts";
import { CONTAINER_FLAGS, ContainerSandbox } from "../src/controller/sandbox.ts";
import { ScriptedModel, setup } from "./helpers.ts";

const engine = process.env.CIP_CONTAINER_ENGINE || "docker";
const ready = spawnSync(engine, ["image", "inspect", "cip-agent:local"]).status === 0;
const skip = ready ? false : `needs ${engine} and the agent image (npm run build:agent)`;

test("inside the container there is no network, writable disk, privilege or secret", { skip }, () => {
  const script = `
    const fs = require("node:fs"), net = require("node:net"), os = require("node:os");
    const out = { uid: process.getuid(), env: Object.keys(process.env).sort(),
      interfaces: Object.keys(os.networkInterfaces()).filter((n) => n !== "lo"),
      caps: /CapEff:\\s*(\\w+)/.exec(fs.readFileSync("/proc/self/status", "utf8"))[1] };
    try { fs.writeFileSync("/app/x", "x"); out.write = "allowed"; } catch (e) { out.write = e.code; }
    const s = net.connect({ host: "1.1.1.1", port: 443, timeout: 3000 });
    const end = (r) => { out.net = r; console.log(JSON.stringify(out)); process.exit(0); };
    s.on("connect", () => end("allowed")).on("error", (e) => end(e.code)).on("timeout", () => end("timeout"));`;
  const r = spawnSync(engine, ["run", "--rm", ...CONTAINER_FLAGS, "--entrypoint", "node", "cip-agent:local", "-e", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.uid, 65534);
  assert.equal(o.write, "EROFS");
  assert.notEqual(o.net, "allowed");
  assert.deepEqual(o.interfaces, []);
  assert.match(o.caps, /^0+$/);
  assert.ok(!o.env.some((k: string) => /KEY|TOKEN|SECRET|CIP|ANTHROPIC|GITHUB/i.test(k)), String(o.env));
});

test("a full cycle runs through the container", { skip }, async () => {
  const s = setup();
  const inference = new ScriptedModel([[["start_discussion", { title: "Hallo", body: "Aus dem Container." }]]]);
  const r = await runCycle({ ...s.deps, inference, sandbox: new ContainerSandbox(engine) });
  assert.equal(r.posts, 1);
});
