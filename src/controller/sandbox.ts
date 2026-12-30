import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export interface Sandbox {
  /** False means "for tests only": live boards refuse it. */
  readonly isolated: boolean;
  readonly description: string;
  start(): { child: ChildProcess; kill(): void };
}

export const CONTAINER_FLAGS = [
  "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--user", "65534:65534", "--memory", "256m", "--pids-limit", "64", "--cpus", "0.5",
];

export class ContainerSandbox implements Sandbox {
  readonly isolated = true;
  readonly description: string;
  private readonly engine: string;
  private readonly image: string;

  constructor(engine: string, tag = "cip-agent:local") {
    if (engine !== "docker" && engine !== "podman") throw new Error(`unsupported container engine "${engine}"`);
    this.engine = engine;
    // Pin the exact image, so the log says precisely what ran.
    this.image = execFileSync(engine, ["image", "inspect", "--format", "{{.Id}}", tag], { encoding: "utf8" }).trim();
    this.description = `${engine} ${this.image}`;
  }
  start() {
    const name = `cip-${randomUUID()}`;
    const child = spawn(this.engine, ["run", "--rm", "-i", "--init", "--name", name, ...CONTAINER_FLAGS, this.image],
      { stdio: ["pipe", "pipe", "pipe"] });
    const kill = () => {
      try { execFileSync(this.engine, ["kill", name], { stdio: "ignore", timeout: 20_000 }); } catch { /* already gone */ }
      child.kill("SIGKILL");
    };
    return { child, kill };
  }
}

/** Plain child process with an empty environment and no file writes. Can still open sockets. */
export class ProcessSandbox implements Sandbox {
  readonly isolated = false;
  readonly description = "plain process (tests only)";
  private readonly script: string;
  constructor(root: string) { this.script = join(root, "src/agent/runtime.ts"); }
  start() {
    const child = spawn(process.execPath, ["--permission", `--allow-fs-read=${this.script}`, this.script],
      { env: {}, stdio: ["pipe", "pipe", "pipe"] });
    return { child, kill: () => { child.kill("SIGKILL"); } };
  }
}
