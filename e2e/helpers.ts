import { expect, type Page } from "@playwright/test";
import { TestApiClient } from "./fixtures";

const DEFAULT_E2E_NAME = "E2E User";
const E2E_WORKER = process.env.TEST_PARALLEL_INDEX ?? process.env.TEST_WORKER_INDEX ?? "0";
const E2E_RUN_ID = process.env.E2E_RUN_ID ?? `${Date.now().toString(36)}-${process.pid.toString(36)}`;
const DEFAULT_E2E_EMAIL = `e2e-${E2E_WORKER}-${E2E_RUN_ID}@multica.ai`;
const DEFAULT_E2E_WORKSPACE = `e2e-workspace-${E2E_WORKER}-${E2E_RUN_ID}`;

async function waitForIssuesPage(page: Page) {
  // The Issues panel's create button is icon-only; its label is the name.
  await expect(page.getByRole("button", { name: "New Issue" }).first()).toBeVisible({
    timeout: 15000,
  });
}

export async function waitForPageText(page: Page, text: string, timeout = 30000) {
  await page.waitForFunction(
    (expected) => document.body?.innerText.includes(expected),
    text,
    { timeout },
  );
}

/** Sign in a fresh account without marking onboarding complete. */
export async function openOnboarding(page: Page, email: string, name: string) {
  const api = new TestApiClient();
  await api.login(email, name);
  const token = api.getToken();
  if (!token) throw new Error("E2E login did not return an auth token");
  await page.addInitScript((value) => localStorage.setItem("multica_token", value), token);
  await page.goto("/onboarding", { waitUntil: "domcontentloaded" });
}

export async function reloadAppPage(page: Page) {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForIssuesPage(page);
}

/**
 * Log in as the default E2E user and ensure the workspace exists first.
 * Authenticates via API (send-code → DB read → verify-code), then injects
 * the token into localStorage so the browser session is authenticated.
 *
 * Returns the E2E workspace slug so callers can build workspace-scoped URLs.
 */
export async function loginAsDefault(page: Page): Promise<string> {
  const api = new TestApiClient();
  await api.login(DEFAULT_E2E_EMAIL, DEFAULT_E2E_NAME);
  const workspace = await api.ensureWorkspace(
    `E2E Workspace ${E2E_WORKER}`,
    DEFAULT_E2E_WORKSPACE,
  );
  await api.markUserOnboarded();

  const token = api.getToken();
  if (!token) {
    throw new Error("E2E login did not return an auth token");
  }

  await page.addInitScript((t) => {
    localStorage.setItem("multica_token", t);
    localStorage.setItem("multica:chat:isOpen", "false");
  }, token);
  await page.goto(`/${workspace.slug}/issues`, { waitUntil: "domcontentloaded" });
  await waitForIssuesPage(page);
  return workspace.slug;
}

/**
 * Create a TestApiClient logged in as the default E2E user.
 * Call api.cleanup() in afterEach to remove test data created during the test.
 */
export async function createTestApi(): Promise<TestApiClient> {
  const api = new TestApiClient();
  await api.login(DEFAULT_E2E_EMAIL, DEFAULT_E2E_NAME);
  await api.ensureWorkspace(`E2E Workspace ${E2E_WORKER}`, DEFAULT_E2E_WORKSPACE);
  await api.markUserOnboarded();
  return api;
}

/** Wait for the editor that will remain mounted, whether live editing is on or off. */
export async function navigateToIssueDescription(
  page: Page,
  slug: string,
  issue: { id: string; identifier: string },
) {
  // A warm collaboration session can replace the solo editor before the
  // ticket response reaches the test. Mark the solo node before releasing it.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/issues/${issue.id}/collab-ticket`, async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  const ticket = page.waitForResponse((response) => response.url().endsWith(`/api/issues/${issue.id}/collab-ticket`));
  try {
    await page.goto(`/${slug}/issues/${issue.identifier}`, { waitUntil: "domcontentloaded" });
    await issueDescription(page).evaluate((element) => element.setAttribute("data-e2e-solo", ""));
  } finally {
    release();
  }
  const live = ((await (await ticket).json()) as { enabled?: boolean }).enabled === true;
  if (live) {
    await expect(page.locator("[data-e2e-solo]")).toHaveCount(0, { timeout: 15_000 });
  } else {
    await issueDescription(page).evaluate((element) => element.removeAttribute("data-e2e-solo"));
  }
  await expect(issueDescription(page)).toBeVisible();
  return live;
}

export function issueDescription(page: Page) {
  return page.locator('[data-comment-content^="description:"] .ProseMirror[contenteditable="true"]:visible');
}

/** The app rail: workspace tiles, spaces, and the account menu. */
export function appRail(page: Page) {
  return page.getByRole("navigation", { name: "App navigation" });
}

/** The workspace switcher button at the top of the rail. */
export function currentWorkspaceTile(page: Page) {
  return appRail(page).getByRole("button", { name: "Switch workspace" });
}

export async function openAccountMenu(page: Page) {
  // In `next dev`, the Next.js dev indicator sits in the bottom-left corner
  // directly over the rail's Account button and intercepts pointer clicks.
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  const accountButton = appRail(page).getByRole("button", { name: "Account" });
  await expect(accountButton).toBeVisible({ timeout: 15000 });
  await accountButton.click();
  await expect(page.getByRole("menu")).toBeVisible();
}
