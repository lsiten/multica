import { parsePagedReviewResponse, type PagedReviewRequest } from "@multica/core/types/local-review-pages";
import { readWithCancellation } from "./local-review-cancellation";

export async function readDesktopReviewPage(request: PagedReviewRequest, signal?: AbortSignal) {
  if (typeof window === "undefined") return null;
  const daemon: unknown = Reflect.get(window, "daemonAPI");
  if (!daemon || typeof daemon !== "object" || !("readLocalReviewPage" in daemon) ||
      typeof daemon.readLocalReviewPage !== "function") return null;
  const read = daemon.readLocalReviewPage.bind(daemon);
  const response = await readWithCancellation((id) => read(request, id), daemon, signal);
  return response === null ? null : parsePagedReviewResponse(request, response);
}
