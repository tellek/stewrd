import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../state/appStore";
import { SidebarCategory } from "./SidebarCategory";
import { SidebarCategoryCollapsed } from "./SidebarCategoryCollapsed";
import { SidebarLayouts } from "./SidebarLayouts";
import { SidebarLayoutsCollapsed } from "./SidebarLayoutsCollapsed";
import { SidebarFooter } from "./SidebarFooter";
import { AiUsageMeter } from "./AiUsageMeter";
import { MaskIcon } from "../../components/MaskIcon/MaskIcon";
import { getCategoryIcon } from "./categoryIcons";
import { countLeaves, findLeaf } from "../state/paneTree";
import { groupPluginsByCategory } from "./sidebarGrouping";
import { LAYOUTS_CATEGORY_ID } from "../../shared/category";
import { scrollbarStyle } from "../../components/shared/styles";

const COLLAPSE_ICON_SIZE = 18;

export function Sidebar() {
  const plugins = useAppStore((s) => s.plugins);
  const categories = useAppStore((s) => s.categories);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const categoryIconFiles = useAppStore((s) => s.categoryIconFiles);
  const pluginOrder = useAppStore((s) => s.pluginOrder);
  const layouts = useAppStore((s) => s.layouts);
  const paneTree = useAppStore((s) => s.paneTree);
  const showLayouts = layouts.length > 0 || countLeaves(paneTree) > 1;
  const expandIcon = getCategoryIcon(categoryIconFiles, "fast-forward");
  const toggleSidebarCollapsed = useAppStore((s) => s.toggleSidebarCollapsed);
  const palette = useAppStore((s) => s.palette);
  const [expandHovered, setExpandHovered] = useState(false);
  const activePluginId = useAppStore((s) =>
    s.view === "plugin" ? (findLeaf(s.paneTree, s.activePaneId)?.pluginId ?? null) : null,
  );
  const setSidebarSelected = useAppStore((s) => s.setSidebarSelected);
  const prevActivePluginId = useRef<string | null>(null);

  // A highlighted sub-item un-highlights as soon as its tool loses focus.
  // Lives here (always mounted) since SidebarPluginItem isn't rendered when
  // the sidebar or category is collapsed.
  useEffect(() => {
    const prev = prevActivePluginId.current;
    if (prev && prev !== activePluginId) setSidebarSelected(prev, null);
    prevActivePluginId.current = activePluginId;
  }, [activePluginId, setSidebarSelected]);

  // LAYOUTS_CATEGORY_ID is excluded from this grouping - it's a built-in
  // category (orderable in Settings > Categories like any other) but isn't a
  // plugin bucket at all, so it's rendered specially below instead. Categories
  // render in the order set via Settings > Categories (see the render loop
  // below); plugins within each render in the order set by dragging in the
  // sidebar.
  const byCategory = groupPluginsByCategory(plugins, categories, pluginOrder);

  return (
    <nav
      style={{
        width: sidebarCollapsed ? 48 : 220,
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        background: palette.surface,
        borderRight: `1px solid ${palette.border}`,
      }}
    >
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", ...scrollbarStyle(palette) }}>
        {categories.map((def) => {
          if (def.id === LAYOUTS_CATEGORY_ID) {
            // Rendered at this category's own position in Settings > Categories'
            // order (draggable like any other), but only shown once it has
            // something to show - same "no empty headers" rule as a plugin
            // category with zero matching entries.
            if (!showLayouts) return null;
            return sidebarCollapsed ? <SidebarLayoutsCollapsed key={def.id} /> : <SidebarLayouts key={def.id} />;
          }
          const bucket = byCategory.get(def.id);
          if (!bucket) return null;
          return sidebarCollapsed ? (
            <SidebarCategoryCollapsed key={def.id} category={bucket.def} entries={bucket.entries} />
          ) : (
            <SidebarCategory key={def.id} category={bucket.def} entries={bucket.entries} />
          );
        })}
      </div>
      {sidebarCollapsed ? (
        <button
          onClick={toggleSidebarCollapsed}
          title="Expand sidebar"
          onMouseEnter={() => setExpandHovered(true)}
          onMouseLeave={() => setExpandHovered(false)}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            height: 32,
            padding: 0,
            border: "none",
            borderTop: `1px solid ${palette.border}`,
            background: "transparent",
            color: palette.textMuted,
            cursor: "pointer",
          }}
        >
          {expandIcon && (
            <MaskIcon
              png={expandIcon.png}
              alt="Expand sidebar"
              size={COLLAPSE_ICON_SIZE}
              color={expandHovered ? palette.accent : palette.textMuted}
            />
          )}
        </button>
      ) : (
        <>
          <AiUsageMeter />
          <SidebarFooter />
        </>
      )}
    </nav>
  );
}
