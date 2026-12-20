import { isValidElement } from "react";
import { matchRoutes } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { appRoutes } from "./routes";
import { RuntimeDetailPage, RuntimeMirrorPage, RuntimeSettingsPage } from "./pages/runtime-detail-page";
import { MeetingsPage } from "@multica/views/meetings";
import { ApplicationsPage } from "@multica/views/applications";
import { ApplicationDetailPage } from "./pages/application-detail-page";

describe("desktop runtime routes", () => {
  it("keeps machine and runtime identities distinct in the settings route", () => {
    const detail = matchRoutes(appRoutes, "/acme/runtimes/machine-1")?.at(-1);
    const settings = matchRoutes(appRoutes, "/acme/runtimes/machine-1/runtime/runtime-1")?.at(-1);
    expect(detail?.params).toEqual({ workspaceSlug: "acme", id: "machine-1" });
    expect(isValidElement(detail?.route.element) && detail.route.element.type).toBe(RuntimeDetailPage);
    expect(settings?.params).toEqual({ workspaceSlug: "acme", id: "machine-1", runtimeId: "runtime-1" });
    expect(isValidElement(settings?.route.element) && settings.route.element.type).toBe(RuntimeSettingsPage);
  });

  it("resolves a workspace mirror URL to the runtime mirror page", () => {
    const match = matchRoutes(appRoutes, "/acme/runtimes/runtime-1/mirror")?.at(-1);

    expect(match?.params).toEqual({ workspaceSlug: "acme", id: "runtime-1" });
    expect(isValidElement(match?.route.element) && match.route.element.type)
      .toBe(RuntimeMirrorPage);
  });
});


describe("desktop meeting routes", () => {
  it("opens the shared list and addresses minutes by meeting id", () => {
    const list = matchRoutes(appRoutes, "/acme/meetings")?.at(-1);
    expect(isValidElement(list?.route.element) && list.route.element.type).toBe(MeetingsPage);
    const details = matchRoutes(appRoutes, "/acme/meetings/meeting-1")?.at(-1);
    expect(details?.route.path).toBe("meetings/:meetingId");
    expect(details?.params).toEqual({ workspaceSlug: "acme", meetingId: "meeting-1" });
  });
});

describe("desktop application routes", () => {
  it("opens the workspace application list", () => {
    const match = matchRoutes(appRoutes, "/acme/applications")?.at(-1);

    expect(match?.params).toEqual({ workspaceSlug: "acme" });
    expect(isValidElement(match?.route.element) && match.route.element.type)
      .toBe(ApplicationsPage);
  });

  it("opens an application detail in its workspace", () => {
    const match = matchRoutes(appRoutes, "/acme/applications/app-1")?.at(-1);

    expect(match?.params).toEqual({ workspaceSlug: "acme", id: "app-1" });
    expect(isValidElement(match?.route.element) && match.route.element.type)
      .toBe(ApplicationDetailPage);
  });
});
