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

function WindowButton({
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
      className={`group flex h-8 w-11 items-center justify-center text-dim transition-colors hover:text-fg focus-visible:z-10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
        color === "close" ? "hover:bg-[#c42b2b] hover:text-white" : "hover:bg-white/[0.08]"
      }`}
      onClick={onClick}
      aria-label={label}
      title={label}
    >
      <span className="pointer-events-none flex items-center justify-center" aria-hidden>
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
      className="flex h-12 shrink-0 items-stretch"
      style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
      aria-label="窗口控制"
    >
      <WindowButton label="最小化" color="minimize" onClick={controls.minimize}>
        <span className="block h-px w-2.5 bg-current" />
      </WindowButton>
      <WindowButton label={maximized ? "还原" : "最大化"} color="maximize" onClick={controls.toggleMaximize}>
        <span className="block size-2.5 border border-current" />
      </WindowButton>
      <WindowButton label="关闭" color="close" onClick={controls.close}>
        <span className="relative block size-2.5 before:absolute before:left-1/2 before:top-0 before:h-full before:w-px before:-translate-x-1/2 before:rotate-45 before:bg-current after:absolute after:left-1/2 after:top-0 after:h-full after:w-px after:-translate-x-1/2 after:-rotate-45 after:bg-current" />
      </WindowButton>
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
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <img
          src="./icon.svg"
          alt=""
          aria-hidden="true"
          className="size-6 shrink-0 rounded-[7px]"
          draggable={false}
        />
        <span className="shrink-0 text-[12.5px] font-semibold tracking-tight text-fg">{title}</span>
        {subtitle && <span className="truncate text-[11.5px] text-faint">{subtitle}</span>}
      </div>

      {actions && (
        <div className="flex shrink-0 items-center gap-1.5" style={{ WebkitAppRegion: "no-drag" } as CSSProperties}>
          {actions}
        </div>
      )}
      <WindowControls />
    </header>
  );
}
