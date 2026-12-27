import { test, expect } from "@playwright/test";
import { launchTestDesktop } from "./desktop-fixture";
import { createTestApi } from "./helpers";

test("desktop renders the request and submits the exact decision", async () => {
  test.skip(process.env.MULTICA_RUN_DESKTOP_HUMAN_REQUEST_QA !== "1", "Requires the locally built Electron renderer");
  const api = await createTestApi();
  const issue = await api.createIssue("E2E desktop human decision");
  const request = await api.createHumanRequestFixture(issue.id, { key:"desktop-choice",kind:"choice",title:"选择验证范围",choices:[{id:"focused",label:"运行相关测试",recommended:true},{id:"all",label:"运行全部测试"}],action_label:"提交选择",next:"我会按你选择的范围验证。" });
  const { app, close } = await launchTestDesktop();
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    const workspace = (await api.getWorkspaces()).find(workspace => workspace.slug.startsWith("e2e-workspace-"));
    if (!workspace || !api.getToken()) throw new Error("Desktop fixture auth was not prepared");
    await page.evaluate(({token,slug}) => {
      localStorage.setItem("multica_token",token);
      localStorage.setItem("multica-locale","zh-Hans");
      location.hash=`/${slug}/issues`;
    },{token:api.getToken()!,slug:workspace.slug});
    await page.reload({waitUntil:"domcontentloaded"});
    await page.getByText(issue.title, { exact: true }).first().click({ timeout: 30_000 });
    const card=page.locator(`[data-human-request-id="${request.id}"]`);
    await expect(card.getByRole("heading",{name:"选择验证范围"})).toBeVisible({timeout:30000});
    const choice = card.getByRole("button", { name: "运行全部测试" });
    await card.evaluate((element) => element.scrollIntoView({ block: "end", behavior: "instant" }));
    await choice.click({ trial: true });
    await card.screenshot({path:test.info().outputPath("human-request-electron-card.png")});
    const sent=page.waitForResponse(response=>response.url().endsWith(`/human-requests/${request.id}/respond`)&&response.request().method()==="POST");
    await choice.click();
    const response=await sent;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toEqual({revision:1,decision:"choice",answer:"all"});
    await expect(card.getByRole("button",{name:"运行全部测试"})).toHaveCount(0);
  } finally {
    await close();
    await api.cleanup();
  }
});
