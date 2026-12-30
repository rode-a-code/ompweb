"use client";

import { useEffect, useState } from "react";
import { formatBytes } from "@/components/HostResources";
import { useI18n } from "@/lib/i18n";
import { useSessionLoadProgress } from "@/lib/session-load-progress";

/** "Waiting for the server… 3 s", then "Downloading 120 KiB of 540 KiB · 4 s (server work 0.3 s)". */
export function SessionLoadProgressText({ separator = "" }: { separator?: string }) {
  const { t } = useI18n();
  const progress = useSessionLoadProgress();
  const loading = progress !== null;
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (!loading) return;
    const timer = setInterval(() => setNow(performance.now()), 500);
    return () => clearInterval(timer);
  }, [loading]);
  if (!progress) return null;
  const seconds = Math.max(0, Math.floor((now - progress.startedAt) / 1000));
  const { download } = progress;
  if (!download) return <>{separator}{t("chatWindow.loadWaiting", { seconds })}</>;
  const received = formatBytes(download.receivedBytes);
  const size = download.totalBytes === null ? received : t("chatWindow.loadOfTotal", { received, total: formatBytes(download.totalBytes) });
  return (
    <>
      {separator}
      {t("chatWindow.loadDownloading", { size, seconds })}
      {download.serverMs !== null && download.serverMs >= 100 && ` (${t("chatWindow.loadServerWork", { seconds: (download.serverMs / 1000).toFixed(1) })})`}
    </>
  );
}
