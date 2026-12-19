import { useRef, useState } from "react";
import { Alert, View } from "react-native";
import * as SecureStore from "expo-secure-store";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { baseKeys, defaultKeys, keyLabel, modifiers } from "@multica/core/runtimes/desktop-tools";
import { useT } from "@/lib/i18n";

export function DesktopShortcuts({ initial, storageKey, save, press }: {
  initial: string[]; storageKey: string; save: (keys: string[]) => void; press?: (combo: string) => void;
}) {
  const { t } = useT("common");
  const dragOrigin = useRef(0);
  const [drag, setDrag] = useState<{ index: number; offset: number }>();
  const [keys, setKeys] = useState(initial);
  const [selected, setSelected] = useState<string[]>([]);
  const [base, setBase] = useState("escape");
  const [pending, setPending] = useState(false);
  const combo = [...modifiers.filter(m => selected.includes(m)), base].join("+");
  const move = (index: number, by: number) => {
    const next = keys.slice();
    next.splice(index + by, 0, ...next.splice(index, 1));
    setKeys(next);
  };
  const persist = async () => {
    setPending(true);
    try {
      await SecureStore.setItemAsync(storageKey, JSON.stringify(keys));
      save(keys);
    } catch { Alert.alert(t("desktop_tools.save_error")); }
    finally { setPending(false); }
  };
  return <View className="gap-3">
    <Text className="text-lg font-semibold">{keyLabel(combo)}</Text>
    <View className="flex-row flex-wrap gap-1">
      {modifiers.map(m => <Button key={m} variant={selected.includes(m) ? "default" : "outline"}
        onPress={() => setSelected(old => old.includes(m) ? old.filter(x => x !== m) : [...old, m])}>
        <Text>{keyLabel(m)}</Text></Button>)}
    </View>
    <View className="flex-row flex-wrap gap-1">
      {baseKeys.map(key => <Button size="sm" key={key} className="min-h-11 min-w-11" variant={key === base ? "default" : "secondary"}
        onPress={() => setBase(key)}><Text>{keyLabel(key)}</Text></Button>)}
    </View>
    <View className="flex-row flex-wrap gap-2">
      {press && <Button onPress={() => { press(combo); setSelected([]); }}><Text>{t("desktop_tools.execute")} {keyLabel(combo)}</Text></Button>}
      <Button variant="outline" disabled={keys.includes(combo) || keys.length >= 32}
        onPress={() => setKeys([...keys, combo])}><Text>{t("desktop_tools.add")}</Text></Button>
    </View>
    {keys.map((key, i) => <View key={key} className="h-12 flex-row items-center gap-1" style={drag?.index === i ? { transform: [{translateY: drag.offset}], zIndex: 1 } : undefined}>
      <View className="h-12 flex-1 flex-row items-center gap-2 rounded-lg bg-background px-2"
        onStartShouldSetResponder={() => true} onResponderTerminationRequest={() => false}
        onResponderGrant={event => { dragOrigin.current = event.nativeEvent.pageY; setDrag({ index: i, offset: 0 }); }}
        onResponderMove={event => setDrag({ index: i, offset: event.nativeEvent.pageY - dragOrigin.current })}
        onResponderTerminate={() => setDrag(undefined)}
        onResponderRelease={event => {
          const delta = Math.round((event.nativeEvent.pageY - dragOrigin.current) / 60);
          move(i, Math.max(-i, Math.min(keys.length - 1 - i, delta)));
          setDrag(undefined);
        }}>
        <Text className="text-muted-foreground">≡</Text><Text>{keyLabel(key)}</Text>
      </View>
      <Button variant="outline" disabled={!i} onPress={() => move(i, -1)}><Text>↑</Text></Button>
      <Button variant="outline" disabled={i === keys.length - 1} onPress={() => move(i, 1)}><Text>↓</Text></Button>
      <Button variant="ghost" disabled={keys.length === 1} onPress={() => setKeys(keys.filter(k => k !== key))}>
        <Text>{t("desktop_tools.remove")}</Text></Button>
    </View>)}
    <Button disabled={pending} onPress={() => void persist()}><Text>{t("desktop_tools.save")}</Text></Button>
    <Button variant="outline" onPress={() => Alert.alert(t("desktop_tools.reset"), undefined, [
      { text: t("desktop_control.dismiss"), style: "cancel" },
      { text: t("desktop_tools.reset"), onPress: () => setKeys(defaultKeys) },
    ])}><Text>{t("desktop_tools.reset")}</Text></Button>
  </View>;
}
