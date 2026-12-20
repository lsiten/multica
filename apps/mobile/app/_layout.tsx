import "../global.css";

import { useEffect, useRef } from "react";
import { AppState, Platform, View, type AppStateStatus } from "react-native";
import { Stack, ThemeProvider, router } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { PortalHost } from "@rn-primitives/portal";
import { api } from "@/data/api";
import { maybeRenewSession } from "@/data/session-renewal";
import { queryClient } from "@/data/query-client";
import { useAuthStore } from "@/data/auth-store";
import { SessionActivityBoundary } from "@/components/auth/session-activity-boundary";
import { LightboxProvider, prewarmHighlighter } from "@/lib/markdown";
import { NAV_THEME } from "@/lib/theme";
import { useColorScheme } from "@/lib/use-color-scheme";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { MobileI18nProvider, useT } from "@/lib/i18n";
import { MobilePushProvider } from "@/data/mobile-push-provider";

// Expo Router shows this instead of the app when any screen throws while
// rendering, so one broken screen no longer closes the app.
export { RootErrorBoundary as ErrorBoundary } from "@/components/root-error-boundary";

// Kick off Shiki highlighter init at module load — fires once per process,
// finishes before the user navigates to any screen with a code block. If
// init fails (engine unavailable) the highlighter falls back to plain
// text; nothing here is allowed to throw.
prewarmHighlighter();

function renewIfSignedIn() {
  if (useAuthStore.getState().user) maybeRenewSession();
}

function AuthInitializer({ children }: { children: React.ReactNode }) {
  const { t } = useT("auth");
  const initialize = useAuthStore((s) => s.initialize);
  const storageError = useAuthStore((s) => s.storageError);
  const loading = useAuthStore((s) => s.isLoading);
  const qc = useQueryClient();
  // Idempotent guard: 401 on multiple in-flight requests would otherwise
  // logout/navigate repeatedly during the same session-expire moment.
  const signingOutRef = useRef(false);

  useEffect(() => {
    // Wire 401 handling onto the shared ApiClient singleton. Must be set
    // before any request fires — initialize() below kicks off the first
    // getMe() call, so do this synchronously first.
    api.setOptions({
      onUnauthorized: () => {
        if (signingOutRef.current) return;
        signingOutRef.current = true;
        void (async () => {
          await useAuthStore.getState().logout();
          const { storageError, user } = useAuthStore.getState();
          if (!storageError && !user) router.replace("/login");
          // Reset on next tick so a fresh session can hit 401 again later
          // without being silently swallowed.
          setTimeout(() => {
            signingOutRef.current = false;
          }, 0);
        })();
      },
    });
    // Launch check for the sliding session (MUL-7436). Runs after the token
    // is restored and the identity probe has settled, so it never races the
    // first getMe(); a no-op when there is no session to extend.
    const unsubscribe = useAuthStore.subscribe((next, previous) => {
      if (previous.user && previous.user.id !== next.user?.id) qc.clear();
    });
    void initialize().then(renewIfSignedIn);
    return unsubscribe;
  }, [initialize, qc]);

  // Foreground transitions are one of the two "someone is using this" signals;
  // SessionActivityBoundary below supplies the other, so an app that stays
  // foregrounded for longer than the check interval still renews. Deliberately
  // not a timer: a backgrounded or untouched app must not keep the session of
  // someone who stopped using it alive.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (status: AppStateStatus) => {
      if (status === "active") renewIfSignedIn();
    });
    return () => sub.remove();
  }, []);

  if (storageError) {
    return (
      <View className="flex-1 items-center justify-center gap-4 bg-background px-6">
        <Text accessibilityRole="alert" className="text-center text-foreground">
          {t(storageError === "read" ? "storage.read_failed" : "storage.clear_failed")}
        </Text>
        <Button
          disabled={loading}
          onPress={() => {
            if (storageError === "clear") void useAuthStore.getState().logout();
            else void initialize().then(renewIfSignedIn);
          }}
        >
          <Text>{t("common:actions.retry")}</Text>
        </Button>
      </View>
    );
  }
  return <>{children}</>;
}

export default function RootLayout() {
  const { colorScheme, isDarkColorScheme } = useColorScheme();
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <MobileI18nProvider>
        <SafeAreaProvider>
          <KeyboardProvider>
            <QueryClientProvider client={queryClient}>
              <ThemeProvider value={NAV_THEME[colorScheme]}>
                <AuthInitializer>
                  <MobilePushProvider>
                  <SessionActivityBoundary>
                    <LightboxProvider>
                      <StatusBar style={isDarkColorScheme ? "light" : "dark"} />
                      <Stack screenOptions={{ headerShown: false, orientation: Platform.OS === "ios" && Platform.isPad ? "all" : "portrait" }}>
                        <Stack.Screen name="index" />
                        <Stack.Screen name="(auth)" />
                        <Stack.Screen name="(app)" />
                      </Stack>
                      <PortalHost />
                    </LightboxProvider>
                  </SessionActivityBoundary>
                  </MobilePushProvider>
                </AuthInitializer>
              </ThemeProvider>
            </QueryClientProvider>
          </KeyboardProvider>
        </SafeAreaProvider>
      </MobileI18nProvider>
    </GestureHandlerRootView>
  );
}
