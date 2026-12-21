import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const API_HOST = "127.0.0.1";
const API_PORT = Number(process.env.EDITVMD_DESKTOP_PORT ?? 8200);
let backend: ChildProcess | undefined;
let mainWindow: BrowserWindow | undefined;

function projectRoot(): string {
  return app.isPackaged ? process.resourcesPath : join(__dirname, "..", "..");
}

function backendRoot(): string {
  return app.isPackaged ? join(process.resourcesPath, "backend") : join(projectRoot(), "backend");
}

function pythonCommand(): string {
  const configured = process.env.EDITVMD_PYTHON;
  if (configured) return configured;

  // 发布包可在 resources/python 提供独立 Python runtime；开发时优先复用 backend/.venv。
  const candidates = process.platform === "win32"
    ? [join(process.resourcesPath, "python", "python.exe"), join(projectRoot(), "backend", ".venv", "Scripts", "python.exe"), "python.exe"]
    : [join(process.resourcesPath, "python", "bin", "python3"), join(projectRoot(), "backend", ".venv", "bin", "python"), "python3"];
  return candidates.find((candidate) => candidate === "python3" || candidate === "python.exe" || existsSync(candidate)) ?? candidates[candidates.length - 1];
}

function startBackend(): void {
  const root = backendRoot();
  const python = pythonCommand();
  const storage = join(app.getPath("userData"), "storage");
  const database = join(app.getPath("userData"), "editvmd.db");
  const env = {
    ...process.env,
    PYTHONPATH: root,
    EDITVMD_DATABASE_URL: `sqlite:///${database.replaceAll("\\", "/")}`,
    EDITVMD_STORAGE: storage,
    EDITVMD_AI_WORKDIR: join(storage, "ai_workspace"),
    EDITVMD_GEN_URL: process.env.EDITVMD_GEN_URL ?? "http://101.33.69.207:8100",
    EDITVMD_MOCAP_MODE: "online",
    EDITVMD_DESKTOP: "1",
  };

  backend = spawn(python, ["-m", "uvicorn", "app.main:app", "--host", API_HOST, "--port", String(API_PORT)], {
    cwd: root,
    env,
    stdio: "pipe",
    windowsHide: true,
  });
  backend.stdout?.on("data", (data: Buffer) => process.stdout.write(`[backend] ${data}`));
  backend.stderr?.on("data", (data: Buffer) => process.stderr.write(`[backend] ${data}`));
  backend.on("error", (error) => console.error("无法启动本地 FastAPI：", error));
  backend.on("exit", (code, signal) => {
    if (code !== 0 && signal !== "SIGTERM") {
      console.error(`本地 FastAPI 已退出（code=${code}, signal=${signal ?? "none"}）`);
    }
  });
}

async function waitForBackend(): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://${API_HOST}:${API_PORT}/api/health`);
      if (response.ok) return;
    } catch {
      // 后端仍在启动，继续轮询。
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`本地 API 在 30 秒内未就绪：http://${API_HOST}:${API_PORT}`);
}

async function createWindow(): Promise<void> {
  await waitForBackend();
  const iconPath = join(app.getAppPath(), "dist", "icon.png");
  const windowIcon = nativeImage.createFromPath(iconPath);
  if (windowIcon.isEmpty()) {
    console.error(`无法加载窗口图标：${iconPath}`);
  }
  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 1024,
    minHeight: 700,
    frame: false,
    icon: windowIcon,
    backgroundColor: "#1b1b1d",
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = window;
  window.webContents.on("preload-error", (_event, preloadPath, error) => {
    console.error(`窗口 preload 加载失败（${preloadPath}）：`, error);
  });
  const syncMaximizedState = () => {
    if (!window.isDestroyed()) {
      window.webContents.send("window:maximized-changed", window.isMaximized());
    }
  };
  window.on("maximize", syncMaximizedState);
  window.on("unmaximize", syncMaximizedState);
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = undefined;
  });

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    await window.loadURL(devUrl);
  } else {
    const index = join(app.getAppPath(), "dist", "index.html");
    if (!existsSync(index)) throw new Error(`找不到前端构建产物：${index}`);
    await window.loadFile(index);
  }
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  ipcMain.on("window:minimize", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });
  ipcMain.on("window:toggle-maximize", (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) return;
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  ipcMain.on("window:close", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });
  ipcMain.handle("window:is-maximized", (event) => {
    return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
  });

  startBackend();
  try {
    await createWindow();
  } catch (error) {
    console.error(error);
    const message = error instanceof Error ? error.message : String(error);
    await dialog.showMessageBox({
      type: "error",
      title: "editVMD 启动失败",
      message: "本地 API 未能启动。",
      detail: `${message}\n\n请检查 Python runtime、后端依赖和端口 ${API_PORT} 是否可用。`,
    });
    app.quit();
  }
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  if (backend && !backend.killed) backend.kill();
});
