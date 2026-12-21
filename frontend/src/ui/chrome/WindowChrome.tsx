/**
 * Frameless desktop window chrome.
 *
 * The Electron window has no native title bar, so this component provides the
 * macOS-style traffic-light controls and the draggable title area.
 */

import { useEffect, useState, type CSSProperties, type ReactNode } from "react";

interface DesktopWindowControls {
  minimize: () => void;
  toggleMaximize: () => void;
  close: () => void;
  isMaximized: () => Promise<boolean>;
  onMaximizedChanged: (listener: (maximized: boolean) => void) => () => void;
}

interface DesktopBridge {
  isDesktop?: boolean;
  windowControls?: DesktopWindowControls;
}

function desktopBridge(): DesktopBridge | undefined {
  return (window as Window & { editvmdDesktop?: DesktopBridge }).editvmdDesktop;
}

export interface WindowChromeProps {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}

function TrafficLight({
  label,
  color,
  children,
  onClick,
}: {
  label: string;
  color: "close" | "minimize" | "maximize";
  children: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`group relative flex size-3 items-center justify-center rounded-full border border-black/20 shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.22)] transition-[filter,transform] hover:brightness-110 active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface ${
        color === "close"
          ? "bg-[#ff5f57]"
          : color === "minimize"
            ? "bg-[#febc2e]"
            : "bg-[#28c840]"
      }`}
      onClick={onClick}
      aria-label={label}
      title={label}
    >
      <span className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity group-hover:opacity-100" aria-hidden>
        {children}
      </span>
    </button>
  );
}

export function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  const bridge = desktopBridge();
  const controls = bridge?.isDesktop ? bridge.windowControls : undefined;

  useEffect(() => {
    if (!controls) return;
    let active = true;
    void controls.isMaximized().then((value) => {
      if (active) setMaximized(value);
    });
    const unsubscribe = controls.onMaximizedChanged(setMaximized);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [controls]);

  if (!controls) return null;

  return (
    <div
      className="flex shrink-0 items-center gap-2 px-1.5"
      style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
      aria-label="窗口控制"
    >
      <TrafficLight label="关闭" color="close" onClick={controls.close}>
        <span className="relative block size-1.5 rotate-45 before:absolute before:left-1/2 before:top-0 before:h-full before:w-px before:-translate-x-1/2 before:bg-black/70 after:absolute after:left-0 after:top-1/2 after:h-px after:w-full after:-translate-y-1/2 after:bg-black/70" />
      </TrafficLight>
      <TrafficLight label="最小化" color="minimize" onClick={controls.minimize}>
        <span className="block h-px w-1.5 bg-black/70" />
      </TrafficLight>
      <TrafficLight label={maximized ? "还原" : "最大化"} color="maximize" onClick={controls.toggleMaximize}>
        <span className="block size-1.5 border border-black/70" />
      </TrafficLight>
    </div>
  );
}

export function WindowChrome({ title, subtitle, actions }: WindowChromeProps) {
  const handleDoubleClick = (event: React.MouseEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest("button, a, input, textarea, select")) return;
    desktopBridge()?.windowControls?.toggleMaximize();
  };

  return (
    <header
      className="relative flex h-12 shrink-0 select-none items-center gap-3 border-b border-line px-3"
      onDoubleClick={handleDoubleClick}
      style={{
        background: "color-mix(in srgb, var(--surface) 88%, transparent)",
        backdropFilter: "blur(20px) saturate(180%)",
        WebkitBackdropFilter: "blur(20px) saturate(180%)",
        WebkitAppRegion: "drag",
      } as CSSProperties}
    >
      <WindowControls />
      <div className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="shrink-0 text-[12.5px] font-semibold tracking-tight text-fg">{title}</span>
        {subtitle && <span className="truncate text-[11.5px] text-faint">{subtitle}</span>}
      </div>

      {actions && (
        <div className="flex shrink-0 items-center gap-1.5" style={{ WebkitAppRegion: "no-drag" } as CSSProperties}>
          {actions}
        </div>
      )}
    </header>
  );
}
