import { useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";
import { File, FileMode } from "expo-file-system";
import { fromByteArray } from "base64-js";
import { randomUUID } from "expo-crypto";
import * as Documents from "expo-document-picker";
import * as Photos from "expo-image-picker";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { useT } from "@/lib/i18n";
import type { DesktopControl } from "@multica/core/runtimes/desktop-control";

type Picked = { uri: string; name: string; size: number };

export function DesktopTransfer({ send, target, initialPhoto }: { initialPhoto?: boolean; send: DesktopControl["send"]; target: string }) {
  const { t } = useT("common");
  const [asset, setAsset] = useState<Picked>();
  const [status, setStatus] = useState<"choose" | "invalid" | "uploading" | "cancelled" | "failed" | "done">("choose");
  const [progress, setProgress] = useState(0);
  const job = useRef<AbortController | null>(null);
  useEffect(() => () => job.current?.abort(), []);
  const pick = async (photo: boolean) => {
    try {
      const result = photo ? await Photos.launchImageLibraryAsync({ mediaTypes: ["images"] })
        : await Documents.getDocumentAsync({ copyToCacheDirectory: true, multiple: false });
      if (result.canceled) return;
      const item = result.assets[0];
      const file = new File(item.uri);
      const name = ("name" in item ? item.name : item.fileName) || file.name;
      if (file.size <= 0 || file.size > 100 * 1024 * 1024 || !name || name.startsWith(".") ||
          /[\\/:\r\n]/.test(name) || new TextEncoder().encode(name).length > 200) throw new Error();
      setAsset({ uri: item.uri, name, size: file.size });
      setStatus("choose");
    } catch { setAsset(undefined); setStatus("invalid"); }
  };
  const startPicker = useEffectEvent((photo: boolean) => void pick(photo));
  const opened = useRef(false);
  useEffect(() => {
    if (initialPhoto !== undefined && !opened.current) { opened.current = true; startPicker(initialPhoto); }
  }, [initialPhoto]);
  const start = async () => {
    if (!asset || job.current) return;
    const controller = new AbortController();
    job.current = controller;
    const { size, name } = asset;
    const id = randomUUID();
    let offset = 0;
    setStatus("uploading");
    setProgress(0);
    try {
      const file = new File(asset.uri).open(FileMode.ReadOnly);
      try {
        while (offset < size) {
          if (controller.signal.aborted) {
            const cancelled = await send({ action: "cancel_upload", upload: { id, name, size, offset } });
            setStatus(cancelled ? "cancelled" : "failed");
            return;
          }
          const bytes = file.readBytes(Math.min(size - offset, 48 * 1024));
          if (!bytes.length) throw new Error();
          const result = await send({ action: "upload", upload: { id, name, size, offset, data: fromByteArray(bytes) } });
          if (!result) throw new Error();
          offset += bytes.length;
          setProgress(Math.floor(offset / size * 100));
        }
        setStatus("done");
        setAsset(undefined);
      } finally { file.close(); }
    } catch {
      if (offset && offset < size) await send({ action: "cancel_upload", upload: { id, name, size, offset } });
      setStatus("failed");
    } finally { job.current = null; }
  };
  return <View className="gap-3">
    <Text>{target} · {"~/Downloads/Multica-…/"}</Text>
    {asset && <Text>{asset.name} · {Math.ceil(asset.size / 1024) + " KB"}</Text>}
    <Text accessibilityLiveRegion="polite">{t(`desktop_tools.${status}`)} {status === "uploading" && progress + "%"}</Text>
    {status === "uploading" ? <Button variant="outline" onPress={() => job.current?.abort()}>
      <Text>{t("desktop_control.dismiss")}</Text></Button> : <>
      <Button variant="outline" onPress={() => void pick(true)}><Text>{t("desktop_tools.photo")}</Text></Button>
      <Button variant="outline" onPress={() => void pick(false)}><Text>{t("desktop_tools.file")}</Text></Button>
      {asset && <Button onPress={() => void start()}><Text>{t("desktop_tools.confirm_file")}</Text></Button>}
    </>}
  </View>;
}
