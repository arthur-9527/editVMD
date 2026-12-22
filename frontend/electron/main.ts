import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage } from "electron";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeLog } from "./runtime-log.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const API_HOST = "127.0.0.1";
const API_PORT = Number(process.env.EDITVMD_DESKTOP_PORT ?? 8200);
const bundled = app.isPackaged && process.platform === "win32";
const instance = randomUUID();
const logs = runtimeLog(instance, [
  ...(app.isPackaged ? [join(dirname(process.execPath), 'log')] : []),
  join(app.getPath('userData'), 'log'),
]);
const lifecycle = (message: string) => logs.write('desktop', message);
lifecycle(`start version=${app.getVersion()} pid=${process.pid} port=${API_PORT}`);
process.on('uncaughtExceptionMonitor', error => lifecycle(`uncaught ${error.name}`));
let backend: ChildProcess | undefined;
let startupError: Error | undefined;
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
  const root = bundled ? join(process.resourcesPath, "editvmd-backend") : backendRoot();
  const executable = bundled ? join(root, "editvmd-backend.exe") : pythonCommand();
  lifecycle(`backend launch path=${executable} exists=${existsSync(executable)}`);
  if (bundled && !existsSync(executable)) throw new Error(`找不到内置后端：${executable}`);
  const storage = join(app.getPath("userData"), "storage");
  const database = join(app.getPath("userData"), "editvmd.db");
  const env = {
    ...process.env,
    PYTHONPATH: bundled ? undefined : root,
    ...(bundled ? {
      PYTHONHOME: undefined,
      EDITVMD_INSTANCE: instance,
      CLAUDE_CONFIG_DIR: join(app.getPath("userData"), ".claude"),
      MPLCONFIGDIR: join(app.getPath("userData"), "matplotlib"),
    } : {}),
    EDITVMD_DATABASE_URL: `sqlite:///${database.replaceAll("\\", "/")}`,
    EDITVMD_STORAGE: storage,
    EDITVMD_AI_WORKDIR: join(storage, "ai_workspace"),
    EDITVMD_GEN_URL: process.env.EDITVMD_GEN_URL ?? "http://101.33.69.207:8100",
    EDITVMD_MOCAP_MODE: "online",
    EDITVMD_DESKTOP: "1",
  };

  const args = bundled ? [] : ["-m", "uvicorn", "app.main:app", "--host", API_HOST];
  backend = spawn(executable, [...args, "--port", String(API_PORT)], {
    cwd: bundled ? app.getPath("userData") : root,
    env,
    stdio: "pipe",
    windowsHide: true,
  });
  logs.write('backend', `startup pid=${backend.pid ?? 'unknown'}`);
  if (backend.stdout) logs.capture(backend.stdout, 'stdout');
  if (backend.stderr) logs.capture(backend.stderr, 'stderr');
  backend.on('spawn', () => lifecycle(`backend spawned pid=${backend?.pid}`));
  backend.on('error', (error: NodeJS.ErrnoException) => {
    lifecycle(`backend spawn error=${error.code ?? error.name}`);
    startupError = error;
  });
  backend.on("exit", (code, signal) => {
    lifecycle(`backend exit code=${code} signal=${signal}`);
    startupError = new Error(`本地后端已退出（${code ?? signal}），请检查端口 ${API_PORT} 是否被占用。`);
    if (code !== 0 && signal !== "SIGTERM") {
      console.error(`本地 FastAPI 已退出（code=${code}, signal=${signal ?? "none"}）`);
    }
  });
}

async function waitForBackend(): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (startupError) throw startupError;
    try {
      const response = await fetch(`http://${API_HOST}:${API_PORT}/api/health`, {
        signal: AbortSignal.timeout(3000), redirect: "error",
      });
      if (response.ok && (!bundled || (await response.json() as { instance?: string }).instance === instance)) {
        lifecycle(`health ready status=${response.status}`);
        return;
      }
      lifecycle(`health status=${response.status} instance mismatch or unavailable`);
    } catch (error) {
      lifecycle(`health pending ${(error as Error).name} ${(error as {cause?: NodeJS.ErrnoException}).cause?.code ?? ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`本地 API 在 30 秒内未就绪：http://${API_HOST}:${API_PORT}`);
}

// Electron's lock is scoped to userData. Windows named pipes span sessions;
// libuv requires the first pipe instance. Keep the listener until process exit.
function lockWindowsDesktop(): Promise<boolean> {
  const lock = createServer(socket => socket.destroy());
  return new Promise((resolve, reject) => {
    lock.once("error", (error: NodeJS.ErrnoException) => {
      if (["EADDRINUSE", "EACCES", "EPERM", "EBUSY"].includes(error.code ?? "")) resolve(false);
      else reject(error);
    });
    lock.listen(String.raw`\\.\pipe\editVMD.Desktop.Singleton`, () => resolve(true));
  });
}

let focusPending = false;
function focusMainWindow(): void {
  lifecycle('second instance: focus requested');
  if (!mainWindow || mainWindow.isDestroyed()) {
    focusPending = true;
    return;
  }
  focusPending = false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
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
  logs.watch(window, `http://${API_HOST}:${API_PORT}`);
  if (focusPending) focusMainWindow();
  window.webContents.on("preload-error", (_event, preloadPath, error) => {
    lifecycle(`preload failed ${error.name}`);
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

  const devUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    await window.loadURL(devUrl);
  } else {
    const index = join(app.getAppPath(), "dist", "index.html");
    if (!existsSync(index)) throw new Error(`找不到前端构建产物：${index}`);
    await window.loadFile(index);
  }
}

async function startDesktop(): Promise<void> {
  await app.whenReady();
  if (process.platform === "win32" && !(await lockWindowsDesktop())) {
    lifecycle('machine lock busy');
    await dialog.showMessageBox({
      type: "info", title: "editVMD",
      message: "此电脑上已有 editVMD 正在运行，请先关闭原窗口。",
    });
    app.quit();
    return;
  }
  lifecycle('instance lock acquired');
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

  try {
    startBackend();
    await createWindow();
  } catch (error) {
    console.error(error);
    const message = error instanceof Error ? error.message : String(error);
    lifecycle(`startup failed ${message}`);
    await dialog.showMessageBox({
      type: "error",
      title: "editVMD 启动失败",
      message: `启动未完成。日志位置：${logs.directory}`,
      detail: bundled ? `${message}\n\n请检查安装目录是否完整及端口 ${API_PORT} 是否可用。` : message,
    });
    app.quit();
  }
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
}

if (app.requestSingleInstanceLock()) {
  app.on("second-instance", focusMainWindow);
  void startDesktop().catch(error => {
    lifecycle(`initialization error ${error}`);
    dialog.showErrorBox("editVMD 启动失败", `${error}\n日志位置：${logs.directory}`);
    app.quit();
  });
} else {
  lifecycle('duplicate: exiting');
  app.quit();
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  lifecycle('quit requested');
  if (!backend || backend.killed || backend.exitCode !== null || backend.signalCode !== null) return;
  if (bundled && backend.pid) {
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const result = spawnSync(taskkill, ["/PID", String(backend.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 });
    lifecycle(`backend shutdown pid=${backend.pid} status=${result.status}`);
    if (result.status === 0) return;
  }
  backend.kill();
});
