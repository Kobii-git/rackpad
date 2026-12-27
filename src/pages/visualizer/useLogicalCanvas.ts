import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { ownerKey, type CanvasData, type LogicalNode, type Point } from "./logical-model";

// Poll only while the live overlay is visible. A pre-drag response must never
// replace a newer local move or the expected coordinates captured at drag start.
export function useLogicalCanvas(labId: string, live: boolean) {
  const [data, setData] = useState<CanvasData>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<"read" | "write" | "conflict">();
  const busy = useRef(false);
  const gesture = useRef<LogicalNode | null>(null);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    if (busy.current || gesture.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const snapshot = await api.getLogicalCanvas(labId, controller.signal);
      if (!controller.signal.aborted) {
        setData(snapshot);
        setFailure(undefined);
      }
    } catch {
      if (!controller.signal.aborted) setFailure("read");
    }
  }, [labId]);

  useEffect(() => {
    void refresh();
    return () => request.current?.abort();
  }, [refresh]);
  useEffect(() => {
    if (!live || failure) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [failure, live, refresh]);

  const move = useCallback(async (node: LogicalNode, next: Point | null) => {
    if (busy.current) return;
    const { id, kind } = node;
    const position = next && { x: Math.round(next.x), y: Math.round(next.y) };
    request.current?.abort();
    busy.current = true;
    setSaving(true);
    try {
      await api.moveLogicalNode(labId, { id, kind, position, expected: node.position ?? null });
      setData(previous => {
        if (!previous) return previous;
        const positions = previous.positions.filter(p => ownerKey(p) !== node.key);
        if (position) positions.push({ id, kind, ...position });
        return { ...previous, positions };
      });
      setFailure(undefined);
    } catch (error) {
      setFailure(error instanceof ApiError && error.status === 409 ? "conflict" : "write");
    } finally {
      setSaving(false);
      busy.current = false;
    }
  }, [labId]);

  return { data, refresh, move, saving, failure, gesture, request };
}
