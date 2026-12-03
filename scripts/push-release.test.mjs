import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const directory = new URL("../.github/workflows/", import.meta.url);
const workflows = Object.fromEntries(readdirSync(directory).filter((name) => /\.ya?ml$/.test(name))
  .map((name) => [name, parse(readFileSync(new URL(name, directory), "utf8"))]));
const relay = workflows["push-relay-release.yml"];
const android = workflows["android-apk-release.yml"];
const ci = workflows["push-relay.yml"];
const glob = (pattern, value) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`).test(value);
function tagTriggered(workflow, tag) {
  const push = workflow.on?.push;
  if (push === undefined) return false;
  if (!push) return true;
  if (!push.tags) return !push.branches;
  let match = false;
  for (const pattern of push.tags) {
    if (glob(pattern.replace(/^!/, ""), tag)) match = !pattern.startsWith("!");
  }
  return match;
}

test("isolated push tags trigger only relay and matching APK, never general service releases", () => {
  for (const tag of ["push-relay-v0.9.16", "push-relay-v1.2.3"]) {
    assert.deepEqual(Object.entries(workflows).filter(([, workflow]) => tagTriggered(workflow, tag))
      .map(([name]) => name).sort(), ["android-apk-release.yml", "push-relay-release.yml"]);
  }
  assert.equal(tagTriggered(relay, "v0.9.16"), false);
  assert.equal(tagTriggered(workflows["release.yml"], "v0.9.16"), true);
  assert.deepEqual(Object.keys(relay.on), ["push"]);
});

test("only the protected publisher can write packages after all tag tests pass", () => {
  assert.deepEqual(relay.permissions, { contents: "read" });
  assert.equal(relay.jobs.publish.permissions.packages, "write");
  assert.equal(relay.jobs.publish.environment, "push-release");
  assert.equal(relay.jobs.publish.needs, "verify");
  assert.match(relay.jobs.publish.if, /github.repository == 'yongman\/multica'/);
  for (const job of Object.values(relay.jobs)) {
    assert.ok(!job["continue-on-error"]);
    for (const step of job.steps ?? []) assert.ok(!step["continue-on-error"]);
  }
  const steps = relay.jobs.publish.steps;
  const validation = steps.findIndex((step) => step.run?.includes("push-relay/release.py"));
  const login = steps.findIndex((step) => step.uses?.startsWith("docker/login-action@"));
  assert.ok(validation >= 0 && login > validation);
  assert.match(steps[validation].env.PUSH_RELEASE_ENABLED, /vars.PUSH_RELEASE_ENABLED/);
  const build = steps.find((step) => step.uses?.startsWith("docker/build-push-action@"));
  assert.equal(build.with.context, "push-relay");
  assert.equal(build.with.file, "push-relay/Dockerfile");
  assert.equal(build.with.push, true);
  assert.deepEqual(build.with.platforms.split(","), ["linux/amd64", "linux/arm64"]);
  for (const key of ["secrets", "secret-envs", "build-args"]) assert.equal(build.with[key], undefined);
  assert.ok(steps.some((step) => step.run?.includes("steps.build.outputs.digest") || step.env?.DIGEST?.includes("steps.build.outputs.digest")));
});

test("PR verification has no registry credentials or publication permissions", () => {
  assert.deepEqual(ci.permissions, { contents: "read" });
  assert.ok(ci.on.pull_request.paths.some((path) => glob(path, ".github/workflows/push-relay-release.yml")));
  assert.ok(ci.on.pull_request.paths.some((path) => glob(path, ".github/workflows/android-apk-release.yml")));
  for (const job of Object.values(ci.jobs)) {
    assert.equal(job.permissions?.packages, undefined);
    for (const step of job.steps ?? []) {
      assert.ok(!step.uses?.startsWith("docker/login-action@"));
      if (step.uses?.startsWith("docker/build-push-action@")) assert.equal(step.with.push, false);
    }
  }
});

test("APK builds use the protected environment and explicit repository pairing inputs", () => {
  assert.equal(android.jobs.build.environment, "push-release");
  assert.equal(android.jobs.publish.environment, "push-release");
  assert.equal(android.permissions.contents, "read");
  assert.equal(android.jobs.build.permissions?.contents, undefined);
  assert.equal(android.jobs.publish.permissions.contents, "write");
  assert.equal(android.env.EXPO_PUBLIC_API_URL, android.env.EXPO_PUBLIC_PUSH_UPSTREAM_URL);
  assert.match(android.env.EXPO_PUBLIC_PUSH_RELAY_URL, /vars.MULTICA_ANDROID_PUSH_RELAY_URL/);
  assert.match(android.env.EXPO_PUBLIC_PUSH_UPSTREAM_URL, /vars.MULTICA_ANDROID_PUSH_UPSTREAM_URL/);
  assert.equal(android.jobs.publish.needs, "build");
  assert.match(android.env.MULTICA_ANDROID_CERT_SHA256, /vars.MULTICA_ANDROID_CERT_SHA256/);
  assert.ok(android.jobs.publish.steps.some((step) => step.uses?.startsWith("android-actions/setup-android@")));
});

test("SDK-backed artifact rerun regressions are required rather than silently skipped in PR CI", () => {
  const steps = ci.jobs["release-contracts"].steps;
  assert.ok(steps.some((step) => step.env?.MULTICA_TEST_ANDROID_TOOLS === "1" &&
    step.run?.includes("android-artifact.integration.test.mjs")));
  for (const path of ["apps/mobile/scripts/verify-android-artifact.mjs", "apps/mobile/scripts/android-artifact.integration.test.mjs"]) {
    assert.ok(ci.on.pull_request.paths.some((pattern) => glob(pattern, path)));
  }
});
