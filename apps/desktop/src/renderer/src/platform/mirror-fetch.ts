export const fetchMirror: typeof fetch = async (input, init) => {
  if (typeof input !== "string" || (init?.body != null && typeof init.body !== "string"))
    throw new TypeError("Invalid mirror request");
  const signal = init?.signal;
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  const abort = () => window.desktopAPI.network.abortMirror(id);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const result = await window.desktopAPI.network.fetchMirror({
      id,
      url: input,
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: init?.body ?? undefined,
    });
    signal?.throwIfAborted();
    return new Response(result.body, {
      status: result.status,
      statusText: result.statusText,
      headers: result.retryAfter ? { "Retry-After": result.retryAfter } : undefined,
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
};
