#!/usr/bin/env node

import { runCli } from "../dist/cli.js";

// A reader that closes the pipe early, such as `head`, is not a CLI failure.
// A Node parent connects through a socket, which reports other codes.
const closedByReader = ["EPIPE", "ENOTCONN", "ECONNRESET"];
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => {
    if (!closedByReader.includes(error.code)) throw error;
  });
}

const exitCode = await runCli(process.argv.slice(2));

// Pipe writes are asynchronous. process.exit() discards whatever the reader has
// not taken yet, so wait for both streams before exiting.
await Promise.all(
  [process.stdout, process.stderr].map(
    (stream) => new Promise((resolve) => stream.write("", () => resolve())),
  ),
);
process.exit(exitCode);
