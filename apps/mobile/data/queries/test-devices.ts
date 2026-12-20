import { queryOptions } from "@tanstack/react-query";
import { api } from "@/data/api";

export const deviceKey = (ws: string) => ["test-devices", ws] as const;
export const deviceOptions = (ws: string) =>
  queryOptions({
    queryKey: deviceKey(ws),
    queryFn: ({ signal }) => api.testDevices(ws, signal),
    enabled: !!ws,
    retry: false,
    refetchInterval: 15000,
  });
