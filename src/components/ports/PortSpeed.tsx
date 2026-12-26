import { useI18n } from "@/i18n";
import type { ObservedPortSpeed } from "@/lib/snmp-port-status";
import { formatBandwidthMbps } from "@/lib/utils";

export function PortSpeed({
  capacity,
  observed,
  compact = false,
}: {
  capacity?: string | null;
  observed?: ObservedPortSpeed;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const time = observed && new Date(observed.checkedAt).toLocaleString();

  return (
    <span className="flex flex-col gap-0.5 text-[var(--text-muted)]">
      <span>
        {t("Capacity")} {capacity ?? t("n/a")}
      </span>
      {observed && (
        <span className="text-[var(--text-secondary)]">
          {compact ? t("SNMP") : t("Observed link speed")} {formatBandwidthMbps(observed.mbps)}
          {!compact && (
            <time dateTime={observed.checkedAt} className="block text-[var(--text-muted)]">
              {time}
            </time>
          )}
        </span>
      )}
    </span>
  );
}
