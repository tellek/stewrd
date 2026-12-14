import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import type { PluginManifest } from "../../shared/plugin-api.d.ts";
import type { NamedPalette, Palette, StatusColor } from "../../shared/palette";
import { premadePalettes } from "../../shared/palette";
import type { CategoryDef } from "../../shared/category";
import { DEFAULT_CATEGORIES, LAYOUTS_CATEGORY_ID, OTHER_CATEGORY_ID } from "../../shared/category";
import {
  loadHostSettings,
  saveHostSettings,
  type AiProvider,
  type SavedLayout,
  type TaskbarBadgeThreshold,
} from "./hostSettings";
import { listCategoryIcons, type CategoryIconFile } from "../api/categoryIcons";
import { DEFAULT_AI_PROVIDER, normalizeAiProvider, type AiEffort, type AiTier, type AiTierOverrides } from "../api/aiProviders";
import type { SidebarItem } from "../../shared/plugin-api.d.ts";
import {
  closeLeafInTree,
  countLeaves,
  createLeaf,
  findLeaf,
  findLeafForPlugin,
  firstLeafId,
  resizeSplitInTree,
  resolveZoomsInTree,
  setZoomInTree,
  setPluginInTree,
  splitLeafInTree,
  type PaneEdge,
  type PaneNode,
} from "./paneTree";

// Stable empty-array reference for the common case (a plugin with no
// registered sidebar items) - a fresh `[]` literal returned from a selector
// on every read would break zustand/useSyncExternalStore's reference-equality
// snapshot check.
const EMPTY_SIDEBAR_ITEMS: SidebarItem[] = [];

export interface PluginSidebarEntry {
  manifest: PluginManifest;
  status: StatusColor;
  statusTooltip?: string;
  /** Discovery directory name - needed to fetch the plugin's icon.png. */
  dir: string;
  /** Resolved category (settings.json, falling back to plugin.json) - see
   * pluginDiscovery.ts's PluginDiscoveryEntry. Used by Sidebar.tsx grouping. */
  category: string;
}

export interface StatusLogEntry {
  id: number;
  timestamp: number;
  level: StatusColor;
  message: string;
  pluginId?: string;
}

export interface ModalRequest {
  id: number;
  kind: "error" | "info" | "question" | "confirm" | "prompt";
  title: string;
  message: string;
  buttons?: string[];
  confirmLabel?: string;
  cancelLabel?: string;
  /** "prompt" only - see host/api/modals.ts's promptModal. */
  maxLength?: number;
  initialValue?: string;
}

export interface ToastEntry {
  id: number;
  title?: string;
  message: string;
  kind: StatusColor;
  durationMs: number;
}

const MAX_LOG_ENTRIES = 500; // bounded ring buffer - logging is also persisted
// to a rolling app-data file separately; this is just the in-memory
// scrollback for StatusBar.

let nextLogId = 1;
let statusLogHydrated = false;

interface DiskLogLine {
  ts: number;
  level: StatusColor;
  pluginId: string | null;
  message: string;
}

function logEntryKey(entry: Pick<StatusLogEntry, "timestamp" | "level" | "pluginId" | "message">): string {
  return `${entry.timestamp}|${entry.level}|${entry.pluginId ?? ""}|${entry.message}`;
}

/** Parses one on-disk/`log-line` JSON line into a StatusLogEntry, mapping the
 * disk shape (`ts`) onto the store shape (`timestamp`, fresh `id`). Returns
 * null for a malformed line rather than throwing, so one bad line (e.g. a
 * panic message with unusual characters slipping past serde_json) never
 * aborts the whole hydration/listener. */
function parseDiskLogLine(line: string): StatusLogEntry | null {
  try {
    const parsed = JSON.parse(line) as Partial<DiskLogLine>;
    if (typeof parsed.ts !== "number" || typeof parsed.level !== "string" || typeof parsed.message !== "string") {
      return null;
    }
    return {
      id: nextLogId++,
      timestamp: parsed.ts,
      level: parsed.level as StatusColor,
      message: parsed.message,
      pluginId: parsed.pluginId ?? undefined,
    };
  } catch {
    return null;
  }
}

interface AppState {
  plugins: Record<string, PluginSidebarEntry>;
  /** Session-only pane layout (not persisted) - see paneTree.ts. Replaces the
   * old single-tool `activePluginId` concept. */
  paneTree: PaneNode;
  /** Id of the pane last clicked/focused - a sidebar click/center-drop
   * targets this pane, and it renders an accent-color outline. */
  activePaneId: string;
  /** Named, explicitly-saved pane arrangements - persisted via hostSettings.
   * Surfaced as the sidebar's Layouts section once non-empty or once more
   * than one pane is currently open. */
  layouts: SavedLayout[];
  /** Last-used zoom factor per plugin id - persisted; the fallback for panes
   * with no zoom of their own. */
  pluginZoom: Record<string, number>;
  /** Zooms pane `paneId` (clamped to ZOOM_MIN..ZOOM_MAX) and records it as
   * its plugin's last-used zoom. No-op for an empty pane. */
  setPaneZoom(paneId: string, zoom: number): void;
  /** Plugin id currently being dragged from the sidebar, if any - set on
   * dragstart/cleared on dragend by SidebarPluginItem.tsx. dataTransfer's
   * payload can't be read during a dragover (only on drop), so pane drop
   * zones read this instead to know, while hovering, whether the dragged
   * plugin already occupies a different pane (v1's one-pane-per-plugin
   * rule) and should show a rejected/no-op cursor rather than a split
   * preview that will do nothing on drop. */
  draggingPluginId: string | null;
  statusLog: StatusLogEntry[];
  categoriesExpanded: Record<string, boolean>;
  categories: CategoryDef[];
  categoryIconFiles: CategoryIconFile[];
  /** Plugin ids in sidebar display order (within their resolved category) -
   * persisted via hostSettings. Ids not present here sort after everything
   * listed. */
  pluginOrder: string[];
  hiddenPaletteIds: string[];
  paletteId: string;
  customPalettes: NamedPalette[];
  taskbarBadgeThreshold: TaskbarBadgeThreshold;
  aiProvider: AiProvider;
  aiModels: Record<string, string>;
  aiTiers: AiTierOverrides;
  aiUsageMeterEnabled: boolean;
  aiUsageFilePath: string;
  hostSettingsLoaded: boolean;
  /** Derived from paletteId/customPalettes - recomputed explicitly by every
   * action that touches either, since zustand's default setState merge
   * (Object.assign) would freeze a getter's value instead of keeping it
   * live. Always resolves to a real Palette, never undefined - falls back
   * to premadePalettes[0] (Dark) if paletteId matches nothing. */
  palette: Palette;
  modalQueue: ModalRequest[];
  toasts: ToastEntry[];
  /** Ids of toasts mid fade-out (still rendered, opacity transitioning to 0
   * via CSS) - separate from removal so ToastContainer can animate before
   * `dismissToast` actually drops the entry. */
  fadingToastIds: number[];
  sidebarCollapsed: boolean;
  view: "plugin" | "settings";
  /** Sub-items a plugin has registered via api.sidebar.setItems, keyed by
   * plugin id - see host/api/sidebar.ts. Not persisted; rebuilt each
   * activation, same as `plugins[id].status`. */
  sidebarItemsByPlugin: Record<string, SidebarItem[]>;
  sidebarSelectedByPlugin: Record<string, string | null>;
  /** Whether a plugin's sub-items are expanded - toggled only by clicking the
   * plugin's own row while it's already the active selection; missing = expanded. */
  sidebarSubItemsExpanded: Record<string, boolean>;
  /** Persisted (hostSettings) - plugin ids known (from a previous session, or
   * earlier this session) to register sidebar sub-items, so a lazy plugin's
   * disclosure triangle can show before it's activated this session. See
   * hostSettings.ts. */
  pluginsWithSidebarItems: string[];

  setPlugins(plugins: PluginSidebarEntry[]): void;
  setDraggingPlugin(id: string | null): void;
  setActivePane(id: string): void;
  /** Opens `pluginId` in the pane addressed by `paneId`, replacing whatever
   * was there, and switches out of Settings. Multiple panes may hold
   * independent instances of the same plugin - this always opens/replaces in
   * `paneId` and never redirects focus elsewhere. Used for pane drops (see
   * MainContent.tsx); sidebar click uses focusOrOpenPlugin instead. */
  setPaneTool(paneId: string, pluginId: string): void;
  /** Opens `pluginId` in the pane addressed by `paneId` and switches out of
   * Settings, unless `pluginId` already occupies `paneId` or the active pane
   * (in which case this just focuses/keeps that pane), or occupies some other
   * pane (in which case this only moves focus there) - never a silent no-op,
   * so a click on an already-open tool always at least switches away from
   * Settings and focuses it. Used for sidebar click; drag-and-drop uses
   * setPaneTool/splitPane instead, which always open a new instance. */
  focusOrOpenPlugin(paneId: string, pluginId: string): void;
  /** Splits the pane addressed by `paneId` in `edge`'s direction and opens a
   * new instance of `pluginId` in the new half - always creates a new pane,
   * even if `pluginId` already occupies another pane. */
  splitPane(paneId: string, edge: PaneEdge, pluginId: string): void;
  resizePane(splitId: string, sizes: [number, number]): void;
  /** No-ops if `paneId` is the tree's only pane. */
  closePane(paneId: string): void;
  saveLayout(name: string): void;
  applyLayout(id: string): void;
  deleteLayout(id: string): void;
  setPluginStatus(id: string, status: StatusColor, tooltip?: string): void;
  logMessage(level: StatusColor, message: string, pluginId?: string): void;
  clearStatusLog(): void;
  /** One-shot, StrictMode-safe: reads the on-disk log tail and merges it into
   * `statusLog` (deduped, sorted by timestamp) so history survives a
   * restart. Safe to call more than once - later calls are no-ops once
   * already hydrated. See host/api/logging.ts for the on-disk line shape. */
  hydrateStatusLog(): Promise<void>;
  /** Appends a line pushed live from Rust (`log-line` event - wrapped command
   * errors and panics, see commands/logged.rs and lib.rs's panic hook),
   * deduped against whatever's already in the store. */
  appendRemoteLogLine(line: string): void;
  toggleCategory(category: string): void;
  pushModal(request: ModalRequest): void;
  dismissModal(id: number): void;
  pushToast(entry: ToastEntry): void;
  fadeToast(id: number): void;
  dismissToast(id: number): void;
  toggleSidebarCollapsed(): void;
  openSettings(): void;
  hydrateHostSettings(): Promise<void>;
  loadCategoryIcons(): Promise<void>;
  setCategories(categories: CategoryDef[]): void;
  addCategory(category: CategoryDef): void;
  updateCategory(id: string, updates: Partial<Pick<CategoryDef, "name" | "icon">>): void;
  removeCategory(id: string): void;
  /** Reorders `draggedId` to just before `beforeId` (or to the end of the
   * list when `beforeId` is null) and, if `targetCategoryId` differs from its
   * current resolved category, updates it locally too - callers are
   * responsible for persisting the category change to the plugin's own
   * settings.json (see pluginDiscovery.ts's setPluginCategoryFile) using the
   * returned `dir`. */
  movePlugin(
    draggedId: string,
    targetCategoryId: string,
    beforeId: string | null,
  ): { categoryChanged: boolean; dir: string };
  setPaletteId(id: string): void;
  saveCustomPalette(palette: NamedPalette): void;
  deleteCustomPalette(id: string): void;
  hidePalette(id: string): void;
  setTaskbarBadgeThreshold(threshold: TaskbarBadgeThreshold): void;
  setAiProvider(provider: AiProvider): void;
  setAiUsageMeterEnabled(enabled: boolean): void;
  setAiUsageFilePath(path: string): void;
  setAiModel(providerId: string, model: string): void;
  /** Sets one field of a provider's Low/Medium/High tier; "" resets it to the built-in default. */
  setAiTier(providerId: string, effort: AiEffort, field: keyof AiTier, value: string): void;
  setSidebarItems(pluginId: string, items: SidebarItem[]): void;
  setSidebarSelected(pluginId: string, id: string | null): void;
  clearSidebarItems(pluginId: string): void;
  toggleSidebarSubItemsExpanded(pluginId: string): void;
}

export function resolvePalette(paletteId: string, customPalettes: NamedPalette[]): Palette {
  const found =
    customPalettes.find((p) => p.id === paletteId) ?? premadePalettes.find((p) => p.id === paletteId);
  return (found ?? premadePalettes[0]).colors;
}

export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 3;
export const ZOOM_STEP = 0.1;

export function clampZoom(zoom: number): number {
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom)) * 100) / 100;
}

let zoomSaveTimer: ReturnType<typeof setTimeout> | undefined;

const initialPane = createLeaf();

export const useAppStore = create<AppState>((set, get) => ({
  plugins: {},
  paneTree: initialPane,
  activePaneId: initialPane.id,
  layouts: [],
  pluginZoom: {},
  draggingPluginId: null,
  statusLog: [],
  categoriesExpanded: {},
  categories: DEFAULT_CATEGORIES,
  categoryIconFiles: [],
  pluginOrder: [],
  paletteId: premadePalettes[0].id,
  customPalettes: [],
  hiddenPaletteIds: [],
  taskbarBadgeThreshold: "warning",
  aiProvider: DEFAULT_AI_PROVIDER,
  aiUsageMeterEnabled: false,
  aiUsageFilePath: "",
  aiModels: {},
  aiTiers: {},
  hostSettingsLoaded: false,
  palette: resolvePalette(premadePalettes[0].id, []),
  modalQueue: [],
  toasts: [],
  fadingToastIds: [],
  sidebarCollapsed: false,
  view: "plugin",
  sidebarItemsByPlugin: {},
  sidebarSelectedByPlugin: {},
  sidebarSubItemsExpanded: {},
  pluginsWithSidebarItems: [],

  setPlugins: (plugins) =>
    set((state) => {
      const next: Record<string, PluginSidebarEntry> = {};
      for (const p of plugins) {
        next[p.manifest.id] = {
          manifest: p.manifest,
          status: state.plugins[p.manifest.id]?.status ?? "idle",
          dir: p.dir,
          category: p.category,
        };
      }
      return { plugins: next };
    }),

  setDraggingPlugin: (id) => set({ draggingPluginId: id }),

  setActivePane: (id) => set({ activePaneId: id }),

  setPaneTool: (paneId, pluginId) =>
    set((state) => ({
      paneTree: setPluginInTree(state.paneTree, paneId, pluginId),
      activePaneId: paneId,
      view: "plugin",
    })),

  focusOrOpenPlugin: (paneId, pluginId) =>
    set((state) => {
      if (findLeaf(state.paneTree, paneId)?.pluginId === pluginId) {
        return { activePaneId: paneId, view: "plugin" };
      }
      const elsewhere = findLeafForPlugin(state.paneTree, pluginId);
      if (elsewhere) {
        return { activePaneId: elsewhere.id, view: "plugin" };
      }
      return { paneTree: setPluginInTree(state.paneTree, paneId, pluginId), activePaneId: paneId, view: "plugin" };
    }),

  splitPane: (paneId, edge, pluginId) =>
    set((state) => {
      const newLeaf = createLeaf(pluginId);
      const paneTree = splitLeafInTree(state.paneTree, paneId, edge, newLeaf);
      const activePaneId = paneTree !== state.paneTree ? newLeaf.id : paneId;
      return { paneTree, activePaneId, view: "plugin" };
    }),

  setPaneZoom: (paneId, zoom) => {
    const leaf = findLeaf(get().paneTree, paneId);
    if (!leaf?.pluginId) return;
    const pluginId = leaf.pluginId;
    const clamped = clampZoom(zoom);
    set((state) => {
      const pinZoom = state.pluginZoom[pluginId] ?? 1;
      return {
        paneTree: setZoomInTree(state.paneTree, paneId, clamped, pluginId, pinZoom),
        pluginZoom: { ...state.pluginZoom, [pluginId]: clamped },
      };
    });
    // Each save rewrites the whole host settings file; coalesce a wheel burst.
    if (zoomSaveTimer) clearTimeout(zoomSaveTimer);
    zoomSaveTimer = setTimeout(() => saveHostSettings({ pluginZoom: get().pluginZoom }), 300);
  },

  resizePane: (splitId, sizes) =>
    set((state) => ({ paneTree: resizeSplitInTree(state.paneTree, splitId, sizes) })),

  closePane: (paneId) =>
    set((state) => {
      if (countLeaves(state.paneTree) <= 1) return {};
      const paneTree = closeLeafInTree(state.paneTree, paneId);
      if (paneTree === null) return {};
      const activePaneId = state.activePaneId === paneId ? firstLeafId(paneTree) : state.activePaneId;
      return { paneTree, activePaneId };
    }),

  saveLayout: (name) =>
    set((state) => {
      const layout: SavedLayout = { id: crypto.randomUUID(), name, tree: structuredClone(resolveZoomsInTree(state.paneTree, state.pluginZoom)) };
      const layouts = [...state.layouts, layout];
      saveHostSettings({ layouts });
      return { layouts };
    }),

  applyLayout: (id) => {
    const layout = get().layouts.find((l) => l.id === id);
    if (!layout) return;
    const paneTree = structuredClone(layout.tree);
    set({ paneTree, activePaneId: firstLeafId(paneTree), view: "plugin" });
  },

  deleteLayout: (id) =>
    set((state) => {
      const layouts = state.layouts.filter((l) => l.id !== id);
      saveHostSettings({ layouts });
      return { layouts };
    }),

  setPluginStatus: (id, status, tooltip) =>
    set((state) => {
      const existing = state.plugins[id];
      if (!existing) return {};
      return { plugins: { ...state.plugins, [id]: { ...existing, status, statusTooltip: tooltip } } };
    }),

  logMessage: (level, message, pluginId) =>
    set((state) => {
      const entry: StatusLogEntry = { id: nextLogId++, timestamp: Date.now(), level, message, pluginId };
      const log = [...state.statusLog, entry];
      if (log.length > MAX_LOG_ENTRIES) log.shift();
      return { statusLog: log };
    }),

  clearStatusLog: () => set({ statusLog: [] }),

  hydrateStatusLog: async () => {
    if (statusLogHydrated) return;
    statusLogHydrated = true;
    try {
      const lines = await invoke<string[]>("read_log_lines", { maxLines: 200 });
      const parsed = lines.map(parseDiskLogLine).filter((e): e is StatusLogEntry => e !== null);
      set((state) => {
        const existingKeys = new Set(state.statusLog.map(logEntryKey));
        const merged = [...state.statusLog];
        for (const entry of parsed) {
          const key = logEntryKey(entry);
          if (existingKeys.has(key)) continue;
          existingKeys.add(key);
          merged.push(entry);
        }
        merged.sort((a, b) => a.timestamp - b.timestamp);
        return { statusLog: merged.length > MAX_LOG_ENTRIES ? merged.slice(-MAX_LOG_ENTRIES) : merged };
      });
    } catch (err) {
      console.error("[appStore] failed to hydrate status log from disk", err);
    }
  },

  appendRemoteLogLine: (line) =>
    set((state) => {
      const entry = parseDiskLogLine(line);
      if (!entry) return {};
      const key = logEntryKey(entry);
      if (state.statusLog.some((e) => logEntryKey(e) === key)) return {};
      const log = [...state.statusLog, entry];
      if (log.length > MAX_LOG_ENTRIES) log.shift();
      return { statusLog: log };
    }),

  toggleCategory: (category) =>
    set((state) => {
      const categoriesExpanded = {
        ...state.categoriesExpanded,
        [category]: !(state.categoriesExpanded[category] ?? true),
      };
      saveHostSettings({ categoriesExpanded });
      return { categoriesExpanded };
    }),

  pushModal: (request) => set((state) => ({ modalQueue: [...state.modalQueue, request] })),
  dismissModal: (id) => set((state) => ({ modalQueue: state.modalQueue.filter((m) => m.id !== id) })),

  pushToast: (entry) => set((state) => ({ toasts: [...state.toasts, entry] })),
  fadeToast: (id) =>
    set((state) => (state.fadingToastIds.includes(id) ? state : { fadingToastIds: [...state.fadingToastIds, id] })),
  dismissToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
      fadingToastIds: state.fadingToastIds.filter((i) => i !== id),
    })),

  toggleSidebarCollapsed: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
  openSettings: () => set({ view: "settings" }),

  hydrateHostSettings: async () => {
    const loaded = await loadHostSettings();
    set((state) => {
      // Migration: existing installs' persisted `categories` predate the
      // built-in Layouts category - append it (at the end, user can drag it
      // to reorder) if it's missing, so it still shows up in
      // Settings > Categories after an upgrade instead of only existing for
      // brand-new installs that start from DEFAULT_CATEGORIES.
      const loadedCategories = loaded.categories ?? state.categories;
      const categories = loadedCategories.some((c) => c.id === LAYOUTS_CATEGORY_ID)
        ? loadedCategories
        : [...loadedCategories, { id: LAYOUTS_CATEGORY_ID, name: "Layouts", icon: "diagram" }];
      const pluginOrder = loaded.pluginOrder ?? state.pluginOrder;
      const paletteId = loaded.paletteId ?? state.paletteId;
      const customPalettes = loaded.customPalettes ?? state.customPalettes;
      const hiddenPaletteIds = loaded.hiddenPaletteIds ?? state.hiddenPaletteIds;
      const taskbarBadgeThreshold = loaded.taskbarBadgeThreshold ?? state.taskbarBadgeThreshold;
      const aiProvider = loaded.aiProvider === undefined ? state.aiProvider : normalizeAiProvider(loaded.aiProvider);
      const aiModels = loaded.aiModels ?? state.aiModels;
      const aiTiers = loaded.aiTiers ?? state.aiTiers;
      const aiUsageMeterEnabled = loaded.aiUsageMeterEnabled ?? state.aiUsageMeterEnabled;
      const aiUsageFilePath = loaded.aiUsageFilePath ?? state.aiUsageFilePath;
      const pluginsWithSidebarItems = loaded.pluginsWithSidebarItems ?? state.pluginsWithSidebarItems;
      const sidebarSubItemsExpanded = loaded.sidebarSubItemsExpanded ?? state.sidebarSubItemsExpanded;
      const categoriesExpanded = loaded.categoriesExpanded ?? state.categoriesExpanded;
      const layouts = loaded.layouts ?? state.layouts;
      const pluginZoom = loaded.pluginZoom ?? state.pluginZoom;
      return {
        categories,
        pluginOrder,
        paletteId,
        customPalettes,
        hiddenPaletteIds,
        categoriesExpanded,
        sidebarSubItemsExpanded,
        taskbarBadgeThreshold,
        aiProvider,
        aiModels,
        aiTiers,
        aiUsageMeterEnabled,
        aiUsageFilePath,
        pluginsWithSidebarItems,
        layouts,
        pluginZoom,
        hostSettingsLoaded: true,
        palette: resolvePalette(paletteId, customPalettes),
      };
    });
  },

  loadCategoryIcons: async () => {
    try {
      const categoryIconFiles = await listCategoryIcons();
      set({ categoryIconFiles });
    } catch (err) {
      console.error("[appStore] failed to load category icons", err);
    }
  },

  setCategories: (categories) => {
    set({ categories });
    saveHostSettings({ categories });
  },

  addCategory: (category) =>
    set((state) => {
      const categories = [...state.categories, category];
      saveHostSettings({ categories });
      return { categories };
    }),

  updateCategory: (id, updates) =>
    set((state) => {
      if (id === OTHER_CATEGORY_ID) return {};
      const categories = state.categories.map((c) => (c.id === id ? { ...c, ...updates } : c));
      saveHostSettings({ categories });
      return { categories };
    }),

  removeCategory: (id) =>
    set((state) => {
      if (id === OTHER_CATEGORY_ID) return {};
      const categories = state.categories.filter((c) => c.id !== id);
      saveHostSettings({ categories });
      return { categories };
    }),

  movePlugin: (draggedId, targetCategoryId, beforeId) => {
    let categoryChanged = false;
    let dir = "";
    set((state) => {
      const allIds = Object.keys(state.plugins);
      const order = state.pluginOrder.filter((id) => allIds.includes(id));
      for (const id of allIds) if (!order.includes(id)) order.push(id);
      const withoutDragged = order.filter((id) => id !== draggedId);
      const insertAt = beforeId ? withoutDragged.indexOf(beforeId) : -1;
      withoutDragged.splice(insertAt < 0 ? withoutDragged.length : insertAt, 0, draggedId);
      saveHostSettings({ pluginOrder: withoutDragged });

      const draggedEntry = state.plugins[draggedId];
      let plugins = state.plugins;
      if (draggedEntry && draggedEntry.category !== targetCategoryId) {
        categoryChanged = true;
        dir = draggedEntry.dir;
        plugins = { ...state.plugins, [draggedId]: { ...draggedEntry, category: targetCategoryId } };
      }
      return { pluginOrder: withoutDragged, plugins };
    });
    return { categoryChanged, dir };
  },

  setPaletteId: (id) =>
    set((state) => {
      const palette = resolvePalette(id, state.customPalettes);
      saveHostSettings({ paletteId: id });
      return { paletteId: id, palette };
    }),

  saveCustomPalette: (incoming) =>
    set((state) => {
      const existingIndex = state.customPalettes.findIndex((p) => p.id === incoming.id);
      // Stamp brand-new user palettes only - edits keep their date, and a custom
      // override of a premade isn't a new theme.
      const isNew = existingIndex < 0 && !premadePalettes.some((p) => p.id === incoming.id);
      const namedPalette: NamedPalette = {
        ...incoming,
        createdAt: incoming.createdAt ?? state.customPalettes[existingIndex]?.createdAt ?? (isNew ? new Date().toISOString() : undefined),
      };
      const customPalettes =
        existingIndex >= 0
          ? state.customPalettes.map((p, i) => (i === existingIndex ? namedPalette : p))
          : [...state.customPalettes, namedPalette];
      const hiddenPaletteIds = state.hiddenPaletteIds.filter((id) => id !== namedPalette.id);
      saveHostSettings({ customPalettes, hiddenPaletteIds });
      return { customPalettes, hiddenPaletteIds, palette: resolvePalette(state.paletteId, customPalettes) };
    }),

  deleteCustomPalette: (id) =>
    set((state) => {
      const customPalettes = state.customPalettes.filter((p) => p.id !== id);
      const paletteId = state.paletteId === id ? premadePalettes[0].id : state.paletteId;
      saveHostSettings({ customPalettes, paletteId });
      return { customPalettes, paletteId, palette: resolvePalette(paletteId, customPalettes) };
    }),

  hidePalette: (id) =>
    set((state) => {
      if (state.hiddenPaletteIds.includes(id)) return {};
      const hiddenPaletteIds = [...state.hiddenPaletteIds, id];
      const paletteId = state.paletteId === id ? premadePalettes[0].id : state.paletteId;
      saveHostSettings({ hiddenPaletteIds, paletteId });
      return { hiddenPaletteIds, paletteId, palette: resolvePalette(paletteId, state.customPalettes) };
    }),

  setTaskbarBadgeThreshold: (threshold) => {
    set({ taskbarBadgeThreshold: threshold });
    saveHostSettings({ taskbarBadgeThreshold: threshold });
  },

  setAiProvider: (provider) => {
    set({ aiProvider: provider });
    saveHostSettings({ aiProvider: provider });
  },

  setAiUsageMeterEnabled: (enabled) => {
    set({ aiUsageMeterEnabled: enabled });
    saveHostSettings({ aiUsageMeterEnabled: enabled });
  },

  setAiUsageFilePath: (path) => {
    set({ aiUsageFilePath: path });
    saveHostSettings({ aiUsageFilePath: path });
  },

  setAiModel: (providerId, model) => {
    let aiModels: Record<string, string> = {};
    set((s) => {
      aiModels = { ...s.aiModels, [providerId]: model };
      return { aiModels };
    });
    saveHostSettings({ aiModels });
  },

  setAiTier: (providerId, effort, field, value) => {
    let aiTiers: AiTierOverrides = {};
    set((s) => {
      const provider = s.aiTiers[providerId] ?? {};
      aiTiers = { ...s.aiTiers, [providerId]: { ...provider, [effort]: { ...provider[effort], [field]: value } } };
      return { aiTiers };
    });
    saveHostSettings({ aiTiers });
  },

  setSidebarItems: (pluginId, items) =>
    set((state) => {
      const sidebarItemsByPlugin = {
        ...state.sidebarItemsByPlugin,
        [pluginId]: items.length ? items : EMPTY_SIDEBAR_ITEMS,
      };
      if (items.length === 0 || state.pluginsWithSidebarItems.includes(pluginId)) {
        return { sidebarItemsByPlugin };
      }
      const pluginsWithSidebarItems = [...state.pluginsWithSidebarItems, pluginId];
      saveHostSettings({ pluginsWithSidebarItems });
      return { sidebarItemsByPlugin, pluginsWithSidebarItems };
    }),

  setSidebarSelected: (pluginId, id) =>
    set((state) => ({ sidebarSelectedByPlugin: { ...state.sidebarSelectedByPlugin, [pluginId]: id } })),

  clearSidebarItems: (pluginId) =>
    set((state) => {
      if (!(pluginId in state.sidebarItemsByPlugin) && !(pluginId in state.sidebarSelectedByPlugin)) return {};
      const sidebarItemsByPlugin = { ...state.sidebarItemsByPlugin };
      const sidebarSelectedByPlugin = { ...state.sidebarSelectedByPlugin };
      delete sidebarItemsByPlugin[pluginId];
      delete sidebarSelectedByPlugin[pluginId];
      return { sidebarItemsByPlugin, sidebarSelectedByPlugin };
    }),

  toggleSidebarSubItemsExpanded: (pluginId) =>
    set((state) => {
      const sidebarSubItemsExpanded = {
        ...state.sidebarSubItemsExpanded,
        [pluginId]: !(state.sidebarSubItemsExpanded[pluginId] ?? true),
      };
      saveHostSettings({ sidebarSubItemsExpanded });
      return { sidebarSubItemsExpanded };
    }),
}));
