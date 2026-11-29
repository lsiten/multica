import { createVscreenApi } from "../../../../../../packages/core/api/vscreen";
import { MirrorVideoSession } from "../../../../../../packages/views/runtimes/components/mirror/video-session";
import type { MirrorVideoState } from "../../../../../../packages/views/runtimes/components/mirror/video-session-types";

const video = document.querySelector("video")!;
const status = document.querySelector("output")!;
const binding = {
  resource: { backendIdentity: "https://example.test", workspaceId: "workspace", runtimeId: "runtime", uid: 501 },
  source: { kind: "physical" as const, sourceId: "fixture" },
  nativeEpoch: "epoch",
  generation: "source-generation",
  primary: false,
};
const report = {
  state: "preparing" as MirrorVideoState,
  presented: 0,
  decoded: 0,
  firstPresentedAt: 0,
  maxFrameGapMs: 0,
  width: 0,
  height: 0,
  answerBytes: 0,
  signalingBytes: 0,
  signalingCalls: 0,
  localCandidate: "",
  remoteCandidate: "",
};
let peer: RTCPeerConnection;
let activeStream: MediaStream | null = null;
let lastFrame = 0;

const BrowserPeer = window.RTCPeerConnection;
window.RTCPeerConnection = class extends BrowserPeer {
  constructor(config?: RTCConfiguration) {
    super(config);
    peer = this;
  }
};

const api = createVscreenApi(
  { ...binding.resource, accountId: "user" },
  async (path, init) => {
    const response = await fetch(path, init);
    if (!response.ok) throw new Error(await response.text());
    const body = await response.clone().text();
    const bytes = new TextEncoder().encode(body).length;
    report.signalingBytes += bytes;
    report.signalingCalls += 1;
    if (new URL(path, location.origin).pathname.endsWith("/sessions/session") && init.method !== "DELETE") {
      report.answerBytes = bytes;
    }
    return response;
  },
  () => true,
);
const session = new MirrorVideoSession({
  binding,
  api,
  callbacks: {
    state: (state, reason) => {
      report.state = state;
      status.value = reason ? `${state} ${reason}` : state;
    },
    metadata: () => {},
    stream: (stream) => {
      activeStream = stream;
      video.srcObject = stream;
    },
  },
});

function observeFrame(now: number, metadata: VideoFrameCallbackMetadata) {
  report.firstPresentedAt ||= Date.now();
  report.presented = metadata.presentedFrames;
  if (lastFrame) report.maxFrameGapMs = Math.max(report.maxFrameGapMs, now - lastFrame);
  lastFrame = now;
  if (activeStream) session.onFrame(activeStream, true);
  video.requestVideoFrameCallback(observeFrame);
}
video.requestVideoFrameCallback(observeFrame);

async function finish() {
  await session.start();
  const deadline = performance.now() + 45_000;
  while (!(await (await fetch("/sample")).json())) {
    if (report.state === "failed" || performance.now() > deadline) throw new Error(status.value);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 500));
  report.width = video.videoWidth;
  report.height = video.videoHeight;
  const stats = await peer.getStats();
  const inbound = [...stats.values()].find((row) => row.type === "inbound-rtp" && row.kind === "video");
  const pair = stats.get(stats.get(inbound?.transportId)?.selectedCandidatePairId);
  report.decoded = inbound?.framesDecoded ?? 0;
  report.localCandidate = stats.get(pair?.localCandidateId)?.candidateType ?? "";
  report.remoteCandidate = stats.get(pair?.remoteCandidateId)?.candidateType ?? "";
  const response = await fetch("/result", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(report),
  });
  if (!response.ok) throw new Error(await response.text());
  status.dataset.result = "complete";
  status.value = JSON.stringify(report);
}
void finish().catch((error: unknown) => {
  status.dataset.result = "error";
  status.value = String(error);
});
