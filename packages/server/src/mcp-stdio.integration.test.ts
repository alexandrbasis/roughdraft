import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(
  fileURLToPath(new URL("../../..", import.meta.url)),
);
const mcpEntry = path.join(repoRoot, "packages/server/src/mcp.ts");

interface JsonRpcResponse {
  id?: string | number | null;
  result?: {
    capabilities?: { tools?: unknown };
    isError?: boolean;
    content?: Array<{ text?: string }>;
  };
  error?: { code?: number; message?: string };
}

function initializeRequest(id: string | number) {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    },
  };
}

// Speaks the MCP stdio transport: one JSON message per line.
class LineMcpClient {
  readonly child: ChildProcessWithoutNullStreams;
  stdout = "";
  private stderr = "";
  private linesRead = 0;

  constructor(stateDir: string) {
    const code = `
      import { startMcpServer } from ${JSON.stringify(mcpEntry)};
      startMcpServer();
    `;
    this.child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", code],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          ROUGHDRAFT_STATE_DIR: stateDir,
          ROUGHDRAFT_STATE_FILE: undefined,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.stdout += chunk;
    });
    this.child.stderr.on("data", (chunk) => {
      this.stderr += String(chunk);
    });
  }

  send(message: unknown): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async nextMessage(timeoutMs = 4_000): Promise<JsonRpcResponse> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const complete = this.stdout.split("\n").slice(0, -1);
      const line = complete[this.linesRead];
      if (line !== undefined) {
        this.linesRead += 1;
        return JSON.parse(line) as JsonRpcResponse;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(
      `No newline-delimited response within ${timeoutMs}ms. stdout: ${JSON.stringify(this.stdout)} stderr: ${this.stderr}`,
    );
  }

  async endInput(timeoutMs = 4_000): Promise<number | null | "still running"> {
    const closed = new Promise<number | null | "still running">((resolve) => {
      if (this.child.exitCode !== null) return resolve(this.child.exitCode);
      const timeout = setTimeout(() => resolve("still running"), timeoutMs);
      this.child.once("close", (code) => {
        clearTimeout(timeout);
        resolve(code);
      });
    });
    this.child.stdin.end();
    return closed;
  }
}

describe("MCP server over the stdio transport", () => {
  let tempDir: string;
  let client: LineMcpClient;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "roughdraft-mcp-stdio-"));
    client = new LineMcpClient(path.join(tempDir, "state"));
  });

  afterEach(() => {
    if (client.child.exitCode === null) client.child.kill("SIGKILL");
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("answers initialize with exactly one line of JSON", async () => {
    client.send(initializeRequest(1));

    const response = await client.nextMessage();
    await client.endInput();

    expect(response.id).toBe(1);
    expect(response.result?.capabilities?.tools).toBeDefined();
    expect(client.stdout).toMatch(/^[^\n]+\n$/);
  }, 15_000);

  it("reassembles a request split inside a multibyte character", async () => {
    // Wait until the server is reading, so the two writes arrive separately.
    client.send(initializeRequest(1));
    await client.nextMessage();

    const id = "запрос-🙂";
    const bytes = Buffer.from(
      `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" })}\n`,
      "utf8",
    );
    const splitAt = bytes.indexOf(Buffer.from("🙂")) + 2;
    client.child.stdin.write(bytes.subarray(0, splitAt));
    await new Promise((resolve) => setTimeout(resolve, 100));
    client.child.stdin.write(bytes.subarray(splitAt));

    const response = await client.nextMessage();

    expect(response.id).toBe(id);
    expect(response.result).toBeDefined();
  }, 15_000);

  it("reports a parse error for a malformed line and keeps serving", async () => {
    client.child.stdin.write("this is not json\n");

    expect(await client.nextMessage()).toMatchObject({
      id: null,
      error: { code: -32700 },
    });

    client.send(initializeRequest(2));
    expect(await client.nextMessage()).toMatchObject({ id: 2 });
  }, 15_000);

  it("answers ping with an empty result", async () => {
    client.send({ jsonrpc: "2.0", id: 1, method: "ping" });

    const response = await client.nextMessage();

    expect(response).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  }, 15_000);

  it("returns a tool failure as an error result the model can read", async () => {
    const documentPath = path.join(tempDir, "missing.md");
    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "roughdraft_get_review_index",
        arguments: { documentPath },
      },
    });

    const response = await client.nextMessage();

    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content?.[0]?.text).toContain(
      `Markdown file not found: ${documentPath}`,
    );
  }, 15_000);

  it("rejects an unknown tool name as invalid params", async () => {
    client.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "roughdraft_nope", arguments: {} },
    });

    const response = await client.nextMessage();

    expect(response).toMatchObject({ id: 1, error: { code: -32602 } });
    expect(response.result).toBeUndefined();
  }, 15_000);

  it("exits cleanly when stdin closes", async () => {
    client.send(initializeRequest(1));
    await client.nextMessage();

    expect(await client.endInput()).toBe(0);
  }, 15_000);
});
