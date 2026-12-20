import { z } from "zod";
import { applicationServiceIds } from "./display";
import type { Application, ApplicationBoard, ApplicationInstance } from "./schema";

export const applicationStatusFilterSchema = z
  .enum([
    "all",
    "attention",
    "starting",
    "running",
    "stopping",
    "stopped",
    "failed",
    "unhealthy",
    "offline",
    "unknown",
  ])
  .catch("all");
export const applicationKindFilterSchema = z.enum(["all", "service", "composition"]).catch("all");
export const applicationPublicationFilterSchema = z.enum(["all", "published", "unpublished"]).catch("all");

export interface ApplicationFilters {
  readonly projectId: string;
  readonly runtimeIds: readonly string[] | null;
  readonly search: string;
  readonly status: z.infer<typeof applicationStatusFilterSchema>;
  readonly kind: z.infer<typeof applicationKindFilterSchema>;
  readonly publication: z.infer<typeof applicationPublicationFilterSchema>;
}

function matchesStatus(instance: ApplicationInstance, status: ApplicationFilters["status"]) {
  if (status === "all") return true;
  if (status === "attention") return instance.status === "failed" || instance.status === "unhealthy";
  return instance.status === status;
}

/** Keep definitions and instances separate: a composition matches through its members. */
export function selectApplicationBoard(board: ApplicationBoard, filters: ApplicationFilters) {
  const search = filters.search.trim().toLocaleLowerCase();
  const scopedInstances = board.instances.filter(
    (instance) => !filters.runtimeIds || filters.runtimeIds.includes(instance.runtime_id),
  );
  const scopedApplications = board.applications.filter((application) => {
    if (filters.projectId !== "all" && application.project_id !== filters.projectId) return false;
    if (search && !`${application.name} ${application.description}`.toLocaleLowerCase().includes(search))
      return false;
    const ids = applicationServiceIds(application, board.applications);
    return !filters.runtimeIds || scopedInstances.some((instance) => ids.has(instance.application_id));
  });
  const scopeIds = new Set(
    scopedApplications.flatMap((application) => [...applicationServiceIds(application, board.applications)]),
  );
  const scopeInstances = scopedInstances.filter((instance) => scopeIds.has(instance.application_id));
  const publishedIds = new Set(
    board.endpoints.filter((endpoint) => endpoint.state === "published").map((endpoint) => endpoint.instance_id),
  );
  const matchesPublication = (instance: ApplicationInstance) =>
    filters.publication === "all" || publishedIds.has(instance.id) === (filters.publication === "published");
  const applications = scopedApplications.filter((application) => {
    if (filters.kind !== "all" && application.kind !== filters.kind) return false;
    const ids = applicationServiceIds(application, board.applications);
    const instances = scopeInstances.filter((instance) => ids.has(instance.application_id));
    if (!instances.length)
      return filters.publication === "all" && (filters.status === "all" || filters.status === "stopped");
    return instances.some((instance) => matchesStatus(instance, filters.status) && matchesPublication(instance));
  });
  const selectedIds = new Set(
    applications.flatMap((application) => [...applicationServiceIds(application, board.applications)]),
  );
  const instances = scopeInstances.filter(
    (instance) =>
      selectedIds.has(instance.application_id) &&
      matchesStatus(instance, filters.status) &&
      matchesPublication(instance),
  );
  return {
    applications,
    instances,
    scopedInstances: scopeInstances,
    summary: {
      services: scopedApplications.filter((application) => application.kind === "service").length,
      compositions: scopedApplications.filter((application) => application.kind === "composition").length,
      running: scopeInstances.filter((instance) => instance.status === "running").length,
      unhealthy: scopeInstances.filter((instance) => matchesStatus(instance, "attention")).length,
      offline: scopeInstances.filter((instance) => instance.status === "offline").length,
      runtimes: new Set(scopeInstances.map((instance) => instance.runtime_id)).size,
    },
  };
}

/** An operation may be accepted before a service has a running instance.
 * Match the placement recorded on the receipt, including composition steps. */
export function selectApplicationActivity(board: ApplicationBoard, filters: ApplicationFilters) {
  const search = filters.search.trim().toLocaleLowerCase();
  const matching = new Map(board.applications.filter((app) =>
    (filters.projectId === "all" || app.project_id === filters.projectId) &&
    (filters.kind === "all" || app.kind === filters.kind) &&
    (!search || `${app.name} ${app.description}`.toLocaleLowerCase().includes(search)),
  ).map((app) => [app.id, app]));
  const published = new Set(board.endpoints.filter((e) => e.state === "published").map((e) => e.instance_id));
  const allowed = (app: string, runtime: string, instanceId?: string) => {
    if (filters.runtimeIds && !filters.runtimeIds.includes(runtime)) return false;
    if (filters.status === "all" && filters.publication === "all") return true;
    return board.instances.some((instance) =>
      instance.application_id === app && instance.runtime_id === runtime &&
      (!instanceId || instance.id === instanceId) && matchesStatus(instance, filters.status) &&
      (filters.publication === "all" || published.has(instance.id) === (filters.publication === "published")),
    );
  };
  return board.operations.filter((op) => {
    const root = matching.get(op.application_id);
    if (root && allowed(root.id, op.snapshot.root_runtime_id)) return true;
    // A composition can match a placement of one of its own services. A
    // different runtime's health or endpoint cannot satisfy that placement.
    const members = root?.kind === "composition" ? applicationServiceIds(root, board.applications) : null;
    return op.steps.some((step) =>
      (matching.has(step.application_id) || members?.has(step.application_id)) &&
      allowed(step.application_id, step.runtime_id, step.instance_id),
    );
  });
}

export function instancesOnOlderRevision(
  application: Pick<Application, "id" | "workspace_id" | "revision">,
  instances: readonly ApplicationInstance[],
) {
  return instances.filter(
    (instance) =>
      instance.workspace_id === application.workspace_id &&
      instance.application_id === application.id &&
      instance.revision < application.revision,
  );
}
