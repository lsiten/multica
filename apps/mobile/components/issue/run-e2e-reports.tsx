import { useState } from "react";
import { Image, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { redactSecrets } from "@multica/core/security/redact-secrets";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { api } from "@/data/api";
import { useT } from "@/lib/i18n";

export function RunE2EReports({ workspaceId, taskId }: { readonly workspaceId: string; readonly taskId: string }) {
  const { t, i18n } = useT("issues");
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const key = ["workspaces", workspaceId, "tasks", taskId, "e2e-reports"];
  const list = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.listE2EReports(workspaceId, taskId, signal),
    enabled: open,
    retry: false,
  });
  const report = useQuery({
    queryKey: [...key, selected],
    queryFn: ({ signal }) => selected ? api.getE2EReport(workspaceId, taskId, selected, signal) : null,
    enabled: open && selected !== null,
    retry: false,
    gcTime: 0,
  });
  const formatter = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: "medium", timeStyle: "short" });
  return <View className="gap-2">
    <Button variant="outline" size="sm" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)}>
      <Text>{t("runs.e2e_reports.title")}</Text>
    </Button>
    {open && <>
      {list.isPending && <Text>{t("runs.transcript.loading")}</Text>}
      {list.isError && <Text accessibilityRole="alert">{t("runs.transcript.load_error")}</Text>}
      {list.data?.length === 0 && <Text className="text-muted-foreground">{t("runs.e2e_reports.empty")}</Text>}
      {list.data?.map((item) => <View key={item.id} className="gap-2 rounded-md border border-border p-2">
        <Button variant="ghost" size="sm" accessibilityState={{ expanded: selected === item.id }} onPress={() => setSelected(selected === item.id ? null : item.id)}>
          <Text>{t(`runs.e2e_reports.${item.status}`)} · {formatter.format(new Date(item.created_at))}</Text>
        </Button>
        {selected === item.id && <>
          {item.error && <Text selectable className="text-destructive">{redactSecrets(item.error)}</Text>}
          {report.isPending && <Text>{t("runs.transcript.loading")}</Text>}
          {report.isError && <Text accessibilityRole="alert">{t("runs.transcript.load_error")}</Text>}
          {report.data?.result.steps?.map((step, index) => <Text key={index} className={step.status === "failed" ? "text-destructive" : "text-muted-foreground"}>
            {index + 1}. {t(`runs.e2e_reports.step_kind.${step.kind}`)}{step.target && ` · ${step.target}`} · {t(`runs.e2e_reports.${step.status}`)}
            {step.status !== "skipped" && ` · ${new Intl.NumberFormat(i18n.resolvedLanguage, { style: "unit", unit: "second", maximumFractionDigits: 2 }).format(step.duration_ms / 1000)}`}
          </Text>)}
          {report.data?.result.output && <Text selectable className="font-mono text-xs">{redactSecrets(report.data.result.output).slice(0, 8_000)}</Text>}
          {report.data?.result.screenshot && <Image
            accessibilityLabel={t("runs.e2e_reports.screenshot")} className="aspect-video w-full rounded-md bg-muted"
            resizeMode="contain" source={{ uri: `data:image/png;base64,${report.data.result.screenshot}` }}
          />}
        </>}
      </View>)}
    </>}
  </View>;
}
