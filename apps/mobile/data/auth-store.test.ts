// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "./auth-store";
import { invalidateSessionEpoch } from "./session-epoch";

const mocks = vi.hoisted(() => ({
  getToken: vi.fn(),
  clearToken: vi.fn(),
  setToken: vi.fn(),
  restoreSlug: vi.fn(),
  clear: vi.fn(),
  getMe: vi.fn(),
  verifyCode: vi.fn(),
  setClientToken: vi.fn(),
  ApiError: class extends Error {
    constructor(readonly status: number) {
      super(String(status));
    }
  },
}));

vi.mock("./api", () => ({
  api: { getMe: mocks.getMe, setToken: mocks.setClientToken, verifyCode: mocks.verifyCode },
  ApiError: mocks.ApiError,
}));
vi.mock("./secure-storage", () => ({
  getToken: mocks.getToken,
  clearToken: mocks.clearToken,
  setToken: mocks.setToken,
}));
vi.mock("./workspace-store", () => ({
  useWorkspaceStore: { getState: () => ({ restoreSlug: mocks.restoreSlug, clear: mocks.clear }) },
}));

const auth = useAuthStore.getState;
beforeEach(() => {
  vi.resetAllMocks();
  invalidateSessionEpoch();
  useAuthStore.setState({ user: null, storageError: null, isLoading: true });
  mocks.getToken.mockResolvedValue("session");
  mocks.getMe.mockResolvedValue({ id: "owner" });
});

describe("mobile session initialization", () => {
  it.each(["restoreSlug", "getToken"] as const)(
    "recovers from an unreadable %s without deleting the credential",
    async (key) => {
      mocks[key].mockRejectedValueOnce(new Error("Device locked"));
      await auth().initialize();
      expect(auth()).toMatchObject({ user: null, isLoading: false, storageError: "read" });
      expect(mocks.getMe).not.toHaveBeenCalled();
      expect(mocks.clearToken).not.toHaveBeenCalled();
      await auth().initialize();
      expect(auth()).toMatchObject({ user: { id: "owner" }, storageError: null, isLoading: false });
    },
  );

  it("retries deletion after an interrupted sign-out without restoring the old session", async () => {
    mocks.getMe.mockRejectedValueOnce(new mocks.ApiError(401));
    mocks.clearToken.mockRejectedValueOnce(new Error("Device locked"));
    await auth().initialize();
    expect(mocks.setClientToken).toHaveBeenLastCalledWith(null);
    expect(auth()).toMatchObject({ storageError: "clear", user: null, isLoading: false });
    await auth().logout();
    expect(mocks.clearToken).toHaveBeenCalledTimes(2);
    expect(mocks.getToken).toHaveBeenCalledTimes(1);
    expect(auth()).toMatchObject({ storageError: null, user: null, isLoading: false });
  });

  it("preserves the credential on a temporary server failure", async () => {
    mocks.getMe.mockRejectedValueOnce(new mocks.ApiError(503));
    await auth().initialize();
    expect(mocks.clearToken).not.toHaveBeenCalled();
    expect(auth()).toMatchObject({ user: null, isLoading: false, storageError: null });
  });

  it("ignores a former account's late identity response", async () => {
    let resolve!: (value: unknown) => void;
    mocks.getMe.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const pending = auth().initialize();
    await vi.waitFor(() => expect(mocks.getMe).toHaveBeenCalledOnce());
    mocks.verifyCode.mockResolvedValueOnce({ user: { id: "other" }, token: "new" });
    await auth().verifyCode("new@example.test", "test");
    resolve({ id: "owner" });
    await pending;
    expect(auth().user?.id).toBe("other");
    expect(mocks.setClientToken).toHaveBeenLastCalledWith("new");
  });
});
