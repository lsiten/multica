import { useEffect, useRef, useState } from "react";
import { Image, NativeModules, ScrollView, View, type GestureResponderEvent } from "react-native";
import { File, Paths } from "expo-file-system";
import { randomUUID } from "expo-crypto";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { MirrorSourceBinding } from "@multica/core/types/vscreen";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { useT } from "@/lib/i18n";
import { api } from "@/data/api";
import { canAssignAgentToIssue } from "@multica/core/permissions/rules";
import type { ChatSendContext } from "@multica/core/chat/execution-scope";
import { useChatScope, type ChatScopeChoice } from "@/data/queries/chat-scope";
import { agentListOptions } from "@/data/queries/agents";
import { useVoicePreferences } from "@/data/queries/voice";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { ComposerVoice } from "@/components/voice/voice-controls";
import { isAgentRuntimeBound } from "@/lib/is-agent-runtime-bound";
import { chatKeys, chatSessionsOptions } from "@/data/queries/chat";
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

interface AgentPanelProps {
  binding: MirrorSourceBinding; chatId?: string; agentName?: string; taskId: string; stream: string; ratio: number;
  refreshFrame: () => void; draft: string; setDraft: (text: string) => void;
}

export function DesktopAgent(props: AgentPanelProps) {
  const { t } = useT("collaboration");
  const { ws, role, userId, member, loading } = useWorkspaceAccess();
  const runtimeId = props.binding.resource.runtimeId;
  const existing = !!props.taskId;
  const agents = useQuery({ ...agentListOptions(ws), enabled: member });
  const chats = useQuery({ ...chatSessionsOptions(ws), enabled: member && existing });
  const session = existing ? chats.data?.find((chat) => chat.id === props.chatId && chat.workspace_id === ws && chat.status === "active") : undefined;
  const [preferred, setPreferred] = useState("");
  const [choice, setChoice] = useState<ChatScopeChoice>();
  const available = (agents.data ?? []).filter((item) => !item.archived_at && item.runtime_id === runtimeId &&
    isAgentRuntimeBound(item) && canAssignAgentToIssue(item, { role, userId }).allowed);
  const agentId = existing ? session?.agent_id : preferred || (available.length === 1 ? available[0]?.id : undefined);
  const agent = available.find((item) => item.id === agentId);
  const scope = useChatScope(agent?.id, session, !!agent, choice ?? { key: "", squadId: null, projectId: null });
  if (loading || agents.isLoading || chats.isLoading) return <Text>{t("loading")}</Text>;
  if (agents.isError || chats.isError || scope.failed) return <Button variant="outline" onPress={() => {
    void agents.refetch(); if (existing) void chats.refetch(); if (agent) scope.refresh();
  }}><Text>{t("retry")}</Text></Button>;
  if (!member || ws !== props.binding.resource.workspaceId || (existing && (!agent || !session)) || !available.length) {
    return <Text>{t("chat.invalid")}</Text>;
  }
  return <View className="gap-3">
    {!existing && <>
      <Text className="font-medium">{t("chat.agent")}</Text>
      <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerClassName="gap-2">
        {available.map((item) => <Button key={item.id} size="sm" variant={item.id === agentId ? "default" : "outline"}
          onPress={() => { setPreferred(item.id); setChoice(undefined); }}><Text>{item.name}</Text></Button>)}
      </ScrollView>
      {scope.availableSquads.length > 0 && <>
        <Text>{t("chat.squad")}</Text>
        <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerClassName="gap-2">
          {scope.availableSquads.map((item) => <Button key={item.id} size="sm" variant={item.id === scope.squadId ? "default" : "outline"}
            onPress={() => setChoice({ key: scope.key, squadId: item.id, projectId: scope.projectId })}><Text>{item.name}</Text></Button>)}
        </ScrollView>
      </>}
      {scope.loaded && !scope.needsSquad && <>
        <Text>{t("chat.project")}</Text>
        <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerClassName="gap-2">
          {!scope.needsProject && <Button size="sm" variant={scope.projectId ? "outline" : "default"}
            onPress={() => setChoice({ key: scope.key, squadId: scope.squadId, projectId: null })}>
            <Text>{t("chat.workspace")}</Text></Button>}
          {scope.availableProjects.map((item) => <Button key={item.id} size="sm" variant={item.id === scope.projectId ? "default" : "outline"}
            onPress={() => setChoice({ key: scope.key, squadId: scope.squadId, projectId: item.id })}><Text>{item.title}</Text></Button>)}
        </ScrollView>
      </>}
    </>}
    {existing && <Text>{[scope.selectedProject?.title || t("chat.workspace"), scope.selectedSquad?.name].filter(Boolean).join(" · ")}</Text>}
    {scope.blocked || !agent ? <Text>{t(scope.invalid ? "chat.invalid" : scope.loaded || !agent ? "chat.missing" : "loading")}</Text>
      : <Instruction key={JSON.stringify([ws, agent.id, scope.squadId, scope.projectId, props.chatId])}
        {...props} agentName={agent.name}
        context={{ agent_id: agent.id, runtime_id: runtimeId, squad_id: scope.squadId, project_id: scope.projectId }} />}
  </View>;
}

function Instruction({ binding, chatId, agentName, taskId, stream, ratio, draft, setDraft, refreshFrame, context }:
  AgentPanelProps & { agentName: string; context: ChatSendContext }) {
  const { prefs } = useVoicePreferences();
  const [speaking, setSpeaking] = useState(false);
  const cursor = useRef<{ start: number; end: number } | undefined>(undefined);
  const { t } = useT("common");
  const client = useQueryClient();
  const [frame, setFrame] = useState("");
  const [box, setBox] = useState<Box>({ x: 0.15, y: 0.15, w: 0.7, h: 0.7 });
  const [crop, setCrop] = useState("");
  const [state, setState] = useState<"idle" | "capturing" | "sending" | "sent" | "retry" | "frame_error">("idle");
  const retry = useRef<{ id: string; attachment?: string; session?: string } | null>(null);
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
    if (current.current || pending || speaking || !draft.trim() || (frame && !crop)) return;
    const controller = new AbortController();
    current.current = controller;
    const epoch = currentSessionEpoch();
    const ws = binding.resource.workspaceId;
    const job = retry.current ?? { id: randomUUID(), session: chatId };
    retry.current = job;
    setState("sending");
    try {
      if (!job.session) {
        const created = await api.createChatSession({
          agent_id: context.agent_id, project_id: context.project_id, squad_id: context.squad_id, title: agentName,
        }, ws);
        if (controller.signal.aborted || sessionEpochChanged(epoch)) return;
        if (!created.id || created.agent_id !== context.agent_id || created.workspace_id !== ws ||
          (created.project_id ?? null) !== context.project_id || (created.squad_id ?? null) !== context.squad_id) {
          throw new Error("scope_changed");
        }
        job.session = created.id;
        void client.invalidateQueries({ queryKey: chatKeys.sessions(ws) });
      }
      if (crop && !job.attachment) {
        const file = new File(Paths.cache, "selection-" + job.id + ".jpg");
        try {
          file.write(crop, { encoding: "base64" });
          const uploaded = await api.uploadFile({ uri: file.uri, name: "selection.jpg", type: "image/jpeg" },
            { workspaceId: ws, chatSessionId: job.session, signal: controller.signal });
          job.attachment = uploaded.id;
        } finally { if (file.exists) file.delete(); }
      }
      if (controller.signal.aborted || sessionEpochChanged(epoch)) return;
      await api.sendChatMessage(job.session, draft.trim(), {
        expectedContext: context, workspaceId: ws,
        attachmentIds: job.attachment ? [job.attachment] : undefined, queue: true,
        desktop: { binding, signal: controller.signal, submissionId: job.id },
      });
      void client.invalidateQueries({ queryKey: chatKeys.messages(job.session) });
      void client.invalidateQueries({ queryKey: chatKeys.pendingTask(job.session) });
      if (!controller.signal.aborted) {
        setState("sent"); setDraft(""); setFrame(""); setCrop(""); retry.current = null;
      }
    } catch { if (!controller.signal.aborted) setState("retry"); }
    finally { current.current = null; }
  };
  return <View className="gap-3">
    <Text className="font-semibold">{[agentName, taskId.slice(0, 8), binding.source.sourceId].filter(Boolean).join(" · ")}</Text>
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
    <TextField value={draft} editable={!pending && !speaking} onSelectionChange={(event) => { cursor.current = event.nativeEvent.selection; }} placeholder={t("desktop_tools.ask")}
      onChangeText={value => { reset(); setDraft(value); }} />
    {prefs.enabled && <ComposerVoice
      context={{ scope: JSON.stringify(["screen", binding, chatId, context]), agentId: context.agent_id,
        agentRuntimeId: binding.resource.runtimeId, inline: true }}
      text={draft} change={(value) => { reset(); setDraft(value); }} selection={cursor}
      onBusy={setSpeaking} disabled={pending} />}
    <Button disabled={pending || speaking || !draft.trim() || (!!frame && !crop)} onPress={() => void send()}>
      <Text>{t("desktop_tools.send_agent")} · {agentName}</Text>
    </Button>
    {state !== "idle" && <Text accessibilityLiveRegion="polite">{t(`desktop_tools.${state}`)}</Text>}
  </View>;
}
