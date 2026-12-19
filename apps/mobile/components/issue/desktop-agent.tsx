import { useEffect, useRef, useState } from "react";
import { Image, NativeModules, View, type GestureResponderEvent } from "react-native";
import { File, Paths } from "expo-file-system";
import { randomUUID } from "expo-crypto";
import { useQueryClient } from "@tanstack/react-query";
import type { MirrorSourceBinding } from "@multica/core/types/vscreen";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { useT } from "@/lib/i18n";
import { api } from "@/data/api";
import { chatKeys } from "@/data/queries/chat";
import { selection, type Box } from "@multica/core/runtimes/desktop-selection";

const bridge = NativeModules.WebRTCModule as {
  multicaDesktopFrame?: (url: string) => Promise<string>;
  multicaDesktopCrop?: (data: string, x: number, y: number, w: number, h: number) => Promise<string>;
} | undefined;
const image = (data: string) => ({ uri: "data:image/jpeg;base64," + data });

function Selection({ frame, ratio, box, change }: {
  frame: string; ratio: number; box: Box; change: (box: Box) => void;
}) {
  const [width, setWidth] = useState(0);
  const start = useRef({ x: 0, y: 0 });
  const point = (e: GestureResponderEvent) => ({
    x: e.nativeEvent.locationX / width, y: e.nativeEvent.locationY / (width / ratio),
  });
  return <View style={{ width: "100%", aspectRatio: ratio }}
    onLayout={e => setWidth(e.nativeEvent.layout.width)}
    onStartShouldSetResponder={() => width > 0} onResponderTerminationRequest={() => false}
    onResponderGrant={e => {
      const p = point(e);
      const edgeX = Math.abs(p.x - box.x) < 20 / width ? box.x + box.w :
        Math.abs(p.x - box.x - box.w) < 20 / width ? box.x : null;
      const edgeY = Math.abs(p.y - box.y) < 20 * ratio / width ? box.y + box.h :
        Math.abs(p.y - box.y - box.h) < 20 * ratio / width ? box.y : null;
      start.current = edgeX !== null && edgeY !== null ? { x: edgeX, y: edgeY } : p;
    }} onResponderMove={e => {
      const next = selection(start.current, point(e));
      if (next) change(next);
    }}>
    <View pointerEvents="none" className="absolute inset-0"><Image source={image(frame)} className="h-full w-full" resizeMode="stretch" /></View>
    <View pointerEvents="none" className="absolute border-2 border-white bg-blue-500/20"
      style={{ left: width * box.x, top: width / ratio * box.y, width: width * box.w, height: width / ratio * box.h }}>
      {["left", "right"].flatMap(x => ["top", "bottom"].map(y => <View key={x+y}
        className="absolute size-3 rounded-full bg-white" style={{ [x]: -6, [y]: -6 }} />))}
    </View>
  </View>;
}

export function DesktopAgent({ binding, chatId, agentName, taskId, stream, ratio, draft, setDraft, refreshFrame }: {
  binding: MirrorSourceBinding; chatId: string; agentName: string; taskId: string; stream: string; ratio: number;
  refreshFrame: () => void; draft: string; setDraft: (text: string) => void;
}) {
  const { t } = useT("common");
  const client = useQueryClient();
  const [frame, setFrame] = useState("");
  const [box, setBox] = useState<Box>({ x: 0.15, y: 0.15, w: 0.7, h: 0.7 });
  const [crop, setCrop] = useState("");
  const [state, setState] = useState<"idle" | "capturing" | "sending" | "sent" | "retry" | "frame_error">("idle");
  const retry = useRef<{ id: string; attachment?: string } | null>(null);
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);
  const pending = state === "sending" || state === "capturing";
  const reset = () => { retry.current = null; setState("idle"); };
  const capture = async () => {
    if (!bridge?.multicaDesktopFrame || !bridge.multicaDesktopCrop || pending) return;
    setState("capturing");
    try {
      if (frame) setCrop(await bridge.multicaDesktopCrop(frame, box.x, box.y, box.w, box.h));
      else {
        const snapshot = bridge.multicaDesktopFrame(stream);
        refreshFrame();
        setFrame(await snapshot);
      }
      reset();
    } catch { setState("frame_error"); }
  };
  const send = async () => {
    if (current.current || pending || !draft.trim() || (frame && !crop)) return;
    const controller = new AbortController();
    current.current = controller;
    const job = retry.current ?? { id: randomUUID() };
    retry.current = job;
    setState("sending");
    try {
      if (crop && !job.attachment) {
        const file = new File(Paths.cache, "selection-" + job.id + ".jpg");
        try {
          file.write(crop, { encoding: "base64" });
          const uploaded = await api.uploadFile({ uri: file.uri, name: "selection.jpg", type: "image/jpeg" },
            { workspaceId: binding.resource.workspaceId, signal: controller.signal });
          job.attachment = uploaded.id;
        } finally { if (file.exists) file.delete(); }
      }
      if (controller.signal.aborted) return;
      await api.sendChatMessage(chatId, draft.trim(), {
        attachmentIds: job.attachment ? [job.attachment] : undefined, queue: true,
        desktop: { binding, signal: controller.signal, submissionId: job.id },
      });
      void client.invalidateQueries({ queryKey: chatKeys.messages(chatId) });
      void client.invalidateQueries({ queryKey: chatKeys.pendingTask(chatId) });
      if (!controller.signal.aborted) {
        setState("sent"); setDraft(""); setFrame(""); setCrop(""); retry.current = null;
      }
    } catch { if (!controller.signal.aborted) setState("retry"); }
    finally { current.current = null; }
  };
  return <View className="gap-3">
    <Text className="font-semibold">{agentName} · {taskId.slice(0, 8)} · {binding.source.sourceId}</Text>
    {!!frame && !crop && <>
      <Text className="text-sm text-muted-foreground">{t("desktop_tools.select_hint")}</Text>
      <Selection frame={frame} ratio={ratio} box={box} change={setBox} />
    </>}
    {!!crop && <Image source={image(crop)} resizeMode="contain" style={{ width: "100%", aspectRatio: ratio * box.w / box.h, maxHeight: 320 }} />}
    {bridge?.multicaDesktopFrame && bridge.multicaDesktopCrop && !crop &&
      <Button disabled={pending} variant="outline" onPress={() => void capture()}>
        <Text>{t(frame ? "desktop_tools.preview" : "desktop_tools.select")}</Text>
      </Button>}
    {!!frame && <Button disabled={pending} variant="ghost" onPress={() => { setCrop(""); setFrame(""); reset(); }}>
      <Text>{t("desktop_tools.discard")}</Text></Button>}
    <TextField value={draft} editable={!pending} placeholder={t("desktop_tools.ask")}
      onChangeText={value => { reset(); setDraft(value); }} />
    <Button disabled={pending || !draft.trim() || (!!frame && !crop)} onPress={() => void send()}>
      <Text>{t("desktop_tools.send_agent")} · {agentName}</Text>
    </Button>
    {state !== "idle" && <Text accessibilityLiveRegion="polite">{t(`desktop_tools.${state}`)}</Text>}
  </View>;
}
