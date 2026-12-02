import { useEffect, useState } from "react";
import { Outlet } from "react-router-dom";
import { Sidebar } from "./Sidebar";
import { TooltipProvider } from "@/components/ui/Tooltip";
import { CommandPalette } from "@/components/shared/CommandPalette";
import { AuthScreen } from "@/components/shared/AuthScreen";
import { Button } from "@/components/ui/Button";
import { initializeApp, loadAll, logout, useStore } from "@/lib/store";
import { useI18n } from "@/i18n";

export function AppShell() {
  const { t, translationLoadError, dismissTranslationLoadError } = useI18n();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const authReady = useStore((s) => s.authReady);
  const authLoading = useStore((s) => s.authLoading);
  const currentUser = useStore((s) => s.currentUser);
  const loading = useStore((s) => s.loading);
  const loaded = useStore((s) => s.loaded);
  const deviceRefreshFailed = useStore((s) => s.deviceRefreshFailed);
  const noLabAccess = useStore((s) => s.noLabAccess);
  const error = useStore((s) => s.error);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key === "k") {
        event.preventDefault();
        setPaletteOpen((value) => !value);
      }
    }

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!authReady && !authLoading) {
      void initializeApp().catch(() => { /* Auth errors render in the sign-in screen. */ });
    }
  }, [authLoading, authReady]);

  const shellReady = authReady && !!currentUser && !noLabAccess;

  function retryInventory() {
    void loadAll(true).catch(() => { /* The store displays the load error. */ });
  }
  const showLoadingCard =
    !authReady || authLoading || (currentUser != null && !loaded);

  return (
    <TooltipProvider delayDuration={120}>
      <div className="rk-page-ambient flex h-screen overflow-hidden bg-[var(--bg-page)]">
        {shellReady && <Sidebar onOpenSearch={() => setPaletteOpen(true)} />}
        <main className="relative flex flex-1 flex-col overflow-hidden">
          <div className="pointer-events-none absolute inset-0 bg-grid opacity-30" />
          <div className="relative flex flex-1 flex-col overflow-hidden">
            {shellReady && loaded && deviceRefreshFailed && (
              <div role="status" className="flex items-center gap-3 px-4 py-2 text-sm">
                {t("Device saved. Refresh to see the latest data.")}
                <Button size="sm" variant="outline" disabled={loading} onClick={retryInventory}>
                  {t("Refresh")}
                </Button>
              </div>
            )}
            {!authReady || !currentUser ? (
              showLoadingCard ? (
                <CenteredStatus
                  eyebrow={t("Rackpad")}
                  title={authLoading ? t("Signing in…") : t("Starting up…")}
                  body={t("One moment.")}
                />
              ) : (
                <AuthScreen />
              )
            ) : noLabAccess ? (
              <CenteredStatus
                eyebrow={t("Rackpad")}
                title={t("No lab access")}
                body={t("Ask an administrator to grant you access to a lab.")}
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button size="sm" disabled={loading} onClick={retryInventory}>
                      {t("Check access")}
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void logout()}>
                      {t("Sign out")}
                    </Button>
                  </div>
                }
              />
            ) : !loaded ? (
              <CenteredStatus
                eyebrow={t("Rackpad")}
                title={
                  loading ? t("Loading your lab…") : t("Couldn't load data")
                }
                body={
                  loading
                    ? t("Fetching your inventory.")
                    : (error ?? t("Something went wrong. Try again."))
                }
                action={
                  !loading ? (
                    <Button size="sm" onClick={retryInventory}>
                      {t("Retry")}
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <Outlet />
            )}
          </div>
        </main>
      </div>
      {shellReady && (
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
        />
      )}
      {translationLoadError && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-4 right-4 z-50 max-w-sm rounded-[var(--radius-md)] border border-[var(--warning-border)] bg-[var(--color-bg)] p-4 shadow-[var(--shadow-elev)]"
        >
          <div className="text-sm font-semibold text-[var(--color-fg)]">
            {t("Language unavailable")}
          </div>
          <p className="mt-1 text-sm text-[var(--color-fg-subtle)]">
            {t(
              "Rackpad couldn't load the selected language. English is active instead.",
            )}
          </p>
          <div className="mt-3 flex justify-end">
            <Button
              variant="outline"
              size="sm"
              aria-label={t("Dismiss language error")}
              onClick={dismissTranslationLoadError}
            >
              {t("Dismiss")}
            </Button>
          </div>
        </div>
      )}
    </TooltipProvider>
  );
}

function CenteredStatus({
  eyebrow,
  title,
  body,
  action,
}: {
  eyebrow: string;
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-1 items-center justify-center px-6">
      <div className="rk-panel w-full max-w-md rounded-[var(--radius-lg)] p-6 text-center shadow-[var(--shadow-elev)]">
        <div className="rk-kicker">{eyebrow}</div>
        <h2 className="mt-2 text-lg font-semibold tracking-normal text-[var(--text-primary)]">
          {title}
        </h2>
        <p className="mt-2 text-sm text-[var(--text-tertiary)]">{body}</p>
        {action && <div className="mt-4 flex justify-center">{action}</div>}
      </div>
    </div>
  );
}
