/** @jsxImportSource react */
import { useQuery } from "@tanstack/react-query";
import { Brain } from "lucide-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { OpenworkServerClient } from "@/app/lib/openwork-server";
import { t } from "@/i18n";
import { useDesktopFeature } from "../status/use-desktop-feature";

const RECENT_WRITE_MS = 120_000;

function recentlyWritten(value: string | null): boolean {
  if (!value) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && Date.now() - time < RECENT_WRITE_MS;
}

export function MemoryIndicator(props: { client: OpenworkServerClient | null; workspaceId: string }) {
  const enabled = useDesktopFeature("memory");
  const { client, workspaceId } = props;
  const events = useQuery({
    queryKey: ["memory-events", workspaceId],
    enabled: enabled && Boolean(client && workspaceId),
    staleTime: 0,
    refetchInterval: 5_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      if (!client) throw new Error(t("memory.unavailable"));
      return client.listMemoryEvents(workspaceId);
    },
  });
  const lastWriteSeq = events.data?.lastWriteSeq ?? 0;
  const status = useQuery({
    queryKey: ["memory-status", workspaceId, lastWriteSeq],
    enabled: enabled && Boolean(client && workspaceId),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      if (!client) throw new Error(t("memory.unavailable"));
      return client.getMemoryStatus(workspaceId);
    },
  });
  if (!enabled || !status.data) return null;
  const active = recentlyWritten(status.data.lastWriteAt) || recentlyWritten(status.data.lastReadAt);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-memory-indicator
            className="relative inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[12px] text-dls-secondary"
          >
            <Brain className="size-4" strokeWidth={1.5} />
            <span className="max-lg:hidden">{t("memory.indicator_label")}</span>
            <span className="tabular-nums text-dls-secondary">{status.data.topicCount}</span>
            {active ? <span className="size-1.5 rounded-full bg-green-9" data-memory-activity="active" /> : null}
          </span>
        }
      />
      <TooltipContent>
        {status.data.topicCount === 0
          ? t("memory.indicator_empty_tooltip")
          : t("memory.indicator_tooltip", { count: status.data.topicCount })}
      </TooltipContent>
    </Tooltip>
  );
}
