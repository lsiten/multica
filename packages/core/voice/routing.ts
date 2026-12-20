"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { z } from "zod";
import { defaultStorage } from "../platform/storage";
export * from "./destination";

interface RoutingPreferences {
  order: Record<string, readonly string[]>;
  setOrder: (key: string, values: readonly string[]) => void;
}

const orders = z.record(z.string(), z.array(z.string().min(1)));
export const useVoiceRouting = create<RoutingPreferences>()(
  persist(
    (set) => ({
      order: {},
      setOrder: (key, values) =>
        set((state) => ({
          order: { ...state.order, [key]: Array.from(new Set(values.filter(Boolean))) },
        })),
    }),
    {
      name: "multica_voice_hosts",
      storage: createJSONStorage(() => defaultStorage),
      partialize: ({ order }) => ({ order }),
      merge: (persisted, current) => {
        const result = z.object({ order: orders }).safeParse(persisted);
        return result.success ? { ...current, order: result.data.order } : current;
      },
    },
  ),
);
