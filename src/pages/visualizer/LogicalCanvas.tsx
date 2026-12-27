import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Background, Handle, Position, ReactFlow, useReactFlow,
  type Edge, type Node, type NodeProps, type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  AlertTriangle, Box, Boxes, Cable, ChevronDown, ChevronRight, Container, Cpu,
  Database, ExternalLink, FileText, HardDrive, Maximize2, Minus, Monitor,
  Network, PanelLeft, Pin, Plus, Radio, RefreshCw, Router, Search, Server,
  Shield, SquareDashed, Wifi, X, type LucideIcon,
} from "lucide-react";
import { useI18n } from "@/i18n";
import type { TranslationKey } from "@/i18n/translations";
import { Button } from "@/components/ui/Button";
import { StatusDot } from "@/components/shared/StatusDot";
import { canEditInventory, useStore } from "@/lib/store";
import { statusLabel } from "@/lib/utils";
import {
  categories, logicalGraph, nodeSize, projectCanvas, type CanvasData, type Category,
  type Filters, type GroupBy, type LogicalGraph, type LogicalGroup, type LogicalLink,
  type LogicalNode, type Point,
} from "./logical-model";
import { useLogicalCanvas } from "./useLogicalCanvas";
import { TopologyDialog } from "./TopologyDialog";

type Translate = (key: TranslationKey) => string;
const kinds: Record<Category, [LucideIcon, TranslationKey | null, string]> = {
  router: [Router, "Router", "accent-primary"],
  firewall: [Shield, "Firewall", "accent-primary"],
  switch: [Network, "Switch", "accent-primary"],
  ap: [Radio, "Access point", "accent-primary"],
  vlan: [Cable, "VLAN", "accent-secondary"],
  ssid: [Wifi, "SSID", "accent-secondary"],
  server: [Server, "Server", "accent-primary"],
  storage: [Database, "Storage", "accent-primary"],
  vm: [Monitor, null, "accent-secondary"],
  lxc: [Box, null, "warning"],
  docker: [Boxes, null, "accent-secondary"],
  container: [Container, "Container", "text-secondary"],
  endpoint: [HardDrive, "Endpoint", "text-secondary"],
  iot: [Cpu, null, "text-secondary"],
  other: [SquareDashed, "Other", "text-secondary"],
};
const badges: Partial<Record<Category, string>> = { vm: "VM", lxc: "LXC", docker: "Docker", iot: "IoT" };
const linkLabels: Record<LogicalLink["type"], TranslationKey> = {
  cable: "Cable", host: "Host", wifi: "WiFi", vlan: "VLAN", ssid: "SSID", inferred: "Inferred",
};
const fitOptions = { padding: 0.16, minZoom: 0.08, maxZoom: 1 };
const initial: Filters = { by: "host", collapsed: new Set(), hidden: new Set(), search: "", inferred: false };
const control = "rk-control h-8 px-2 text-xs";
const iconButton = "grid size-8 shrink-0 place-items-center rounded hover:bg-[var(--surface-hover)] focus-visible:outline-2";

function kindName(category: Category, t: Translate) {
  const key = kinds[category][1];
  return key ? t(key) : badges[category]!;
}

function attention(n: LogicalNode) {
  const status = n.health?.status ?? n.device?.status;
  return status === "offline" || status === "warning" || !!n.health?.failing;
}

function summary(group: LogicalGroup, graph: LogicalGraph, t: Translate) {
  const counts = new Map<Category, number>();
  for (const member of group.members) {
    const kind = graph.nodes.get(member)!.category;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return categories.filter(c => counts.has(c)).map(c => counts.get(c) + " " + kindName(c, t)).join(" · ");
}

function toggle<T>(previous: Set<T>, key: T) {
  const result = new Set(previous);
  if (!result.delete(key)) result.add(key);
  return result;
}

type CanvasNode = Node<{
  item: LogicalNode;
  active: boolean;
  live: boolean;
  detail?: string;
  select: (key: string) => void;
  move?: (n: LogicalNode, point: Point) => void;
}, "logical">;

function Card({ data, positionAbsoluteX, positionAbsoluteY }: NodeProps<CanvasNode>) {
  const { t } = useI18n();
  const { item, live, detail, active, select, move } = data;
  const { fitView } = useReactFlow();
  const [Icon, , tone] = kinds[item.category];
  const status = item.health?.status ?? item.device?.status;
  const warn = live && attention(item);
  return (
    <>
      <Handle type="target" position={Position.Left} style={{ opacity: 0 }} />
      <button
        type="button"
        className="flex size-full flex-col justify-between gap-1 rounded-lg border bg-[var(--surface-2)] px-3 py-2 text-start shadow-sm hover:bg-[var(--surface-3)] focus-visible:outline-2 focus-visible:outline-[var(--accent-secondary)]"
        style={{
          borderColor: active ? "var(--accent-secondary)" : warn ? "var(--warning)" : "var(--border-strong)",
          borderInlineStart: "4px solid var(--" + tone + ")",
          cursor: move ? "grab" : "pointer",
        }}
        aria-label={item.name + " · " + kindName(item.category, t) +
          (live && status ? " · " + t(statusLabel[status] as TranslationKey) : "") +
          (warn ? " · " + t("Needs attention") : "")}
        aria-pressed={active}
        title={[item.name, detail].filter(Boolean).join(" · ")}
        onClick={() => select(item.key)}
        onFocus={event => {
          if (event.currentTarget.matches(":focus-visible")) {
            void fitView({ ...fitOptions, nodes: [{ id: item.key }] });
          }
        }}
        onKeyDown={event => {
          if (!move || !event.altKey) return;
          const offsets: Record<string, [number, number]> = {
            ArrowUp: [0, -20], ArrowDown: [0, 20], ArrowLeft: [-20, 0], ArrowRight: [20, 0],
          };
          const offset = offsets[event.key];
          if (!offset) return;
          event.preventDefault();
          event.stopPropagation();
          move(item, { x: positionAbsoluteX + offset[0], y: positionAbsoluteY + offset[1] });
        }}
      >
        <span className="flex w-full items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
          <Icon size={14} style={{ color: "var(--" + tone + ")" }} />
          <span className="min-w-0 flex-1 truncate font-medium">{kindName(item.category, t)}</span>
          {item.position && <Pin size={12} aria-label={t("Pinned")} />}
          {warn && <AlertTriangle size={14} aria-label={t("Needs attention")} className="text-[var(--warning)]" />}
          {live && status && <StatusDot status={status} />}
        </span>
        <b className="w-full truncate text-sm font-semibold text-[var(--text-primary)]" dir="auto">{item.name}</b>
        <span className="w-full truncate text-[11px] text-[var(--text-secondary)]" dir="auto">
          {detail || item.device?.managementIp || (live && status ? t(statusLabel[status] as TranslationKey) : null)}
        </span>
      </button>
      <Handle type="source" position={Position.Right} style={{ opacity: 0 }} />
    </>
  );
}

const nodeTypes = { logical: Card };
function makeEdge(link: LogicalLink, t: Translate, selected?: string): Edge {
  const inferred = link.type === "inferred";
  const active = selected === link.source || selected === link.target;
  const stroke = inferred ? "var(--warning)" : link.type === "cable" ? "var(--accent-primary)" :
    link.type === "host" ? "var(--text-tertiary)" : "var(--accent-secondary)";
  return {
    id: JSON.stringify([link.type, link.source, link.target]),
    source: link.source, target: link.target,
    label: inferred || active ? t(linkLabels[link.type]) : undefined,
    labelStyle: { fill: "var(--text-primary)", fontSize: 11 },
    labelBgStyle: { fill: "var(--surface-3)" },
    style: { stroke, strokeWidth: active ? 2.6 : 1.6, strokeDasharray: inferred ? "6 5" : undefined,
      opacity: active ? 1 : selected ? 0.18 : 0.74 },
  };
}

function CanvasFilters({ graph, filters, change }: {
  graph: LogicalGraph; filters: Filters; change: (next: Filters) => void;
}) {
  const { t } = useI18n();
  const { by, collapsed, focus, hidden } = filters;
  const groups = [...graph.groups[by].values()].sort((a, b) => a.name.localeCompare(b.name));
  const counts = new Map<Category | "unmanaged", number>();
  for (const item of graph.nodes.values()) {
    counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
    if ((item.health?.status ?? item.device?.status) === "unmanaged") {
      counts.set("unmanaged", (counts.get("unmanaged") ?? 0) + 1);
    }
  }
  return (
    <aside className="absolute inset-y-0 start-0 z-20 w-60 overflow-auto border-e border-[var(--border-default)] bg-[var(--surface-2)] p-3 shadow-md md:static md:shrink-0 md:shadow-none" aria-label={t("Filters")}>
      <div className="mb-2 flex items-center justify-between">
        <label className="rk-kicker" htmlFor="logical-group">{t("Group by")}</label>
        <Button size="sm" variant="link" onClick={() => change(initial)}>{t("Reset")}</Button>
      </div>
      <select id="logical-group" value={by} className={control + " w-full"}
        onChange={e => change({ ...filters, by: e.target.value as GroupBy, focus: undefined, collapsed: new Set() })}>
        <option value="host">{t("Host")}</option>
        <option value="room">{t("Room")}</option>
        <option value="rack">{t("Rack")}</option>
        <option value="vlan">{t("VLAN")}</option>
        <option value="ssid">{t("SSID")}</option>
      </select>
      <div className="my-2 max-h-[36vh] overflow-auto">
        <button type="button" className="w-full rounded px-2 py-1.5 text-start font-medium hover:bg-[var(--surface-hover)] aria-pressed:bg-[var(--surface-3)]"
          aria-pressed={!focus} onClick={() => change({ ...filters, focus: undefined })}>{t("All")}</button>
        {groups.map(g => {
          const folded = collapsed.has(g.key);
          const label = by === "host" ? summary(g, graph, t) : undefined;
          return (
            <div key={g.key} className="flex items-center gap-1 border-b border-[var(--border-subtle)] py-0.5">
              <button type="button" className={iconButton} aria-expanded={!folded}
                aria-label={(folded ? t("Expand group") : t("Collapse group")) + " " + g.name}
                onClick={() => change({ ...filters, collapsed: toggle(collapsed, g.key) })}>
                {folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
              </button>
              <button type="button" aria-pressed={focus === g.key}
                className="min-w-0 flex-1 rounded px-1 py-1.5 text-start hover:bg-[var(--surface-hover)] aria-pressed:bg-[var(--surface-3)]"
                onClick={() => change({ ...filters, focus: focus === g.key ? undefined : g.key,
                  collapsed: folded ? toggle(collapsed, g.key) : collapsed })}>
                <span className="flex justify-between gap-2">
                  <b className="truncate font-medium" dir="auto">{g.name}</b>
                  <span className="font-mono text-[var(--accent-secondary)]">{g.members.size}</span>
                </span>
                {label && <span className="block text-[11px] text-[var(--text-secondary)]">{label}</span>}
              </button>
            </div>
          );
        })}
      </div>
      <fieldset>
        <legend className="rk-kicker mb-2">{t("Device types")}</legend>
        {[...categories, "unmanaged" as const].map(kind => counts.has(kind) && (
          <label key={kind} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1.5 hover:bg-[var(--surface-hover)]">
            <input type="checkbox" checked={!hidden.has(kind)}
              onChange={() => change({ ...filters, hidden: toggle(hidden, kind) })} />
            <span className="grow">{kind === "unmanaged" ? t("Unmanaged") : kindName(kind, t)}</span>
            <span className="font-mono text-[var(--text-secondary)]">{counts.get(kind)}</span>
          </label>
        ))}
      </fieldset>
    </aside>
  );
}

function Inspector({ item, data, graph, links, select, reset }: {
  item: LogicalNode; data: CanvasData; graph: LogicalGraph; links: LogicalLink[];
  select: (key?: string) => void; reset?: () => void;
}) {
  const { t } = useI18n();
  const pages = useStore(s => s.documentationPages);
  const ids = new Set(data.documentationLinks.filter(l => l.deviceId === item.id).map(l => l.documentationPageId));
  const docs = pages.filter(p => p.labId === item.device?.labId && ids.has(p.id));
  const status = item.health?.status ?? item.device?.status;
  const health = item.health;
  const id = encodeURIComponent(item.id);
  const href = item.kind === "device" ? "/devices/" + id : item.kind === "vlan" ? "/networks?vlanId=" + id : "/wifi";
  return (
    <aside aria-label={item.name} className="absolute end-3 top-3 z-10 max-h-[calc(100%-1.5rem)] w-[min(18rem,calc(100%-1.5rem))] space-y-3 overflow-auto rounded-lg border border-[var(--border-default)] bg-[var(--surface-2)] p-4 shadow-lg">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="rk-kicker">{kindName(item.category, t)}</div>
          <h2 className="break-words text-base font-semibold" dir="auto">{item.name}</h2>
          {item.device?.managementIp && <div className="font-mono">{item.device.managementIp}</div>}
        </div>
        <button className={iconButton} onClick={() => select()} aria-label={t("Close")}><X size={16} /></button>
      </div>
      {status && <div className="space-y-1.5 rounded bg-[var(--surface-3)] p-2.5">
        <div className="flex items-center gap-2"><StatusDot status={status} />{t(statusLabel[status] as TranslationKey)}</div>
        {attention(item) && <div className="flex items-center gap-1 font-medium text-[var(--warning)]"><AlertTriangle size={14} />{t("Needs attention")}</div>}
        {health && health.monitors > 0 && (
          <div className="text-[var(--text-secondary)]">
            {t("Monitoring")} · {t("Online")} {health.passing} · {t("Offline")} {health.failing} · {t("Unknown")} {health.monitors - health.passing - health.failing}
          </div>
        )}
      </div>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" asChild>
          <Link to={href}><ExternalLink />{item.device ? t("Open device") : t("Open")}</Link>
        </Button>
        {item.position && reset && <Button size="sm" variant="outline" onClick={reset}>{t("Reset position")}</Button>}
      </div>
      {item.device && <div className="space-y-1.5">
        <h3 className="rk-kicker">{t("Linked documentation")}</h3>
        {docs.length ? docs.map(p => (
          <Link key={p.id} to={"/documentation?pageId=" + encodeURIComponent(p.id)}
            className="flex items-center gap-1 break-words text-[var(--accent-secondary)] hover:underline">
            <FileText size={14} className="shrink-0" />{p.title}
          </Link>
        )) : <div className="text-[var(--text-secondary)]">{t("No linked documentation yet.")}</div>}
      </div>}
      <div className="space-y-1">
        <h3 className="rk-kicker">{t("Visible links")} · {links.length}</h3>
        {links.map(l => {
          const other = graph.nodes.get(l.source === item.key ? l.target : l.source)!;
          return (
            <button key={JSON.stringify([l.type, l.source, l.target])} type="button" onClick={() => select(other.key)}
              className="block w-full rounded border border-[var(--border-subtle)] p-2 text-start hover:bg-[var(--surface-hover)]">
              <span className="block font-medium" dir="auto">{other.name}</span>
              <span className={l.type === "inferred" ? "text-[var(--warning)]" : "text-[var(--text-secondary)]"}>
                {t(linkLabels[l.type])}{l.evidence && " · " + l.evidence}
              </span>
            </button>
          );
        })}
      </div>
    </aside>
  );
}

export default function LogicalCanvas() {
  const { t } = useI18n();
  const inventory = useStore(s => s);
  const [live, setLive] = useState(true);
  const [review, setReview] = useState(false);
  const [filters, change] = useState(initial);
  const [showPanel, setShowPanel] = useState(() => window.matchMedia("(min-width: 768px)").matches);
  const [active, select] = useState<string>();
  const [drag, setDrag] = useState<{ key: string; point: Point }>();
  const [flow, setFlow] = useState<ReactFlowInstance<CanvasNode, Edge>>();
  const { data, refresh, move, saving, failure, gesture, request } = useLogicalCanvas(inventory.lab.id, live);
  const writable = canEditInventory(inventory.currentUser, inventory.lab.id);
  const editable = writable && !saving && !failure;
  const graph = useMemo(() => data && logicalGraph(inventory, data), [inventory, data]);
  const view = useMemo(() => graph && projectCanvas(graph, filters), [graph, filters]);
  const selected = view?.nodes.find(n => n.node.key === active)?.node;
  const nodes = useMemo<CanvasNode[]>(() => !graph || !view ? [] : view.nodes.map(({ node, group, point }) => {
    const host = graph.groups.host.get(node.key);
    return {
      id: node.key, type: "logical", ...nodeSize,
      position: drag?.key === node.key ? drag.point : point,
      data: {
        item: node, active: node.key === active, live, select,
        move: editable ? move : undefined,
        detail: host ? summary(host, graph, t) : group && group.anchor !== node.key ? group.name : undefined,
      },
    };
  }), [active, drag, editable, graph, live, move, t, view]);
  const edges = useMemo(() => view?.links.map(link => makeEdge(link, t, selected?.key)) ?? [],
    [view, t, selected?.key]);

  useEffect(() => {
    if (!flow) return;
    const frame = requestAnimationFrame(() => void flow.fitView(fitOptions));
    return () => cancelAnimationFrame(frame);
  }, [flow, filters]);

  return (
    <section className="flex h-[calc(100dvh-7.5rem)] min-h-[32rem] flex-col bg-[var(--surface-1)] text-xs text-[var(--text-primary)]"
      aria-label={t("Logical canvas")} onKeyDown={e => { if (e.key === "Escape") select(undefined); }}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-[var(--border-default)] px-3 py-2">
        <button type="button" className={iconButton} aria-label={t("Filters")} aria-expanded={showPanel}
          onClick={() => setShowPanel(value => !value)}><PanelLeft size={17} /></button>
        <label className="relative min-w-32 max-w-xs flex-1">
          <Search size={14} className="absolute start-2.5 top-2.5 text-[var(--text-secondary)]" />
          <input type="search" className={control + " w-full ps-8"} value={filters.search}
            placeholder={t("Search")} aria-label={t("Search")}
            onChange={e => change({ ...filters, search: e.target.value })} />
        </label>
        <span className="font-mono text-[var(--text-secondary)]" aria-live="polite">{nodes.length} / {graph?.nodes.size ?? 0}</span>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={live} onChange={() => { if (!live) void refresh(); setLive(!live); }} />
          {t("Live status")}
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={filters.inferred} onChange={() => change({ ...filters, inferred: !filters.inferred })} />
          <span className="w-5 border-t-2 border-dashed border-[var(--warning)]" />{t("Inferred links")}
        </label>
        <Button variant="outline" size="sm" disabled={saving} onClick={() => setReview(true)}>
          <Cable />{t("Review links")}
        </Button>
        <button type="button" disabled={saving} className={iconButton + " ms-auto"} aria-label={t("Refresh")} onClick={() => void refresh()}>
          <RefreshCw size={15} />
        </button>
        {saving && <span role="status">{t("Saving...")}</span>}
      </div>
      {review && <TopologyDialog close={() => { setReview(false); void refresh(); }} />}
      {failure && <div role="alert" className="flex items-center gap-3 bg-[var(--danger-soft)] px-4 py-2">
        {failure === "read" ? t("Unavailable") : failure === "conflict" ? t("Position changed. Refresh and try again.") : t("Could not save position.")}
        <Button variant="outline" size="sm" onClick={() => void refresh()}>{t("Refresh")}</Button>
      </div>}
      {inventory.loaded && data && graph && view ? (
        <div className="relative flex min-h-0 flex-1">
          {showPanel && <CanvasFilters graph={graph} filters={filters} change={change} />}
          <div className="relative min-w-0 flex-1">
            {nodes.length ? (
              <ReactFlow<CanvasNode, Edge>
                nodes={nodes} edges={edges} nodeTypes={nodeTypes}
                onInit={setFlow} onPaneClick={() => select(undefined)}
                nodesDraggable={editable} nodesFocusable={false} nodesConnectable={false}
                edgesFocusable={false} elementsSelectable={false}
                deleteKeyCode={null} minZoom={0.05} maxZoom={2}
                fitView fitViewOptions={fitOptions}
                onNodeDragStart={(_, node) => {
                  request.current?.abort();
                  gesture.current = node.data.item;
                }}
                onNodeDrag={(_, node) => setDrag({ key: node.id, point: node.position })}
                onNodeDragStop={async (_, node) => {
                  const item = gesture.current;
                  gesture.current = null;
                  if (item) await move(item, node.position);
                  setDrag(undefined);
                }}
                proOptions={{ hideAttribution: true }}
              >
                <Background color="var(--bg-grid)" gap={24} size={1.3} />
              </ReactFlow>
            ) : (
              <div className="grid h-full place-content-center gap-2 text-center">
                {t("No results")}
                <Button size="sm" variant="secondary" onClick={() => change(initial)}>{t("Reset")}</Button>
              </div>
            )}
            {!!nodes.length && <div className="absolute bottom-3 start-3 z-10 flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-2)] p-1 shadow-md">
              <button className={iconButton} aria-label={t("Zoom out")} onClick={() => void flow?.zoomOut()}><Minus size={16} /></button>
              <button className={iconButton} aria-label={t("Zoom in")} onClick={() => void flow?.zoomIn()}><Plus size={16} /></button>
              <button className={iconButton} aria-label={t("Fit")} onClick={() => void flow?.fitView(fitOptions)}><Maximize2 size={15} /></button>
              {writable && <span className="hidden max-w-64 px-2 text-[11px] text-[var(--text-secondary)] lg:block">{t("Drag nodes or use Alt + arrow keys to pin positions.")}</span>}
            </div>}
            {selected && <Inspector item={selected} data={data} graph={graph}
              links={view.links.filter(l => l.source === active || l.target === active)}
              select={key => {
                select(key);
                if (key) void flow?.fitView({ ...fitOptions, nodes: [{ id: key }] });
              }}
              reset={editable ? () => void move(selected, null) : undefined}
            />}
          </div>
        </div>
      ) : !failure && <div className="m-auto" role="status">{t("Loading...")}</div>}
    </section>
  );
}
