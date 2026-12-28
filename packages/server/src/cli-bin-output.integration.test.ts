import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const binDir = fileURLToPath(new URL("../bin", import.meta.url));
const expectedOutput = `${"x".repeat(1_000_000)}END\n`;

describe("roughdraft bin output through a pipe", () => {
  let tempDir: string;
  let child: ChildProcessWithoutNullStreams | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-bin-"));
    fs.cpSync(binDir, path.join(tempDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(tempDir, "dist"));
    fs.writeFileSync(
      path.join(tempDir, "package.json"),
      JSON.stringify({ type: "module" }),
    );
    // Stands in for the built CLI so the test does not need a build.
    fs.writeFileSync(
      path.join(tempDir, "dist", "cli.js"),
      'export async function runCli() { console.log("x".repeat(1_000_000) + "END"); return 3; }\n',
    );
  });

  afterEach(() => {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    child = undefined;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function spawnBin(): ChildProcessWithoutNullStreams {
    child = spawn(
      process.execPath,
      [path.join(tempDir, "bin", "roughdraft.mjs")],
      {
        env: {
          ...process.env,
          ROUGHDRAFT_STATE_DIR: path.join(tempDir, "state"),
          ROUGHDRAFT_STATE_FILE: undefined,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    return child;
  }

  it("delivers the complete output and exit code to a slow reader", async () => {
    const bin = spawnBin();
    const chunks: Buffer[] = [];
    // A "readable" listener that does not read yet: the pipe fills up, and Node
    // does not discard the buffered bytes when the child exits.
    let reading = false;
    const drain = () => {
      if (!reading) return;
      let chunk: Buffer | null = bin.stdout.read();
      while (chunk !== null) {
        chunks.push(chunk);
        chunk = bin.stdout.read();
      }
    };
    bin.stdout.on("readable", drain);
    setTimeout(() => {
      reading = true;
      drain();
    }, 100);

    const code = await new Promise<number | null>((resolve) => {
      bin.once("close", resolve);
    });
    const output = Buffer.concat(chunks).toString("utf8");

    expect(output.length).toBe(expectedOutput.length);
    expect(output.endsWith("END\n")).toBe(true);
    expect(code).toBe(3);
  }, 10_000);

  it("exits quietly when the reader closes the pipe early", async () => {
    const bin = spawnBin();
    let stderr = "";
    bin.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    bin.stdout.once("data", () => bin.stdout.destroy());

    const outcome = await new Promise<"exited" | "hung">((resolve) => {
      const timeout = setTimeout(() => resolve("hung"), 4_000);
      bin.once("close", () => {
        clearTimeout(timeout);
        resolve("exited");
      });
    });

    expect(outcome).toBe("exited");
    expect(stderr).not.toMatch(/EPIPE|^\s+at /m);
  }, 10_000);
});
