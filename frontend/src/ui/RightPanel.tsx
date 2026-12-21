/**
 * 右侧属性 / 相机悬浮卡片，以及保持停靠在右侧的画面 / 信息面板。
 * 属性和相机可悬浮拖动；画面和信息沿用原来的 Tab 面板，仅缩窄为 80%。
 */

import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Pin, X } from "lucide-react";
import { FloatingPanel, type Rect } from "./primitives/FloatingPanel.tsx";
import { Card } from "./primitives/Card.tsx";
import { Segmented } from "./primitives/Segmented.tsx";
import { PropsTab, type PropsTabProps } from "./right/PropsTab.tsx";
import { InfoTab, type InfoTabProps } from "./right/InfoTab.tsx";
import { CameraSection, type CameraSectionProps } from "./right/CameraSection.tsx";
import { RenderTab } from "./right/RenderTab.tsx";
import type { LiveSettings } from "../engine/render-presets.ts";

type FloatingTab = "props" | "camera";
type DockedTab = "render" | "info";

type RightTab = FloatingTab | DockedTab;

const labels: Record<RightTab, string> = {
  props: "属性",
  camera: "相机",
  render: "画面",
  info: "信息",
};

export interface RightPanelProps extends PropsTabProps {
  onApplyLive: (live: LiveSettings) => void;
  camera: CameraSectionProps;
  timelineMode: "keys" | "arrange";
  info: InfoTabProps;
  visible: Record<RightTab, boolean>;
  rects: Record<RightTab, Rect>;
  /** 画布在窗口中的边界，悬浮卡片只能在此范围内移动/缩放。 */
  bounds?: Rect;
  onVisibilityChange: (tab: RightTab, visible: boolean) => void;
  onRectChange: (tab: RightTab, rect: Rect) => void;
}

interface FloatingCardProps {
  tab: FloatingTab;
  rect: Rect;
  bounds?: Rect;
  zIndex: number;
  onRectChange: (rect: Rect) => void;
  onClose: () => void;
  onFocus: () => void;
  children: ReactNode;
}

function FloatingCard({ tab, rect, bounds, zIndex, onRectChange, onClose, onFocus, children }: FloatingCardProps) {
  const [collapsed, setCollapsed] = useState(false);
  const minH = collapsed ? 42 : 160;

  return (
    <FloatingPanel
      rect={{ ...rect, h: collapsed ? 42 : rect.h }}
      bounds={bounds}
      onRectChange={onRectChange}
      minW={300}
      minH={minH}
      zIndex={zIndex}
      className="overflow-hidden rounded-lg border border-line bg-[#1a1f26] shadow-2xl"
    >
      <div className="flex min-h-0 flex-1 flex-col" onPointerDown={onFocus}>
        <div
          data-drag-handle
           className="flex h-10 shrink-0 cursor-move items-center justify-between border-b border-line bg-[#1a1f26] px-3"
        >
          <span className="text-xs font-medium text-fg">{labels[tab]}</span>
          <div className="flex items-center gap-0.5" data-no-drag>
            <button type="button" className="rounded p-1 text-dim hover:bg-white/[0.07] hover:text-fg" title="置顶" onClick={onFocus}>
              <Pin size={13} />
            </button>
            <button
              type="button"
              className="rounded p-1 text-dim hover:bg-white/[0.07] hover:text-fg"
              title={collapsed ? "展开" : "折叠"}
              onClick={() => setCollapsed((value) => !value)}
            >
              {collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
            </button>
            <button type="button" className="rounded p-1 text-dim hover:bg-white/[0.07] hover:text-fg" title="关闭" onClick={onClose}>
              <X size={14} />
            </button>
          </div>
        </div>
        {!collapsed && <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>}
      </div>
    </FloatingPanel>
  );
}

export default function RightPanel({
  onApplyLive,
  camera,
  timelineMode,
  info,
  visible,
  rects,
  bounds,
  onVisibilityChange,
  onRectChange,
  ...propsProps
}: RightPanelProps) {
  const [zOrder, setZOrder] = useState<FloatingTab[]>(["props", "camera"]);
  const [dockedTab, setDockedTab] = useState<DockedTab>("render");

  useEffect(() => {
    if (!visible[dockedTab]) setDockedTab(visible.render ? "render" : "info");
  }, [dockedTab, visible.info, visible.render]);

  const focus = (tab: FloatingTab) => {
    setZOrder((order) => [...order.filter((item) => item !== tab), tab]);
  };

  const dockedTabs = (["render", "info"] as const).filter((tab) => visible[tab]);

  return (
    <>
      {visible.props && (
        <FloatingCard
          tab="props"
          rect={rects.props}
          bounds={bounds}
          zIndex={45 + zOrder.indexOf("props")}
          onRectChange={(rect) => onRectChange("props", rect)}
          onClose={() => onVisibilityChange("props", false)}
          onFocus={() => focus("props")}
        >
          <PropsTab key={timelineMode} {...propsProps} />
        </FloatingCard>
      )}
      {visible.camera && (
        <FloatingCard
          tab="camera"
          rect={rects.camera}
          bounds={bounds}
          zIndex={45 + zOrder.indexOf("camera")}
          onRectChange={(rect) => onRectChange("camera", rect)}
          onClose={() => onVisibilityChange("camera", false)}
          onFocus={() => focus("camera")}
        >
          <CameraSection {...camera} />
        </FloatingCard>
      )}
      {dockedTabs.length > 0 && (
        <Card className="w-[272px] shrink-0">
          <div className="shrink-0 border-b border-line px-2 py-1.5">
            <Segmented
              options={dockedTabs.map((tab) => ({ value: tab, label: labels[tab] }))}
              value={dockedTab}
              onChange={setDockedTab}
            />
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            {dockedTab === "render" && visible.render && <RenderTab onApplyLive={onApplyLive} />}
            {dockedTab === "info" && visible.info && <InfoTab {...info} />}
          </div>
        </Card>
      )}
    </>
  );
}
