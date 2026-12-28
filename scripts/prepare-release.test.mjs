import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const scriptsDirectory = path.dirname(fileURLToPath(import.meta.url));
const skip = process.platform === "win32" && "the fake npm is a shebang script";

const packageName = "@fixture-scope/fixture-package";
const version = "1.2.3-test.1";
const archiveName = `fixture-scope-fixture-package-${version}.tgz`;
const archiveContents = "fixture archive contents\n";

const packReports = {
  "npm 10 (array)": [{ filename: archiveName }],
  "npm 12 (object keyed by package name)": {
    [packageName]: { filename: archiveName },
  },
};

async function createFixture(t, packReport) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "prepare-release-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const root = path.join(directory, "repository");
  const bin = path.join(directory, "bin");
  await mkdir(path.join(root, "scripts"), { recursive: true });
  await mkdir(path.join(root, "packages", "server"), { recursive: true });
  await mkdir(bin);

  const scripts = (await readdir(scriptsDirectory)).filter(
    (name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs"),
  );
  for (const name of scripts) {
    await copyFile(
      path.join(scriptsDirectory, name),
      path.join(root, "scripts", name),
    );
  }
  await copyFile(
    path.join(scriptsDirectory, "..", "packages", "server", "release-info.mjs"),
    path.join(root, "packages", "server", "release-info.mjs"),
  );
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({
      name: packageName,
      version,
      repository: {
        type: "git",
        url: "git+https://github.com/fixture-owner/fixture-repo.git",
      },
    }),
  );

  const fakeNpm = path.join(bin, "npm");
  await writeFile(
    fakeNpm,
    `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args[0] !== "pack" || !args.includes("--pack-destination")) process.exit(2);
const destination = args[args.indexOf("--pack-destination") + 1];
writeFileSync(join(destination, ${JSON.stringify(archiveName)}), ${JSON.stringify(archiveContents)});
process.stdout.write(${JSON.stringify(JSON.stringify(packReport))});
`,
  );
  await chmod(fakeNpm, 0o755);

  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(GITHUB|GIT)_/.test(key)),
  );
  Object.assign(env, {
    PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(
      path.delimiter,
    ),
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture User",
    GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture User",
    GIT_COMMITTER_EMAIL: "fixture@example.test",
  });

  const run = (command, args) =>
    execFile(command, args, { cwd: root, env, encoding: "utf8" });
  await run("git", ["init", "--quiet", "--initial-branch=main"]);
  await run("git", ["add", "--all"]);
  await run("git", ["commit", "--quiet", "-m", "fixture"]);
  const commit = (await run("git", ["rev-parse", "HEAD"])).stdout.trim();

  return { root, run, commit };
}

for (const [format, packReport] of Object.entries(packReports)) {
  const title = `prepare-release accepts the ${format} pack report`;
  test(title, { skip }, async (t) => {
    const { root, run, commit } = await createFixture(t, packReport);

    // Rejects on a non-zero exit, with the script's stderr in the message.
    await run(process.execPath, [
      path.join(root, "scripts", "prepare-release.mjs"),
    ]);

    const releases = path.join(root, ".context", "release");
    const [releaseName, ...others] = await readdir(releases);
    assert.deepEqual(others, []);
    const release = path.join(releases, releaseName);
    const sha256 = createHash("sha256").update(archiveContents).digest("hex");

    assert.equal(
      await readFile(path.join(release, archiveName), "utf8"),
      archiveContents,
    );
    assert.equal(
      await readFile(path.join(release, "SHA256SUMS.txt"), "utf8"),
      `${sha256}  ${archiveName}\n`,
    );
    const releaseManifest = JSON.parse(
      await readFile(path.join(release, "release-manifest.json"), "utf8"),
    );
    assert.equal(releaseManifest.commit, commit);
    assert.equal(releaseManifest.dirty, false);
    assert.equal(releaseManifest.sha256, sha256);
  });
}
