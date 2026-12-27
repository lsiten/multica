// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import type { Project, ProjectSupervision } from "@multica/core/types/project";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { renderWithI18n } from "../../test/i18n";
import { ProjectSupervisionPanel } from "./project-supervision-panel";
import userEvent from "@testing-library/user-event";

vi.mock("@multica/core/hooks",()=>({useWorkspaceId:()=>"ws"}));
vi.mock("@multica/core/api",()=>({api:{getProjectSupervision:vi.fn(),saveProjectSupervision:vi.fn(),checkProjectSupervision:vi.fn(),listIssueStatuses:vi.fn(),listHumanRequests:vi.fn().mockResolvedValue([])}}));
const project:Project={id:"p",workspace_id:"ws",title:"Project",description:null,icon:null,status:"in_progress",priority:"none",lead_type:"agent",lead_id:"lead",start_date:null,due_date:null,created_at:"",updated_at:"",issue_count:1,done_count:0,resource_count:0};
const view:ProjectSupervision={project_id:"p",workspace_id:"ws",enabled:true,revision:1,dirty_version:5,handled_version:3,checked_version:3,last_reason:"coordination_active",no_progress_count:0,last_task_id:"run",last_task_status:"running",next_check_at:null,last_checked_at:null,last_result:{},config:{auto_advance:false,max_in_flight:3,batch_size:3,scan_interval_seconds:300,stale_after_seconds:900,no_progress_limit:3,ready_statuses:["todo"]},snapshot:{counts:{ready:1,unassigned:0,executing:0,review:0,blocked:0,paused:0,stalled:0},fingerprint:"f",oldest_ready_seconds:60,actionable:1,issues:[{id:"i",identifier:"PRJ-1",title:"Ready issue",status:"todo",revision:1,assignee_type:"agent",assignee_id:"lead",category:"ready",reason:"",active_runs:0,age_seconds:60}]}};
function mount(canManage=true){
 const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity},mutations:{retry:false}}});
 const navigation:NavigationAdapter={pathname:"/qa/projects/p",searchParams:new URLSearchParams(),hash:"",push:vi.fn(),replace:vi.fn(),back:vi.fn(),getShareableUrl:path=>path};
 renderWithI18n(<QueryClientProvider client={client}><WorkspaceSlugProvider slug="qa"><NavigationProvider value={navigation}><ProjectSupervisionPanel project={project} canManage={canManage}/></NavigationProvider></WorkspaceSlugProvider></QueryClientProvider>,{locale:"zh-Hans"});return client;
}
describe("project supervision controls",()=>{
 it("explains why each blocked item is waiting and keeps the issue link", async () => {
   const user = userEvent.setup();
   const issue = view.snapshot.issues[0]!;
   vi.mocked(api.getProjectSupervision).mockResolvedValue({
     ...view, snapshot: {
       ...view.snapshot, counts: { ...view.snapshot.counts, ready: 0, blocked: 2 },
       issues: [
         { ...issue, category: "blocked", reason: "dependency" },
         { ...issue, id: "other", identifier: "PRJ-2", category: "blocked", reason: "explicit_block" },
       ],
     },
   });
   mount(false);
   await user.click(await screen.findByRole("button", { name: /受阻.*2/ }));
   expect(screen.getByRole("link", { name: /PRJ-1.*等待前置任务完成/ })).toHaveAttribute("href", "/qa/issues/PRJ-1");
   expect(screen.getByRole("link", { name: /PRJ-2.*已标记为受阻/ })).toHaveAttribute("href", "/qa/issues/PRJ-2");
 });

 it("shows the explicit goal and waits for a save before changing its scope", async () => {
   const user = userEvent.setup();
   const focused: ProjectSupervision = { ...view,
     last_reason: "awaiting_acceptance", config: { ...view.config, goal_mode: "delivery" },
     snapshot: { ...view.snapshot, required_total: 4, required_remaining: 2, excluded_issues: 3,
       acceptance_waiting: 2, acceptance_requested: 1, goal_state: "awaiting_acceptance" },
   };
   vi.mocked(api.getProjectSupervision).mockResolvedValue(focused);
   vi.mocked(api.saveProjectSupervision).mockResolvedValue({ ...view, revision: 2, config: { ...view.config, goal_mode: "project" } });
   mount();
   expect(await screen.findByText("等待成员验收")).toBeVisible();
   expect(screen.getByText("待验收 2 项，已发起 1 项")).toBeVisible();
   expect(screen.getByText("目标范围外 3 项")).toBeVisible();
   await user.click(screen.getByRole("button", { name: "监督配置" }));
   const dialog = screen.getByRole("dialog", { name: "监督配置" });
   const focus = within(dialog).getByRole("checkbox", { name: "只推进必交目标" });
   expect(focus).toBeChecked();
   await user.click(focus);
   expect(api.saveProjectSupervision).not.toHaveBeenCalled();
   await user.click(within(dialog).getByRole("button", { name: "保存" }));
   expect(await screen.findByText("整个项目")).toBeVisible();
   expect(api.saveProjectSupervision).toHaveBeenCalledWith("p", expect.objectContaining({
     revision: 1, config: expect.objectContaining({ goal_mode: "project" }),
   }));
 });

 it("does not offer an unsupported goal on an older server", async () => {
   mount();
   await userEvent.click(await screen.findByRole("button", { name: "监督配置" }));
   expect(screen.queryByRole("checkbox", { name: "只推进必交目标" })).not.toBeInTheDocument();
 });
 it("loads decisions only while supervision is waiting for a member", async () => {
   const client = mount();
   await screen.findByText("正在协调");
   expect(api.listHumanRequests).not.toHaveBeenCalled();
   await act(async () => {
     client.setQueryData(["project_supervision", "ws", "p"], { ...view, last_reason: "needs_human" });
   });
   await waitFor(() => expect(api.listHumanRequests).toHaveBeenCalledTimes(1));
   expect(api.listHumanRequests).toHaveBeenCalledWith({ project_id: "p" }, expect.any(AbortSignal));
 });
 afterEach(()=>vi.restoreAllMocks());
 beforeEach(()=>{vi.clearAllMocks();vi.mocked(api.getProjectSupervision).mockResolvedValue(view);vi.mocked(api.listIssueStatuses).mockResolvedValue({statuses:[],categories:["unstarted","started","done","closed"],total:0});vi.mocked(api.checkProjectSupervision).mockResolvedValue(view)});
 it("shows active coordination, pending facts and nonzero issue filters with settings closed",async()=>{mount();expect(await screen.findByText("正在协调")).toBeVisible();expect(screen.getByText("有待处理的新变化")).toBeVisible();expect(screen.queryByRole("dialog")).not.toBeInTheDocument();expect(screen.queryByRole("button",{name:"未分配 0"})).not.toBeInTheDocument();fireEvent.click(screen.getByRole("button",{name:"可执行 1"}));expect(screen.getByRole("link",{name:"PRJ-1 · Ready issue"})).toHaveAttribute("href","/qa/issues/PRJ-1");fireEvent.click(screen.getByRole("button",{name:"立即检查"}));await waitFor(()=>expect(api.checkProjectSupervision).toHaveBeenCalledWith("p"))});
 it("retains the draft and original revision through refresh and failed save",async()=>{const client=mount();await screen.findByText("监督配置");fireEvent.click(screen.getByText("监督配置"));fireEvent.click(screen.getByRole("checkbox",{name:"自动推进满足条件的阶段"}));await act(async()=>{client.setQueryData(["project_supervision","ws","p"],{...view,revision:7})});vi.mocked(api.saveProjectSupervision).mockRejectedValue(new Error("conflict"));fireEvent.click(screen.getByRole("button",{name:"保存"}));expect(await screen.findByRole("alert")).toHaveTextContent("草稿已保留");expect(api.saveProjectSupervision).toHaveBeenCalledWith("p",expect.objectContaining({revision:1,config:expect.objectContaining({auto_advance:true})}));expect(screen.getByRole("checkbox",{name:"自动推进满足条件的阶段"})).toBeChecked()});
 it("keeps policy and manual checks out of member controls",async()=>{mount(false);await screen.findByText("项目监督");expect(screen.queryByText("监督配置")).not.toBeInTheDocument();expect(screen.queryByRole("button",{name:"立即检查"})).not.toBeInTheDocument()});
 it("shows only the disabled state and configuration action before supervision is enabled",async()=>{
  vi.mocked(api.getProjectSupervision).mockResolvedValue({...view,enabled:false});
  mount();
  expect(await screen.findByText("未启用")).toBeVisible();
  expect(screen.getByRole("button",{name:"监督配置"})).toBeEnabled();
  expect(screen.queryByRole("button",{name:"立即检查"})).not.toBeInTheDocument();
  expect(screen.queryByRole("button",{name:"可执行 1"})).not.toBeInTheDocument();
  expect(screen.queryByText("有待处理的新变化")).not.toBeInTheDocument();
 });
 it("saves the draft before closing the settings sheet and restores focus to its trigger",async()=>{
  const user=userEvent.setup();mount();
  vi.mocked(api.saveProjectSupervision).mockResolvedValue({...view,enabled:false,revision:2});
  const trigger=await screen.findByRole("button",{name:"监督配置"});
  await user.click(trigger);
  const dialog=screen.getByRole("dialog",{name:"监督配置"});
  await user.click(within(dialog).getByRole("switch",{name:"启用项目监督"}));
  await user.click(within(dialog).getByRole("button",{name:"保存"}));
  await waitFor(()=>expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.getByText("未启用")).toBeVisible();
  await waitFor(()=>expect(trigger).toHaveFocus());
 });
 it("discards cancelled edits and reopens with saved settings",async()=>{
  const user=userEvent.setup();mount();
  await user.click(await screen.findByRole("button",{name:"监督配置"}));
  await user.click(screen.getByRole("checkbox",{name:"自动推进满足条件的阶段"}));
  await user.click(screen.getByRole("button",{name:"取消"}));
  await waitFor(()=>expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await user.click(screen.getByRole("button",{name:"监督配置"}));
  expect(screen.getByRole("checkbox",{name:"自动推进满足条件的阶段"})).not.toBeChecked();
  expect(screen.getByRole("button",{name:"保存"})).toBeDisabled();
  expect(api.saveProjectSupervision).not.toHaveBeenCalled();
 });
 it("keeps the draft when Escape dismissal is declined",async()=>{
  const confirm=vi.spyOn(window,"confirm").mockReturnValue(false);
  const user=userEvent.setup();mount();
  await user.click(await screen.findByRole("button",{name:"监督配置"}));
  await user.click(screen.getByRole("checkbox",{name:"自动推进满足条件的阶段"}));
  await user.keyboard("{Escape}");
  expect(confirm).toHaveBeenCalled();
  expect(screen.getByRole("dialog",{name:"监督配置"})).toBeVisible();
  expect(screen.getByRole("checkbox",{name:"自动推进满足条件的阶段"})).toBeChecked();
 });
});
