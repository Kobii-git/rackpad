import { useEffect, useState, type ReactNode } from "react";
import { useI18n } from "@/i18n";
import { api, type DockerStackMember } from "@/lib/api";
import { useStore } from "@/lib/store";
import type { Device } from "@/lib/types";

type MembersByDevice = ReadonlyMap<string, DockerStackMember>;
const EMPTY_MEMBERS: MembersByDevice = new Map();

export function useDockerStackMembers(): MembersByDevice {
  const labId = useStore((state) => state.lab.id);
  const [result, setResult] = useState<{ labId: string; members: MembersByDevice }>();

  useEffect(() => {
    const controller = new AbortController();
    api.getDockerStackMembers(labId, controller.signal).then(
      (rows) => {
        if (!controller.signal.aborted) {
          setResult({ labId, members: new Map(rows.map((row) => [row.deviceId, row])) });
        }
      },
      () => {
        if (!controller.signal.aborted) setResult({ labId, members: EMPTY_MEMBERS });
      },
    );
    return () => controller.abort();
  }, [labId]);

  return result?.labId === labId ? result.members : EMPTY_MEMBERS;
}

export function ComputeGuestGroups({ guests, members, renderGuest }: {
  guests: readonly Device[];
  members: MembersByDevice;
  renderGuest: (guest: Device) => ReactNode;
}) {
  const { t } = useI18n();
  const groups = new Map<string, { stack: DockerStackMember; guests: Device[] }>();
  const ungrouped: Device[] = [];
  for (const guest of guests) {
    const stack = members.get(guest.id);
    if (!stack) {
      ungrouped.push(guest);
      continue;
    }
    const key = JSON.stringify([stack.sourceId, stack.kind, stack.name]);
    const group = groups.get(key);
    if (group) group.guests.push(guest);
    else groups.set(key, { stack, guests: [guest] });
  }

  return (
    <div className="grid gap-2">
      {[...groups.entries()]
        .sort(([, left], [, right]) =>
          left.stack.name.localeCompare(right.stack.name) ||
          left.stack.sourceName.localeCompare(right.stack.sourceName))
        .map(([key, group]) => (
          <section
            key={key}
            aria-label={group.stack.name}
            className="grid gap-2 rounded-[var(--radius-md)] border border-[var(--border-default)] p-2"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 px-1">
              <h4 className="min-w-0 break-words text-sm font-medium">{group.stack.name}</h4>
              <div className="min-w-0 break-words text-xs text-[var(--text-secondary)]">
                {group.stack.kind === "compose" ? t("Docker Compose") : t("Docker Swarm")} · {group.stack.sourceName}
              </div>
            </div>
            {group.guests.map(renderGuest)}
          </section>
        ))}
      {ungrouped.map(renderGuest)}
    </div>
  );
}
