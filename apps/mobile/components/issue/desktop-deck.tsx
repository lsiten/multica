import { useState, type ComponentProps } from "react";
import { Platform, Pressable, ScrollView, View, UIManager, requireNativeComponent, type ViewProps, type NativeSyntheticEvent } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useTheme } from "expo-router";
import { Text } from "@/components/ui/text";
import { useT } from "@/lib/i18n";
import { computerKeyboard as keyboard, keyLabel, modifiers } from "@multica/core/runtimes/desktop-tools";

type Icon = ComponentProps<typeof Ionicons>["name"];
export type DeckPanel = "pad" | "keyboard" | "actions";
export type Assist = "once" | "hold" | null;
type RailProps = {
  wide: boolean; active: boolean; mac: boolean; gestureEnabled: boolean; panel: DeckPanel; direct: boolean;
  open: (panel: DeckPanel) => void; options: () => void; mode: () => void;
  press: (key: string) => void; assist: Assist; setAssist: (state: Assist) => void;
};
export function DeckAction({ icon, label, selected, disabled, onPress, wide, ...rest }: {
  icon: Icon; label: string; selected?: boolean; disabled?: boolean; onPress: () => void; wide: boolean;
  onLongPress?: () => void; onPressOut?: () => void;
}) {
  const { colors } = useTheme();
  return <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
    accessibilityState={{ selected, disabled }} onPress={onPress} {...rest}
    className={`items-center justify-center rounded-xl active:bg-brand/20 ${wide ? "h-12 w-14" : "h-14 flex-1"} ${selected ? "bg-brand/10" : ""} ${disabled ? "opacity-40" : ""}`}>
    <Ionicons name={icon} size={18} color={selected ? colors.primary : colors.text} />
    <Text numberOfLines={1} adjustsFontSizeToFit className={`mt-1 text-[10px] ${selected ? "text-brand" : "text-foreground"}`}>{label}</Text>
  </Pressable>;
}

export function GestureKey({ wide, assist, setAssist, active, mac, gestureEnabled }: Pick<RailProps, "wide"|"assist"|"setAssist"|"active"|"mac"|"gestureEnabled">) {
  const { t } = useT("common");
  if (!gestureEnabled) return null;
  return <DeckAction wide={wide} icon="hand-left-outline" selected={!!assist} label={t("desktop_tools.gesture")}
    disabled={!active || !mac} onPress={() => setAssist(assist ? null : "once")}
    onLongPress={() => setAssist("hold")} onPressOut={() => { if (assist === "hold") setAssist(null); }} />;
}

export function RemoteRail(props: RailProps) {
  const { t } = useT("common");
  const { wide, active, mac, panel, open, press } = props;
  const items = <>
    {!wide && <GestureKey {...props} />}
    <DeckAction wide={wide} icon="albums-outline" disabled={!active || !mac} label={t("desktop_tools.windows")} onPress={() => press("ctrl+up")} />
    <DeckAction wide={wide} icon="desktop-outline" disabled={!active || !mac} label={t("desktop_tools.desktop")} onPress={() => press("f11")} />
    <DeckAction wide={wide} icon="finger-print-outline" selected={panel === "pad"} label={t("desktop_ref.pad")} onPress={() => open("pad")} />
    <DeckAction wide={wide} icon="keypad-outline" disabled={!active} selected={panel === "keyboard"} label={t("desktop_control.keyboard")} onPress={() => open("keyboard")} />
    <DeckAction wide={wide} icon="grid-outline" selected={panel === "actions"} label={t("desktop_ref.panel")} onPress={() => open("actions")} />
    <DeckAction wide={wide} icon="options-outline" label={t("desktop_ref.options")} onPress={props.options} />
    {wide && <DeckAction wide icon="hand-right-outline" disabled={!active} selected={props.direct} label={t(props.direct ? "desktop_ref.touch" : "desktop_ref.mouse")} onPress={props.mode} />}
  </>;
  return wide ? <ScrollView className="w-14 grow-0" contentContainerClassName="flex-grow justify-between" keyboardShouldPersistTaps="handled">{items}</ScrollView>
    : <View className="flex-row border-t border-border/60 bg-secondary px-1">{items}</View>;
}

export function KeyStrip({ keys, wide, active, mac, press, edit }: {
  keys: string[]; wide: boolean; active: boolean; mac: boolean; press: (key: string) => void; edit: () => void;
}) {
  const { t } = useT("common");
  return <View className={wide ? "flex-1 justify-evenly gap-1 px-1" : "h-12 flex-row gap-1.5 px-2 py-1"}>
    {[...keys.slice(0, wide ? 6 : 4), "more"].map(key => <Pressable key={key}
      accessibilityRole="button" accessibilityLabel={key === "more" ? t("desktop_tools.keys") : key}
      disabled={key !== "more" && (!active || (!mac && key.includes("cmd")))}
      onPress={() => key === "more" ? edit() : press(key)} className="flex-1 items-center justify-center rounded-xl bg-background active:bg-brand/20 disabled:opacity-40">
      <Text numberOfLines={1} adjustsFontSizeToFit className="text-sm font-medium">{key === "more" ? "•••" : key === "cmd+shift+4" ? t("desktop_ref.shot") : keyLabel(key)}</Text>
    </Pressable>)}
  </View>;
}

const LiveInput = Platform.OS === "ios" && UIManager.getViewManagerConfig("MulticaLiveInput")
  ? requireNativeComponent<ViewProps & {
    onCommit: (event: NativeSyntheticEvent<{ text?: string; key?: string }>) => void;
  }>("MulticaLiveInput") : null;

export function DesktopKeyboard({ press, commit, close, pick, wide }: {
  press: (key: string) => void; commit: (text: string) => void;
  close: () => void; pick?: (photo: boolean) => void; wide: boolean;
}) {
  const { t } = useT("common");
  const [computer, setComputer] = useState(!LiveInput);
  const [focus, refocus] = useState(0);
  const [page, setPage] = useState<keyof typeof keyboard>("abc");
  const [mods, setMods] = useState<string[]>([]);
  const [compose, setCompose] = useState(false);
  const [base, setBase] = useState("");
  const combo = [...mods, base].filter(Boolean).map(keyLabel).join(" ");
  const hit = (key: string) => {
    if (modifiers.includes(key)) return setMods(old => old.includes(key) ? old.filter(k => k !== key) : [...old, key]);
    if (compose) return setBase(key);
    press([...mods,key].join("+"));
    setMods([]);
  };
  const cap = (key: string, action = () => hit(key), chosen = false, label = keyLabel(key)) =>
    <Pressable key={key} onPress={action} className={`min-h-9 flex-1 items-center justify-center rounded-lg active:bg-brand/30 ${chosen ? "bg-brand" : "bg-background"}`}>
      <Text numberOfLines={1} adjustsFontSizeToFit className={`text-sm ${chosen ? "text-brand-foreground" : "text-foreground"}`}>{label}</Text>
    </Pressable>;
  return <View className={wide ? "max-h-60 gap-1 bg-secondary px-2 pb-1" : "flex-1 gap-1 px-2"}>
    <View className="flex-row items-center gap-2">
      {LiveInput && cap("ime", () => { refocus(n => n + 1); setComputer(false); setMods([]); setBase(""); }, !computer, t("desktop_ref.ime"))}
      {cap("computer", () => setComputer(true), computer, t("desktop_ref.computer"))}
      <Pressable className="size-10 items-center justify-center rounded-full bg-background" onPress={close}><Text>×</Text></Pressable>
    </View>
    {!computer ? <>
      <View className="flex-row gap-1">
        {pick && cap("photo", () => pick(true), false, t("desktop_ref.photo"))}
        {pick && cap("file", () => pick(false), false, t("desktop_ref.file"))}
        {["left","down","up","right"].map(k => cap(k))}
      </View>
      {LiveInput && <LiveInput key={focus} pointerEvents="none" style={{ position: "absolute", width: 1, height: 1, opacity: 0.01 }}
        onCommit={({ nativeEvent }) => {
          if (nativeEvent.text) commit(nativeEvent.text);
          else if (nativeEvent.key) press(nativeEvent.key);
        }} />}
    </> : <ScrollView keyboardShouldPersistTaps="always" contentContainerClassName="gap-1.5 pb-2">
      <View className="flex-row items-center gap-1">
        {cap("combo", () => { setCompose(!compose); setBase(""); setMods([]); }, compose, t("desktop_ref.combo"))}
        <Text className="flex-1 text-center">{combo}</Text>
        {compose && base && cap("send", () => { press([...mods,base].join("+")); setBase(""); setMods([]); }, true, t("desktop_tools.execute"))}
      </View>
      <View className="flex-row gap-1">{cap("escape")}{cap("tab")}
        {(["abc","symbols","function"] as const).map(k => cap(k, () => setPage(k), page === k, t(`desktop_ref.${k}`)))}{cap("delete")}</View>
      {keyboard[page].map((row, i) => <View key={i} className="flex-row gap-1">
        {row.map(k => cap(k, undefined, false, page === "abc" && !mods.includes("shift") ? k : keyLabel(k)))}
      </View>)}
      <View className="flex-row gap-1">{modifiers.map(m => cap(m, undefined, mods.includes(m)))}{cap("space")}{cap("return")}</View>
      <View className="flex-row gap-1">{["left","down","up","right"].map(k => cap(k))}</View>
    </ScrollView>}
  </View>;
}
