import { copyFile, rename, writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { expect } from "e2e";
import { test } from "@e2e-dev/web";

test("the target page displays the expected text", async ({ app, browser, screen }) => {
  const target = process.env["MULTICA_TEST_URL"];
  if (target) {
    const origin = new URL(target).origin;
    await browser.route("**/*", async (route) => {
      if (new URL(route.request.url).origin === origin) await route.continue();
      else await route.abort();
    });
  }
  const previewControl = new AbortController();
  const capturePreview = async (label: string) => {
    const temporary = ".e2e/multica-preview.tmp";
    await copyFile(await app.screenshot(label), temporary);
    await rename(temporary, ".e2e/multica-preview.png");
  };
  const previewEnabled = process.env["MULTICA_E2E_PREVIEW"] === "1";
  const encodedScenario = process.env["MULTICA_WEB_SCENARIO"];
  let preview: Promise<void> | undefined;
  const open = async () => {
    const fixture = encodedScenario ? "/scenario" : previewEnabled ? "/preview" : "/";
    await app.open(target ?? fixture);
    if (previewEnabled) preview = samplePreview(previewControl.signal, capturePreview);
  };
  try {
    if (encodedScenario) {
      const scenario: WebScenario = JSON.parse(encodedScenario);
      await executeScenario(scenario, open, async (step) => {
        switch (step.kind) {
          case "click": await screen.getByText(step.target, { exact: true }).tap({ timeout: 3000 }); break;
          case "fill": await screen.getByLabel(step.target, { exact: true }).fill(step.value, { timeout: 3000 }); break;
          case "assert_text": await expect(screen.getByText(step.target, { exact: true })).toBeVisible({ timeout: 3000 }); break;
          default: throw new Error("Unsupported Web scenario step");
        }
      });
    } else {
      await open();
      const expectedText = process.env["MULTICA_TEST_TEXT"] || "E2E sandbox ready";
      await expect(screen.getByText(expectedText, { exact: true })).toBeVisible();
    }
  } catch (error) {
    if (encodedScenario) {
      try {
        await copyFile(await app.screenshot("failed-step"), ".e2e/multica-screenshot.png");
      } catch {
        console.warn("The failing step screenshot is unavailable");
      }
    }
    throw error;
  } finally {
    previewControl.abort();
    await preview;
  }
  await copyFile(await app.screenshot("verified-page"), ".e2e/multica-screenshot.png");
});

type WebStep =
  | { readonly kind: "click" | "assert_text"; readonly target: string }
  | { readonly kind: "fill"; readonly target: string; readonly value: string };
type WebScenario = { readonly version: 1; readonly steps: readonly WebStep[] };

async function executeScenario(scenario: WebScenario, open: () => Promise<void>, run: (step: WebStep) => Promise<void>) {
  const actions = [{ kind: "open", run: open }, ...scenario.steps.map((step) => ({ kind: step.kind, run: () => run(step) }))];
  const results = actions.map(({ kind }) => ({ kind, status: "skipped", duration_ms: 0 }));
  try {
    for (const [index, action] of actions.entries()) {
      await writeFile(".e2e/multica-active-step.json", JSON.stringify({ index: index + 1, total: actions.length, kind: action.kind }));
      const start = performance.now();
      let status = "failed";
      try {
        await action.run();
        status = "passed";
      } finally {
        results[index] = { kind: action.kind, status, duration_ms: Math.round(performance.now() - start) };
      }
    }
  } finally {
    await writeFile(".e2e/multica-steps.json", JSON.stringify(results));
  }
}

async function samplePreview(signal: AbortSignal, capture: (label: string) => Promise<void>) {
  for (let frame = 0; !signal.aborted && frame < 15; frame++) {
    try {
      await capture(`preview-${frame}`);
      await setTimeout(900, undefined, { signal });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof Error) {
        console.warn("Live preview frame could not be captured");
        return;
      }
      throw error;
    }
  }
}
