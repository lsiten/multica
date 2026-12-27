import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const readWorkflow = (name) => parse(readFileSync(`.github/workflows/${name}.yml`, "utf8"));
const release = readWorkflow("fork-release");

test("fork releases require the same full CI result for every selected channel", () => {
  assert.deepEqual(release.on.push.tags, ["v*.*.*", "!v*-dirty*"]);
  assert.deepEqual(release.on.workflow_dispatch.inputs.channel.options, ["all", "desktop", "images"]);
  const validations = Object.entries(release.jobs).filter(([, job]) => job.uses === "./.github/workflows/ci.yml");
  assert.equal(validations.length, 1);
  const [[gate, validation]] = validations;
  assert.equal(validation.with.release_acceptance, true);

  for (const channel of ["desktop", "images"]) {
    const launch = release.jobs[channel];
    const workflow = readWorkflow(`fork-${channel}`);
    assert.deepEqual(Object.keys(workflow.on), ["workflow_call"], `${channel} can bypass the shared gate`);
    assert.ok(launch.needs.includes(gate), `${channel} can start without acceptance`);
    assert.equal(launch.with.accepted_sha, `\${{ needs.${gate}.outputs.accepted_sha }}`);
    assert.equal(launch["continue-on-error"], undefined);
    const required = channel === "desktop" ? ["build", "cli", "iphone"] : ["build"];
    assert.deepEqual([].concat(workflow.jobs.publish.needs), required);
    for (const job of required) {
      assert.equal(workflow.jobs[job].steps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with.ref, "${{ inputs.accepted_sha }}");
    }
  }
});

test("native macOS checks and Apple release builds share a configurable runner", () => {
  const ci = readWorkflow("ci").jobs;
  const desktop = readWorkflow("fork-desktop").jobs;
  const runner = ci["macos-runtime"]["runs-on"];
  assert.match(runner, /^\$\{\{ vars\.MULTICA_MACOS_RUNNER \|\| 'macos-[\w-]+' \}\}$/);
  assert.equal(ci["macos-processtree"]["runs-on"], runner);
  assert.ok(ci.installer.strategy.matrix.os.includes(runner));
  assert.equal(desktop.build.strategy.matrix.include.find((job) => job.target === "mac").os, runner);
  assert.equal(desktop.cli["runs-on"], runner);
  assert.equal(desktop.iphone["runs-on"], runner);
});

test("images build both architectures before publication", () => {
  const workflow = readWorkflow("fork-images");
  const builds = workflow.jobs.build.strategy.matrix.include;
  for (const image of ["backend", "web", "collab"]) {
    assert.deepEqual(builds.filter((build) => build.image === image).map((build) => build.arch).sort(), ["amd64", "arm64"]);
  }
  for (const build of builds) {
    const native = build["runs-on"].endsWith("-arm") ? "arm64" : "amd64";
    assert.equal(build.arch, native);
  }
});

test("rebuilding an older tag publishes pinned manifests without moving latest", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "multica-image-release-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const image of ["backend", "web", "collab"]) {
    for (const arch of ["amd64", "arm64"]) {
      const path = join(directory, `fork-${image}-${arch}`);
      mkdirSync(path);
      writeFileSync(join(path, "a".repeat(64)), "");
    }
  }
  const recipe = readWorkflow("fork-images").jobs.publish.steps.find((step) => step.env?.PROMOTE_LATEST);
  const script = recipe.run.replaceAll("/tmp/digests", "$DIGEST_FIXTURE");
  for (const [tag, promote, publishesLatest] of [
    ["v1.2.3", "false", false],
    ["v1.2.3-rc.1", "true", false],
    ["v1.2.3", "true", true],
  ]) {
    const result = spawnSync("bash", ["-c", `docker() { printf '%s\n' "$*"; }
${script}`], {
      env: { ...process.env, RELEASE_TAG: tag, PROMOTE_LATEST: promote, COMMIT_SHA: "b".repeat(40), GITHUB_STEP_SUMMARY: join(directory, "summary"), DIGEST_FIXTURE: directory },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    for (const image of ["backend", "web", "collab"]) {
      assert.ok(result.stdout.includes(`multica-${image}:${tag}`));
      assert.ok(result.stdout.includes(`multica-${image}:sha-${"b".repeat(40)}`));
      assert.equal(result.stdout.includes(`multica-${image}:latest`), publishesLatest);
    }
  }
});
