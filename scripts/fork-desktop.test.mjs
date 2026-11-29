import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const workflow = readFileSync(join(root, ".github/workflows/fork-desktop.yml"), "utf8")
  .replaceAll("\r\n", "\n");

function stepScript(name, source = workflow) {
  const block = source.split(`      - name: ${name}\n`)[1]?.split("\n      - ")[0];
  assert.ok(block, `Missing workflow step: ${name}`);
  const match = block.match(/^        run: (.*)$/m);
  assert.ok(match, `Missing run command: ${name}`);
  if (match[1] !== "|") return match[1];
  const lines = block.slice(match.index + match[0].length + 1).split("\n");
  const script = [];
  for (const line of lines) {
    if (line.trim() && !line.startsWith("          ")) break;
    script.push(line.slice(10));
  }
  return script.join("\n");
}

function fixtureDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "multica-desktop-release-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("release installs optional native dependencies for every packaged CPU", () => {
  const result = spawnSync("pnpm", ["config", "get", "supportedArchitectures", "--json"], {
    cwd: root,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  assert.equal(result.status, 0, result.stderr);
  const configured = result.stdout.trim();
  const architectures = configured && configured !== "undefined"
    ? JSON.parse(configured)?.cpu ?? ["current"]
    : ["current"];
  const installed = new Set(architectures.map((arch) => arch === "current" ? process.arch : arch));
  const packaged = [...stepScript("Package desktop installers").matchAll(/--(x64|arm64)\b/g)];
  assert.ok(packaged.length, "Release must declare its CPU targets");
  for (const [, arch] of packaged) {
    assert.ok(installed.has(arch), `Release packages ${arch} without installing its optional native dependencies`);
  }
});

test("packaging omits an absent signing certificate and runs through pnpm", (t) => {
  const directory = fixtureDirectory(t);
  const probe = join(directory, "probe.cjs");
  const output = join(directory, "environment.json");
  writeFileSync(probe, `
const fs = require("node:fs");
fs.writeFileSync(process.env.PROBE_OUTPUT, JSON.stringify({
  command: process.argv[2],
  args: process.argv.slice(3),
  certificate: process.env.CSC_LINK,
  password: process.env.CSC_KEY_PASSWORD,
  discovery: process.env.CSC_IDENTITY_AUTO_DISCOVERY,
}));
`);
  const script = `
node() { "$PROBE_NODE" "$PROBE_SCRIPT" node "$@"; }
pnpm() { "$PROBE_NODE" "$PROBE_SCRIPT" pnpm "$@"; }
${stepScript("Package desktop installers").replaceAll("${{ matrix.target }}", "mac")}
`;
  for (const certificate of ["", "test-certificate.p12"]) {
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...process.env,
        PROBE_NODE: process.execPath.replaceAll("\\", "/"),
        PROBE_SCRIPT: probe.replaceAll("\\", "/"),
        PROBE_OUTPUT: output,
        CSC_LINK: certificate,
        CSC_KEY_PASSWORD: certificate ? "test-password" : "",
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const observed = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(observed.certificate, certificate || undefined);
    assert.equal(observed.password, certificate ? "test-password" : undefined);
    if (!certificate) assert.equal(observed.discovery, "false");
    assert.equal(observed.command, "pnpm");
    assert.deepEqual(observed.args, ["run", "package", "--", "--mac", "--x64", "--arm64", "--publish", "never"]);
  }
});

test("installer validation accepts actual Linux package architecture names and rejects missing files", (t) => {
  const directory = fixtureDirectory(t);
  const installers = [
    ["x64", "x86_64.AppImage"], ["x64", "amd64.deb"], ["x64", "x86_64.rpm"],
    ["arm64", "arm64.AppImage"], ["arm64", "arm64.deb"], ["arm64", "aarch64.rpm"],
  ];
  for (const [arch, suffix] of installers) {
    const output = join(directory, `apps/desktop/dist/linux-${arch}`);
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, `multica-desktop-1.2.3-linux-${suffix}`), "installer fixture");
    writeFileSync(join(output, `latest-linux${arch === "arm64" ? "-arm64" : ""}.yml`), "version: 1.2.3\n");
  }
  const check = () => spawnSync("bash", ["-e", "-o", "pipefail", "-c", stepScript("Check installers and update metadata")], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, TARGET: "linux", RELEASE_TAG: "v1.2.3" },
  });
  const result = check();
  assert.equal(result.status, 0, `Valid Linux installers rejected: ${result.stdout}${result.stderr}`);

  rmSync(join(directory, "apps/desktop/dist/linux-arm64/multica-desktop-1.2.3-linux-aarch64.rpm"));
  assert.notEqual(check().status, 0, "Missing RPM must block release");
});

test("release ignores duplicate builder diagnostics while preserving distributable collision checks", (t) => {
  for (const duplicateInstaller of [false, true]) {
    const directory = fixtureDirectory(t);
    for (const arch of ["x64", "arm64"]) {
      const output = join(directory, "artifacts", `mac-${arch}`);
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, "builder-debug.yml"), "build diagnostics\n");
      const installerArch = duplicateInstaller ? "arm64" : arch;
      writeFileSync(join(output, `multica-desktop-1.2.3-mac-${installerArch}.zip`), "installer fixture");
      writeFileSync(join(output, arch === "x64" ? "latest-x64-mac.yml" : "latest-mac.yml"), "version: 1.2.3\n");
    }
    const calls = join(directory, "github-calls");
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", `
gh() { printf '%s\\n' "$2" >> "$GH_TEST_LOG"; [[ "$2" != view ]]; }
node() { [[ "$1" == scripts/stage-agent-desktop-release.mjs ]]; mkdir -p release-assets; touch release-assets/agent-desktop-fixture.tar.gz; }
${stepScript("Publish complete desktop release")}
`], {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...process.env,
        GH_TEST_LOG: calls.replaceAll("\\", "/"),
        GH_REPO: "test/desktop",
        RELEASE_TAG: "v1.2.3",
        PRERELEASE: "false",
        GITHUB_STEP_SUMMARY: join(directory, "summary").replaceAll("\\", "/"),
      },
    });
    if (duplicateInstaller) {
      assert.notEqual(result.status, 0, "Duplicate installer must block publication");
    } else {
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), ["view", "create", "upload", "edit"]);
      assert.equal(existsSync(join(directory, "release-assets/builder-debug.yml")), false);
    }
  }
});

for (const [tag, accepted] of [["v1.2.3", true], ["v1.2.3-rc.1", true], ["v1.2.3-dirty", false], ["main", false], ["v1.2", false]]) {
  test(`release tag validation ${tag}`, (t) => {
    const directory = fixtureDirectory(t);
    const output = join(directory, "tag-output");
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", stepScript("Validate release tag", readFileSync(join(root, ".github/workflows/fork-release.yml"), "utf8").replaceAll("\r\n", "\n"))], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, RELEASE_TAG: tag, GITHUB_OUTPUT: output.replaceAll("\\", "/") },
    });
    assert.equal(result.status === 0, accepted, result.stderr);
    if (accepted) {
      assert.equal(readFileSync(output, "utf8"), `tag=${tag}\nprerelease=${tag.includes("-")}\n`);
    } else {
      assert.equal(existsSync(output), false);
    }
  });
}

for (const draft of ["true", "false"]) {
  test(`publication respects existing release draft=${draft}`, (t) => {
    const directory = fixtureDirectory(t);
    mkdirSync(join(directory, "artifacts"));
    writeFileSync(join(directory, "artifacts/installer.zip"), "installer fixture");
    const calls = join(directory, "github-calls");
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", `
gh() {
  printf '%s\\n' "$2" >> "$GH_TEST_LOG"
  if [[ "$2" == view ]]; then printf '%s\\n' "$GH_TEST_DRAFT"; fi
}
node() { [[ "$1" == scripts/stage-agent-desktop-release.mjs ]]; mkdir -p release-assets; touch release-assets/agent-desktop-fixture.tar.gz; }
${stepScript("Publish complete desktop release")}
`], {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...process.env,
        GH_TEST_LOG: calls.replaceAll("\\", "/"),
        GH_TEST_DRAFT: draft,
        GH_REPO: "test/desktop",
        RELEASE_TAG: "v1.2.3",
        PRERELEASE: "false",
        GITHUB_STEP_SUMMARY: join(directory, "summary").replaceAll("\\", "/"),
      },
    });
    assert.equal(result.status === 0, draft === "true", result.stderr);
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), draft === "true" ? ["view", "upload", "edit"] : ["view"]);
  });
}
