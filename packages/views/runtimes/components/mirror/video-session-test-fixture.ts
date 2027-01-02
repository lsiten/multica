class MetadataChannel {
  readyState = "open";
  bufferedAmount = 0;
  readonly sent: string[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onbufferedamountlow: (() => void) | null = null;

  send(text: string): void {
    this.sent.push(text);
  }
}

export class Peer extends EventTarget {
  static latest: Peer | null = null;
  iceGatheringState = "complete";
  localDescription = { type: "offer", sdp: "v=0" };
  connectionState = "connected";
  ontrack:
    | ((event: {
        streams: MediaStream[];
        track: { onended: (() => void) | null; stop: () => void };
      }) => void)
    | null = null;
  onconnectionstatechange: (() => void) | null = null;
  channels = new Map<string, MetadataChannel>();
  constructor() {
    super();
    Peer.latest = this;
  }
  readonly transceivers: { kind: string; direction?: RTCRtpTransceiverDirection }[] = [];
  closed = false;
  addTransceiver(kind: string, options: RTCRtpTransceiverInit): void {
    this.transceivers.push({ kind, direction: options.direction });
  }
  createDataChannel = (label: string) => {
    let channel = this.channels.get(label);
    if (!channel) {
      channel = new MetadataChannel();
      this.channels.set(label, channel);
    }
    return channel;
  };
  createOffer = async () => this.localDescription;
  async setLocalDescription(description: { type: string; sdp?: string }): Promise<void> {
    this.localDescription = { type: description.type, sdp: description.sdp ?? "" };
  }
  setRemoteDescription = async () => {};
  receiveFrames = true;
  receivePackets = true;
  decodeFrames = true;
  reportReceivedFrames = true;
  private sampleTime = 0;
  private receivedFrames = 0;
  private sampledFrames = 0;
  private receivedBytes = 0;
  getStats = async () => {
    this.sampleTime += 1_000;
    if (this.receiveFrames) this.receivedFrames += 20;
    if (this.decodeFrames) this.sampledFrames += 20;
    if (this.receivePackets) this.receivedBytes += 1000 * (this.receiveFrames ? 21 : 1);
    return new Map<string, unknown>([
      [
        "video",
        {
          type: "inbound-rtp",
          kind: "video",
          id: "video",
          timestamp: this.sampleTime,
          framesReceived: this.reportReceivedFrames ? this.receivedFrames : undefined,
          framesDecoded: this.sampledFrames,
          bytesReceived: this.receivedBytes,
        },
      ],
    ]);
  };
  close(): void {
    this.closed = true;
  }
}

export const scope = {
  backendIdentity: "https://fixture.test",
  accountId: "user-1",
  workspaceId: "ws-1",
  runtimeId: "runtime-1",
};
export const binding = {
  resource: { ...scope, uid: 501 },
  source: { kind: "physical" as const, sourceId: "display:1" },
  nativeEpoch: "native-1",
  generation: "capture-1",
  primary: true,
};
export const sourceWire = {
  resource: {
    backend_identity: scope.backendIdentity,
    workspace_id: "ws-1",
    runtime_id: "runtime-1",
    uid: 501,
  },
  source: { kind: "physical", source_id: "display:1" },
  native_epoch: "native-1",
  generation: "capture-1",
  primary: true,
};

export function mirrorSignaling(
  getStatus: (url: URL, init: RequestInit | undefined, session: object) => Response | Promise<Response> =
    (_url, _init, session) => new Response(JSON.stringify(session)),
  grantLifetimeMs = 30_000,
) {
  const viewers = new Map<string, string>();
  let sessionNumber = 0;
  const grant = (id: string) => ({
    grant_id: `viewer-grant-${id.slice("session-".length)}`,
    session_id: id,
    workspace_id: "ws-1",
    runtime_id: "runtime-1",
    user_id: "user-1",
    viewer_id: viewers.get(id),
    native_epoch: "native-1",
    source: sourceWire.source,
    source_generation: "capture-1",
    expires_at: new Date(Date.now() + grantLifetimeMs).toISOString(),
  });
  const respond: typeof globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith("/config"))
      return new Response(
        JSON.stringify({ ice_servers: [], turn_configured: false }),
      );
    if (init?.method === "DELETE")
      return new Response(null, { status: 204 });
    let id = /\/sessions\/(session-\d+)/.exec(path)?.[1] ?? "";
    if (path.endsWith("/renew"))
      return new Response(JSON.stringify(grant(id)));
    if (typeof init?.body === "string") {
      const input: unknown = JSON.parse(init.body);
      if (
        input &&
        typeof input === "object" &&
        "viewer_id" in input &&
        typeof input.viewer_id === "string"
      ) {
        id = `session-${++sessionNumber}`;
        viewers.set(id, input.viewer_id);
      }
    }
    const session = {
      id,
      workspace_id: "ws-1",
      runtime_id: "runtime-1",
      user_id: "user-1",
      viewer_id: viewers.get(id),
      daemon_id: "daemon-1",
      created_at: new Date().toISOString(),
      expires_at: grant(id).expires_at,
      state: "answered",
      answer: { type: "answer", sdp: "v=0" },
      ice_config: { ice_servers: [], turn_configured: false },
      viewer_grant: grant(id),
    };
    return init?.method === "POST"
      ? new Response(JSON.stringify(session), { status: 201 })
      : getStatus(new URL(path), init, session);
  };
  return {
    respond,
    get sessionNumber() { return sessionNumber; },
  };
}
