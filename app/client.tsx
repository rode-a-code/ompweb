import { fontsReady } from "./boot";
import { StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { AppErrorBoundary } from "@/components/AppErrorBoundary";
import { AppWorker } from "@/components/AppWorker";
import { AppShell } from "@/components/AppShell";
import { IosFocusZoomGuard } from "@/components/IosFocusZoomGuard";
import { LoginForm } from "@/components/LoginForm";
import { RouteLoadingFallback } from "@/components/RouteLoadingFallback";
import { applyCameraAreaMode } from "@/lib/camera-area-pref";

applyCameraAreaMode();

// createRoot (not hydrateRoot) replaces the static skeleton or sign-in form that app/index.html puts in #root; a
// password typed into the static form carries over.
void fontsReady.then(() => {
  const typedPassword = document.querySelector<HTMLInputElement>("#root #web-password")?.value;
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <AppErrorBoundary>
        <IosFocusZoomGuard />
        <AppWorker />
        {location.pathname === "/login" ? (
          <LoginForm initialPassword={typedPassword} />
        ) : (
          <Suspense fallback={<RouteLoadingFallback />}>
            <AppShell appName={document.title} />
          </Suspense>
        )}
      </AppErrorBoundary>
    </StrictMode>,
  );
});
