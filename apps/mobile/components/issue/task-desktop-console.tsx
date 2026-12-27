import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as Clipboard from "expo-clipboard";
import { Alert, KeyboardAvoidingView, PixelRatio, Modal, Platform, ScrollView, Pressable, Switch, View, useWindowDimensions } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { useQuery } from "@tanstack/react-query";
import type { MirrorSourceBinding, MirrorVideoProfile } from "@multica/core/types/vscreen";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { DesktopKeyboard, GestureKey, KeyStrip, RemoteRail, type DeckPanel } from "./desktop-deck";
import { api } from "@/data/api";
import { DesktopControl, type ControlView } from "@multica/core/runtimes/desktop-control";
import { CameraFrames, desktopFrame, fit, moveCamera, type DesktopGestures, type DesktopInput, type Point } from "@multica/core/runtimes/desktop-gestures";
import { useT } from "@/lib/i18n";
import {useDesktopManagement} from "./desktop-management";
import { DesktopTouchArea } from "./desktop-touch-area";

import * as SecureStore from "expo-secure-store";
import type { MirrorVideoStats } from "@multica/core/runtimes/mirror-video-stats";
import { defaultKeys, displayScale, keyLabel, shortcutOrder } from "@multica/core/runtimes/desktop-tools";
import { DesktopShortcuts } from "./desktop-shortcuts";
import { DesktopTransfer } from "./desktop-transfer";
import { DesktopAgent } from "./desktop-agent";

const systemKeys = [
  ["windows", "ctrl+up"], ["app_windows", "ctrl+down"], ["desktop", "f11"],
  ["launcher", "f4"], ["previous", "ctrl+left"], ["next", "ctrl+right"],
] as const;

type Tools = "more" | "keys" | "transfer" | "agent";
type DesktopInfo = {
  disconnect?: () => void; refreshFrame: () => void; profile: MirrorVideoProfile; changeProfile: (profile: MirrorVideoProfile) => void;
  stats: MirrorVideoStats | null; pixels: number; stream: string; taskId: string;
  chatId?: string; agentName?: string; runtimeName?: string;
};

export function TaskDesktopConsole({ binding, accountId, sessionId, ratio, label, onClose, children, info }: {
  binding: MirrorSourceBinding; accountId: string; sessionId: string; ratio: number;
  info: DesktopInfo; label: string; onClose: () => void; children: ReactNode;
}) {
  const { t } = useT("common");
  const window = useWindowDimensions();
  const wide = window.width > window.height;
  const [area, setArea] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState(fit);
  const resize = (width: number, height: number) => {
    if (area.width === width && area.height === height) return;
    setCamera(old => {
      const previous = desktopFrame(area.width, area.height, ratio, old);
      if (!previous.width || !previous.height) return old;
      const next = desktopFrame(width, height, ratio, old);
      const scale = next.width / previous.width;
      return { zoom: old.zoom, x: (previous.x + (previous.width - area.width) / 2) * scale,
        y: (previous.y + (previous.height - area.height) / 2) * scale };
    });
    setArea({ width, height });
  };
  const [pointer, setPointer] = useState({ x: 0.5, y: 0.5 });
  const position = useRef(pointer);
  const activeGesturesRef = useRef<DesktopGestures | null>(null);
  const [panel, setPanel] = useState<DeckPanel>("pad");
  const [directChoice, setDirect] = useState<boolean>();
  const direct = directChoice ?? !wide;
  const [locked, setLocked] = useState<Point>();
  const [fold, setFold] = useState(false);
  const [autoFold, setAutoFold] = useState(true);
  const [threeDrag, setThreeDrag] = useState(true);
  const [naturalScroll, setNaturalScroll] = useState(true);
  const [gestureEnabled, setGestureEnabled] = useState(true);
  const [pickKind, setPickKind] = useState<boolean>();
  const [tab, setTab] = useState<"quick" | "launch" | "toolbox">("toolbox");
  const [toolsHidden, setToolsHidden] = useState(false);
  const hideRails = wide && toolsHidden;
  const [tools, setTools] = useState<Tools | null>(null);
  const [agentDraft, setAgentDraft] = useState("");
  const [assist, setAssist] = useState<"once" | "hold" | null>(null);
  const [keys, setKeys] = useState(defaultKeys);
  const [keyboardSession, refocus] = useState(0);
  const [sending, setSending] = useState(false);
  const [view, setView] = useState<ControlView>({ state: "view" });
  const [now, setNow] = useState(Date.now);
  const transport = useMemo(() => api.taskDesktopControl({ ...binding.resource, accountId }, sessionId),
    [binding, accountId, sessionId]);
  const readiness = useQuery({
    queryKey: ["task-desktop-ready", accountId, binding.resource.workspaceId, binding.resource.runtimeId, sessionId],
    queryFn: ({ signal }) => transport.readiness(signal), retry: false, gcTime: 0,
  });
  const platform = readiness.data?.platform.toLowerCase();
  const mac = platform === "macos" || platform === "darwin";
  const storageKey = "desktop.keys." + accountId + "." + (platform ?? "unknown").replace(/[^a-z0-9_-]/g, "_");
  useEffect(() => {
    let current = true;
    void SecureStore.getItemAsync(storageKey).then(raw => {
      if (current) setKeys(shortcutOrder(raw));
    }).catch(() => { if (current) setKeys(defaultKeys); });
    return () => { current = false; };
  }, [storageKey]);
  const control = useRef<DesktopControl | null>(null);
  useLayoutEffect(() => {
    const owner = new DesktopControl(transport, binding.source, next => {
      setView(next);
      if (next.state !== "active") {
        setAssist(null); setLocked(undefined); setPanel("pad"); setDirect(undefined);
        setToolsHidden(false);
        setTools(previous => previous === "transfer" || previous === "agent" ? null : previous);
      }
    });
    control.current = owner;
    return () => { owner.dispose(); control.current = null; };
  }, [binding, transport]);
  const active = view.state === "active";
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const frame = desktopFrame(area.width, area.height, ratio, camera);
  const move = (p: Point) => { position.current = p; setPointer(p); };
  const clickEpoch = useRef(0);
  const send = (input: DesktopInput) => {
    const owner = control.current;
    if (!owner) return;
    const epoch = ++clickEpoch.current;
    void owner.send(input).then(result => {
      if (owner !== control.current || clickEpoch.current !== epoch || !result?.textTarget) return;
      if (input.action === "click" || input.action === "double_click") {
        setFold(false);
        setToolsHidden(false);
        refocus(n => n + 1);
        setPanel("keyboard");
      }
    });
  };
  const [frames] = useState(() => new CameraFrames(setCamera));
  useLayoutEffect(() => () => {
    frames.cancel();
    activeGesturesRef.current?.cancel();
    clickEpoch.current++;
  }, [frames, area, ratio, active, tools, panel, direct]);
  useLayoutEffect(() => { frames.rendered(camera); });
  const navigate = (from: Point, to: Point, factor: number) =>
    frames.push(camera, old => moveCamera(area, ratio, old, from, to, factor));
  const actions = { mac, threeDrag, naturalScroll, panPreview: camera.zoom > 1.04, locked, unlock: () => setLocked(undefined),
    finishMotion: () => control.current?.flushMotion(),
    canCoast: () => control.current?.canCoast() ?? false,
    zoomed: () => {
      const zoom = (frames.flush() ?? camera).zoom;
      if (zoom <= 1.04) setFold(false);
      else if (!wide && autoFold) setFold(true);
    }, assist: !!assist, consumed: () => setAssist(value => value === "hold" ? value : null), frame, pointer: () => position.current, move, send, navigate,
    resetZoom: (p: Point) => camera.zoom > 1 ? setCamera(fit) : navigate(p, p, 2) };
  const exchange = async (toDevice: boolean) => {
    const owner = control.current;
    if (!owner || sending) return;
    setSending(true);
    try {
      if (toDevice) {
        const result = await owner.send({ action: "clipboard_get" });
        if (!result || owner !== control.current) return;
        if (!result.clipboard) return Alert.alert(t("desktop_control.empty"));
        if (!await Clipboard.setStringAsync(result.clipboard)) throw new Error("clipboard unavailable");
      } else {
        const text = await Clipboard.getStringAsync();
        if (!text) return Alert.alert(t("desktop_control.empty"));
        if (owner !== control.current || !await owner.send({ action: "clipboard_set", text })) return;
      }
      if (owner === control.current) Alert.alert(t(toDevice ? "desktop_control.copied" : "desktop_control.written"));
    } catch {
      if (owner === control.current) Alert.alert(t("desktop_control.clipboard_error"));
    } finally {
      setSending(false);
    }
  };
  const close = async () => {
    if (view.state === "stopping") return;
    const owner = control.current;
    if (owner && view.state !== "stop_failed" && !await owner.stop()) return;
    onClose();
  };
  const management=useDesktopManagement(transport,accountId,binding.resource.workspaceId,binding.resource.runtimeId,sessionId,view.state);
  const controlUnavailable = (state: string) => management.unavailable || state === "requesting" || state === "stopping";
  const canStop = ["active", "waiting", "stop_failed"].includes(view.state);
  const stateLabel = t(`desktop_control.${management.label}`);
  const missing = readiness.data?.permissions;
  const reason = missing?.accessibility === "denied" ? "accessibility"
    : missing?.screenRecording === "denied" ? "recording" : "unavailable";
  const mode = !active || tools ? "view" : direct ? "direct" : wide ? "pad" : "view";
  const chooseScale = (fill: boolean) => {
    const zoom = displayScale(area.width, area.height, ratio, info.pixels, PixelRatio.get(), fill);
    setCamera({ x: 0, y: 0, zoom: zoom || 1 });
    setTools(null);
  };
  const showTools = (item: Tools, photo?: boolean) => {
    setPanel("pad"); setAssist(null); setLocked(undefined); setPickKind(photo);
    if (item === "more") setTab("toolbox");
    setTools(item);
  };
  const toolButton = (item: Tools) => <Button variant="outline" className="min-h-11" onPress={() => showTools(item)}>
    <Text>{t(`desktop_tools.${item}`)}</Text></Button>;
  const target = info.runtimeName ?? binding.resource.runtimeId;
  const metric = (value: number | null | undefined, unit: string) => value == null ? "—" : Math.round(value) + unit;
  const seconds = Math.max(0, Math.ceil(((view.deadline ?? 0) - now) / 1000));
  const open = (next: DeckPanel) => {
    if (next === "keyboard") refocus(n => n + 1);
    setPanel(next); setFold(false); setTools(null); setLocked(undefined); setAssist(null);
    if (next === "pad" && wide) setDirect(false);
  };
  const press = (key: string) => { activeGesturesRef.current?.flushTap(); send({ action: "press", key }); };
  const request = () => { open("pad"); setNow(Date.now()); void control.current?.request(); };
  const hasAgent = !info.taskId || !!(info.chatId && info.agentName);
  if (tools === "agent" && !hasAgent) setTools(null);
  const rail = { wide, active, panel, direct, open,
    options: () => showTools("more"), mode: () => setDirect(!direct),
    agent: hasAgent ? () => showTools("agent") : undefined,
    hideTools: () => {
      setPanel("pad"); setAssist(null); setLocked(undefined); setToolsHidden(true);
    },
  };
  const folded = fold && !wide;
  const availableKeys = mac ? keys : keys.filter(key => !key.includes("cmd"));
  const showQuick = active && availableKeys.length > 0;
  const tabs = (["toolbox", "quick", "launch"] as const).filter(item =>
    item === "toolbox" || (item === "quick" ? showQuick : active && mac));
  const activeTab = tabs.includes(tab) ? tab : "toolbox";
  const strip = <KeyStrip wide={wide} keys={availableKeys} active={active} mac={mac} press={press} edit={() => showTools("keys")} />;
  const gesture = active && mac && gestureEnabled && <GestureKey wide={wide} assist={assist} setAssist={setAssist} />;
  const keyboard = <DesktopKeyboard key={keyboardSession} commit={text => send({ action: "text", text })} wide={wide} press={press} close={() => open("pad")}
    pick={readiness.data?.fileUpload ? photo => showTools("transfer", photo) : undefined} />;
  const restore = () => { setCamera(fit); setFold(false); };
  return <Modal presentationStyle="fullScreen" supportedOrientations={["portrait", "landscape"]}
    onRequestClose={() => tools ? setTools(null) : void close()}>
    <SafeAreaProvider>
    <SafeAreaView className="flex-1 bg-secondary">
      {management.actions}
      <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === "ios" ? "padding" : "height"}>
        <View className={wide ? "flex-1 flex-row" : "flex-1"} accessibilityElementsHidden={!!tools}>
          {wide && active && !hideRails && <View className="w-14">{strip}{gesture}</View>}
          <View className="overflow-hidden bg-black" style={wide || folded ? { flex: 1 } :
            { height: Math.min(window.width / ratio, window.height * 0.46), flexShrink: 1 }}
            onLayout={({ nativeEvent: { layout } }) => resize(layout.width, layout.height)}>
            {frame.width > 0 && <View pointerEvents="none" style={{ position: "absolute", inset: 0,
              transform: [{ translateX: frame.x + (frame.width - area.width) / 2 },
                { translateY: frame.y + (frame.height - area.height) / 2 }, { scale: camera.zoom }] }}>{children}</View>}
            {active && (!direct || (!wide && !folded && panel === "pad")) && <View pointerEvents="none" className="absolute size-3 rounded-full border-2 border-white bg-black/60"
              style={{ left: frame.x + frame.width * pointer.x - 6, top: frame.y + frame.height * pointer.y - 6 }} />}
            <DesktopTouchArea activeGesturesRef={activeGesturesRef} key={[mode, area.width, area.height, ratio].join("-")} label={label} className="absolute inset-0" ops={{ ...actions, screen: true, mode }} />
            <View className="absolute left-2 top-1 flex-row items-center gap-1">
              <Pressable accessibilityLabel={t("desktop_control.back")} hitSlop={6} onPress={() => void close()}
                className="size-7 items-center justify-center rounded-full bg-black/60"><Text className="text-white">×</Text></Pressable>
              <Pressable className="rounded-full bg-black/60 px-2 py-1" hitSlop={4} onPress={rail.options}>
                <Text className="text-xs text-white" numberOfLines={1}>{stateLabel}{active ? " · " + seconds + "s" : ""}</Text>
              </Pressable>
            </View>
            {canStop && <Pressable hitSlop={5} className="absolute right-2 top-1 rounded-full bg-destructive px-2 py-1" onPress={() => void control.current?.stop()}>
              <Text className="text-xs text-destructive-foreground">{t(view.state === "waiting" ? "desktop_control.cancel" : "desktop_control.stop")}</Text></Pressable>}
            {assist && <Text pointerEvents="none" className="absolute inset-x-3 top-10 rounded-xl bg-background/90 p-2 text-center text-xs">{t("desktop_tools.gesture_hint")}</Text>}
            {hideRails && <Pressable accessibilityRole="button" accessibilityLabel={t("desktop_ref.show_tools")}
              onPress={() => setToolsHidden(false)}
              className="absolute right-1 top-1/2 -mt-5 size-11 items-center justify-center rounded-full bg-background/90">
              <Text className="text-lg">‹</Text>
            </Pressable>}
            {(folded || camera.zoom !== 1) && <Pressable onPress={restore} className="absolute bottom-2 left-2 rounded-full bg-background/90 px-3 py-1">
              <Text className="text-xs">{t("desktop_control.fit")}</Text></Pressable>}
            {active && !wide && <Pressable onPress={rail.mode} hitSlop={5} className="absolute bottom-2 right-2 rounded-full bg-background/90 px-3 py-1">
              <Text className="text-xs">{t(direct ? "desktop_ref.touch" : "desktop_ref.mouse")}</Text></Pressable>}
            {!active && !canStop && wide && <Button className="absolute bottom-2 right-2" disabled={controlUnavailable(view.state) || !readiness.data?.ready} onPress={request}>
              <Text>{t("desktop_control.request")}</Text></Button>}
          </View>
          {!wide && !folded && active && panel === "pad" && strip}
          {!wide && !folded && panel === "pad" && (active ? <View className="mx-2 flex-1 overflow-hidden rounded-2xl bg-background/70">
            <View className="h-11 flex-row border-b border-border/60">
              <Pressable className={`flex-1 items-center justify-center border-r border-border/60 ${locked ? "bg-brand/20" : ""}`}
                onPressIn={() => activeGesturesRef.current?.flushTap()} onLongPress={() => setLocked(position.current)} onPress={() => {
                  if (locked) setLocked(undefined); else send({ action: "click", ...position.current });
                }}><Text className="text-xs">{t("desktop_ref.left")}</Text>
                <Text className="text-[10px] text-muted-foreground">{t(locked ? "desktop_ref.locked" : "desktop_ref.lock")}</Text></Pressable>
              <Pressable className="flex-1 items-center justify-center" onPressIn={() => activeGesturesRef.current?.flushTap()} onPress={() => send({ action: "right_click", ...position.current })}>
                <Text className="text-xs">{t("desktop_ref.right")}</Text></Pressable>
              {gesture}
            </View>
            <DesktopTouchArea activeGesturesRef={activeGesturesRef} key={[area.width, area.height, ratio].join("-")} ops={{ ...actions, mode: "pad" }}
              label={t("desktop_control.pad")} className="flex-1 justify-end px-2 pb-3">
              <Text className="text-center text-[11px] text-muted-foreground">{t("desktop_ref.hint")}</Text>
            </DesktopTouchArea>
          </View> : <View className="mx-2 flex-1 items-center justify-center gap-3 rounded-2xl bg-background/70 px-3">
            <Text numberOfLines={2} className="text-sm font-medium">{label} · {target}</Text>
            {!readiness.data?.ready && !readiness.isFetching && <Text className="text-sm text-muted-foreground">
              {t(reason === "accessibility" ? "desktop_control.accessibility" : reason === "recording" ? "desktop_control.recording" : "desktop_control.unavailable")}
            </Text>}
            {!canStop && (readiness.data?.ready ? <Button disabled={controlUnavailable(view.state)} onPress={request}><Text>{t("desktop_control.request")}</Text></Button>
              : <Button variant="outline" disabled={readiness.isFetching} onPress={() => void readiness.refetch()}><Text>{t("desktop_control.check")}</Text></Button>)}
          </View>)}
          {!wide && !folded && panel === "keyboard" && active && !tools && keyboard}
          {!hideRails && <RemoteRail {...rail} />}
        </View>
        {wide && panel === "keyboard" && active && !tools && keyboard}
        {tools && <View className="absolute inset-0 justify-end bg-black/20" accessibilityViewIsModal>
          <Pressable className="flex-1" accessibilityLabel={t("desktop_control.dismiss")} onPress={() => setTools(null)} />
          <View className="max-h-[86%] rounded-t-3xl bg-secondary px-3 pb-2">
          <View className="mx-auto my-2 h-1 w-10 rounded-full bg-border" />
          <View className="flex-row items-center gap-2">
            <Text className="flex-1 text-center font-semibold">{t(tools === "more" ? "desktop_ref.remote" : `desktop_tools.${tools}`)}</Text>
            <Button variant="ghost" onPress={() => { setTools(null); setPickKind(undefined); }}><Text className="text-brand">{t("desktop_ref.done")}</Text></Button>
          </View>
          {tools === "more" && tabs.length > 1 && (
            <View className="flex-row gap-1">
              {tabs.map(item =>
                <Pressable key={item} accessibilityRole="button" accessibilityState={{ selected: activeTab === item }}
                  onPress={() => setTab(item)} className={`min-h-11 min-w-0 flex-1 items-center justify-center rounded-xl px-2 ${activeTab === item ? "bg-brand" : "bg-muted"}`}>
                  <Text numberOfLines={1} adjustsFontSizeToFit className={`text-xs ${activeTab === item ? "text-brand-foreground" : ""}`}>{t(`desktop_ref.${item}`)}</Text>
                </Pressable>)}
            </View>
          )}
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="gap-3 py-3 pb-12">
            {tools === "more" && activeTab === "quick" && <>
              <View className="flex-row flex-wrap gap-2">
                {availableKeys.map(key => <Button key={key} className="h-12 min-w-20" variant="outline"
                  onPress={() => { setTools(null); press(key); }}><Text>{keyLabel(key)}</Text></Button>)}
              </View>
              <Button variant="outline" className="min-h-11" onPress={() => showTools("keys")}><Text>{t("desktop_tools.add")}</Text></Button>
            </>}
            {tools === "more" && activeTab === "launch" && <>
              <Text className="text-sm text-muted-foreground">{t("desktop_tools.mac_hint")}</Text>
              <View className="flex-row flex-wrap gap-2">
                {systemKeys.map(([action, shortcut]) =>
                  <Button key={action} className="min-h-11" variant="outline" onPress={() => { setTools(null); press(shortcut); }}>
                    <Text>{t(`desktop_tools.${action}`)}</Text></Button>)}
              </View>
            </>}
            {tools === "more" && activeTab === "toolbox" && <>
              <View className="flex-row gap-2">
                <Button className="flex-1" variant="outline" onPress={() => void close()}><Text>{t("desktop_ref.shrink")}</Text></Button>
                <Button className="flex-1" variant="outline" onPress={async () => {
                  if (await control.current?.stop()) { onClose(); info.disconnect?.(); }
                }}><Text className="text-destructive">{t("desktop_ref.exit")}</Text></Button>
              </View>
              <Text>{target} · {binding.source.sourceId}</Text>
              {canStop && <Button variant="destructive" onPress={() => void control.current?.stop()}><Text>{t(view.state === "waiting" ? "desktop_control.cancel" : "desktop_control.stop")}</Text></Button>}
              {active && <Button variant="outline" onPress={() => Alert.alert(t("desktop_control.clipboard"), target, [
                { text: t("desktop_control.to_device"), onPress: () => void exchange(true) },
                { text: t("desktop_control.to_remote"), onPress: () => void exchange(false) },
                { text: t("desktop_control.dismiss"), style: "cancel" },
              ])}><Text>{t("desktop_control.clipboard")}</Text></Button>}
              <View className="flex-row items-center"><Text className="flex-1">{t("desktop_ref.natural_scroll")}</Text><Switch accessibilityLabel={t("desktop_ref.natural_scroll")} value={naturalScroll} onValueChange={setNaturalScroll} /></View>
              {mac && <View className="flex-row items-center"><Text className="flex-1">{t("desktop_ref.assist")}</Text><Switch accessibilityLabel={t("desktop_ref.assist")} value={gestureEnabled} onValueChange={value => { setGestureEnabled(value); setAssist(null); }} /></View>}
              {mac && <View className="flex-row items-center"><Text className="flex-1">{t("desktop_ref.three")}</Text><Switch accessibilityLabel={t("desktop_ref.three")} value={threeDrag} onValueChange={setThreeDrag} /></View>}
              {mac && <Text className="text-sm text-muted-foreground">{t("desktop_ref.trackpad_help")}</Text>}
              <View className="flex-row items-center"><Text className="flex-1">{t("desktop_ref.auto_fold")}</Text><Switch accessibilityLabel={t("desktop_ref.auto_fold")} value={autoFold} onValueChange={setAutoFold} /></View>
              <Text className="text-sm text-muted-foreground">{info.pixels} × {Math.round(info.pixels / ratio)} · {metric(info.stats?.framesPerSecond, " fps")} · {metric(info.stats?.roundTripTimeMs, " ms")} · {info.stats?.candidateType ?? "—"}</Text>
              <View className="flex-row flex-wrap gap-2">
                <Button variant="outline" onPress={() => { setCamera(fit); setTools(null); }}><Text>{t("desktop_control.fit")}</Text></Button>
                <Button variant="outline" onPress={() => chooseScale(false)}><Text>100%</Text></Button>
                <Button variant="outline" onPress={() => chooseScale(true)}><Text>{t("desktop_tools.fill")}</Text></Button>
              </View>
              <Text className="font-medium">{t("desktop_tools.quality")}</Text>
              <View className="flex-row flex-wrap gap-2">
                {(["auto", "clear", "smooth", "saver"] as const).map(profile =>
                  <Button key={profile} disabled={view.state === "stopping" || profile === info.profile}
                    variant={profile === info.profile ? "default" : "outline"} onPress={async () => {
                      if (await control.current?.stop()) info.changeProfile(profile);
                    }}><Text>{t(`desktop_tools.${profile}`)}</Text></Button>)}
              </View>
              {!showQuick && toolButton("keys")}
              {active && readiness.data?.fileUpload && toolButton("transfer")}
            </>}
            {tools === "keys" && <DesktopShortcuts key={storageKey} initial={keys} storageKey={storageKey}
              save={next => { setKeys(next); setTools(null); }}
              press={active ? key => { setTools(null); send({ action: "press", key }); } : undefined} />}
            {tools === "transfer" && active && <DesktopTransfer initialPhoto={pickKind} target={target} send={input => control.current?.send(input) ?? Promise.resolve(null)} />}
            {tools === "agent" && <DesktopAgent binding={binding} taskId={info.taskId}
              refreshFrame={info.refreshFrame} agentName={info.agentName} chatId={info.chatId} stream={info.stream} ratio={ratio} draft={agentDraft} setDraft={setAgentDraft} />}
          </ScrollView>
          </View>
        </View>}
      </KeyboardAvoidingView>
    </SafeAreaView>
    </SafeAreaProvider>
  </Modal>;
}
