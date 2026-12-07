// ============================================================================
// main.js — Главный процесс Electron-лаунчера DEAD HORIZON RP
// Встроенный локальный HTTP-сервер CEF (:27915) + SA-MP Query + запуск игры
// ============================================================================

const { app, BrowserWindow, ipcMain, dialog, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const { spawn, execFileSync } = require("child_process");
const { querySampServer } = require("./samp_query");
const depsManager = require("./deps_manager");

const SERVER_HOST = "5.182.4.101";
const SERVER_PORT = 8193;
const CEF_HTTP_PORT = Number(process.env.DH_CEF_PORT || 27915);

const CONFIG_PATH = path.join(app.getPath("userData"), "launcher-config.json");
const CRASH_LOG = path.join(app.getPath("userData"), "crash.log");

// Тихая смерть лаунчера не должна быть тихой: пишем причину в crash.log
function logCrash(tag, detail) {
  try {
    fs.appendFileSync(CRASH_LOG, `[${new Date().toISOString()}] ${tag}: ${detail}\n`, "utf8");
  } catch (_) {}
}

process.on("uncaughtException", (e) => logCrash("uncaughtException", (e && e.stack) || String(e)));
process.on("unhandledRejection", (e) => logCrash("unhandledRejection", (e && e.stack) || String(e)));


function getResourcePath(rel) {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, rel);
  }
  return path.join(__dirname, "..", rel);
}

// ----------------------------------------------------------------------------
// Конфигурация лаунчера и чтение/запись реестра SA-MP
// ----------------------------------------------------------------------------
function readSampRegistryName() {
  try {
    const out = execFileSync("reg.exe", ["query", "HKCU\\Software\\SAMP", "/v", "PlayerName"], { encoding: "utf8" });
    const m = out.match(/PlayerName\s+REG_SZ\s+(.+)/);
    return m ? m[1].trim() : "Survivor_RP";
  } catch (_) {
    return "Survivor_RP";
  }
}

function writeSampRegistry(gtaDir, nickname) {
  const exePath = depsManager.findGameExe(gtaDir) || path.join(gtaDir, "zombi.exe");
  try {
    execFileSync("reg.exe", ["add", "HKCU\\Software\\SAMP", "/v", "gta_sa_exe", "/t", "REG_SZ", "/d", exePath, "/f"]);
    execFileSync("reg.exe", ["add", "HKCU\\Software\\SAMP", "/v", "PlayerName", "/t", "REG_SZ", "/d", nickname, "/f"]);
  } catch (_) {}
}

function loadConfig() {
  const detected = depsManager.autoDetectGtaFolder();
  const defaults = {
    nickname: readSampRegistryName(),
    gtaPath: detected || ""
  };
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const saved = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      const merged = Object.assign(defaults, saved);
      if ((!merged.gtaPath || !depsManager.findGameExe(merged.gtaPath)) && detected) {
        merged.gtaPath = detected;
      }
      return merged;
    }
  } catch (_) {}
  return defaults;
}

function saveConfig(cfg) {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8");
  } catch (_) {}
}

// ----------------------------------------------------------------------------
// Встроенный локальный HTTP-сервер для раздачи CEF-интерфейсов (127.0.0.1:27915)
// ----------------------------------------------------------------------------
let cefServer = null;

function startLocalCefServer() {
  const uiDir = getResourcePath("cef_ui");
  const mime = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".json": "application/json; charset=utf-8"
  };

  cefServer = http.createServer((req, res) => {
    const cleanUrl = (req.url || "/").split("?")[0];
    const relFile = cleanUrl === "/" ? "index.html" : cleanUrl.replace(/^\/+/, "");
    const safePath = path.normalize(path.join(uiDir, relFile));

    if (!safePath.startsWith(uiDir) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const ext = path.extname(safePath).toLowerCase();
    res.writeHead(200, { "Content-Type": mime[ext] || "application/octet-stream", "Cache-Control": "no-cache" });
    fs.createReadStream(safePath).pipe(res);
  });

  cefServer.on("error", (err) => {
    console.warn("CEF local HTTP server warning:", err.message);
  });

  cefServer.listen(CEF_HTTP_PORT, "127.0.0.1");
}

// ----------------------------------------------------------------------------
// Проверка папки GTA и установка CEF-файлов
// ----------------------------------------------------------------------------
function inspectGtaFolder(gtaDir) {
  return depsManager.inspectAllDeps(gtaDir, getResourcePath(""));
}

function installCefIntoGta(gtaDir) {
  if (!gtaDir || !depsManager.findGameExe(gtaDir)) {
    return { ok: false, message: "В выбранной папке не найден zombi.exe / gta_sa.exe!" };
  }

  const binDir = getResourcePath("cef_binaries");
  const cefDir = path.join(gtaDir, "cef");
  fs.mkdirSync(cefDir, { recursive: true });

  const copies = [
    [path.join(binDir, "cef.asi"), path.join(gtaDir, "cef.asi")],
    [path.join(binDir, "dh_hidehud.asi"), path.join(gtaDir, "dh_hidehud.asi")],
    [path.join(binDir, "client.dll"), path.join(cefDir, "client.dll")],
    [path.join(binDir, "renderer.exe"), path.join(cefDir, "renderer.exe")]
  ];

  for (const [src, dst] of copies) {
    if (!fs.existsSync(src)) {
      return { ok: false, message: `Отсутствует файл сборки: ${path.basename(src)}` };
    }
    fs.copyFileSync(src, dst);
  }

  // Также копируем копию cef_ui внутрь <GTA>/cef/assets для автономного доступа
  const uiSrc = getResourcePath("cef_ui");
  const assetsDst = path.join(cefDir, "assets");
  fs.mkdirSync(assetsDst, { recursive: true });
  for (const f of fs.readdirSync(uiSrc)) {
    const srcPath = path.join(uiSrc, f);
    if (fs.statSync(srcPath).isFile()) {
      fs.copyFileSync(srcPath, path.join(assetsDst, f));
    }
  }

  const hasLibCef = fs.existsSync(path.join(cefDir, "libcef.dll"));
  return {
    ok: true,
    hasLibCef,
    message: hasLibCef
      ? "CEF-модуль и все интерфейсы успешно установлены в GTA SA!"
      : "Установлены cef.asi, client.dll, renderer.exe и UI-интерфейсы! Для рендера Chromium в игре также нужен libcef.dll (CEF 89) в папке cef/ и ASI Loader."
  };
}

// ----------------------------------------------------------------------------
// Создание окна Electron
// ----------------------------------------------------------------------------
let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    title: "ЗОНБЭ ГЭТЭА 6 — Zombi Launcher",
    icon: path.join(__dirname, "renderer", "zombi.ico"),
    width: 1280,
    height: 720,
    minWidth: 1180,
    minHeight: 680,
    center: true,
    show: true,
    frame: false,
    backgroundColor: "#0a0c10",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.webContents.on("did-finish-load", () => {
    mainWindow.show();
    mainWindow.restore();
    mainWindow.setAlwaysOnTop(true);
    mainWindow.focus();
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(false);
    }, 600);
  });

  mainWindow.webContents.on("did-fail-load", (_e, code, desc, url) => {
    console.error("FAIL LOAD:", code, desc, url);
  });

  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
}

app.whenReady().then(() => {
  app.on("render-process-gone", (_e, wc, details) => logCrash("render-process-gone", JSON.stringify(details)));
  app.on("child-process-gone", (_e, details) => logCrash("child-process-gone", JSON.stringify(details)));
  app.on("before-quit", () => logCrash("before-quit", "приложение выходит"));
  startLocalCefServer();
  createWindow();

  ipcMain.handle("window:minimize", () => mainWindow && mainWindow.minimize());
  ipcMain.handle("window:close", () => mainWindow && mainWindow.close());

  ipcMain.handle("config:get", () => {
    const cfg = loadConfig();
    return { ...cfg, server: `${SERVER_HOST}:${SERVER_PORT}`, cefUrl: `http://127.0.0.1:${CEF_HTTP_PORT}/index.html`, status: inspectGtaFolder(cfg.gtaPath) };
  });

  ipcMain.handle("config:save", (_evt, next) => {
    const cfg = Object.assign(loadConfig(), next);
    saveConfig(cfg);
    if (cfg.gtaPath && cfg.nickname) {
      writeSampRegistry(cfg.gtaPath, cfg.nickname);
    }
    return { ...cfg, status: inspectGtaFolder(cfg.gtaPath) };
  });

  ipcMain.handle("dialog:pickGta", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Выберите папку с вашей GTA San Andreas",
      properties: ["openDirectory"]
    });
    if (res.canceled || !res.filePaths.length) return null;
    const picked = res.filePaths[0];
    const cfg = Object.assign(loadConfig(), { gtaPath: picked });
    saveConfig(cfg);
    return { gtaPath: picked, status: inspectGtaFolder(picked) };
  });

  ipcMain.handle("server:query", async () => {
    return await querySampServer(SERVER_HOST, SERVER_PORT);
  });

  ipcMain.handle("cef:install", () => {
    const cfg = loadConfig();
    const res = installCefIntoGta(cfg.gtaPath);
    return { ...res, status: inspectGtaFolder(cfg.gtaPath) };
  });

  const emitProgress = (payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("deps:progress", payload);
    }
  };

  ipcMain.handle("deps:inspect", () => {
    const cfg = loadConfig();
    return inspectGtaFolder(cfg.gtaPath);
  });

  ipcMain.handle("deps:autoFindGta", () => {
    const found = depsManager.autoDetectGtaFolder();
    if (!found) {
      return { ok: false, message: "Установленная GTA San Andreas не найдена автоматически — укажите папку вручную." };
    }
    const cfg = Object.assign(loadConfig(), { gtaPath: found });
    saveConfig(cfg);
    return { ok: true, gtaPath: found, message: `Найдена копия GTA SA: ${found}`, status: inspectGtaFolder(found) };
  });

  ipcMain.handle("deps:installOne", async (_evt, depId, forceOnline) => {
    const cfg = loadConfig();
    const res = await depsManager.installDependency(depId, cfg.gtaPath, getResourcePath(""), emitProgress, Boolean(forceOnline));
    return { ...res, status: inspectGtaFolder(cfg.gtaPath) };
  });

  ipcMain.handle("deps:installAll", async () => {
    const cfg = loadConfig();
    const res = await depsManager.installAllMissing(cfg.gtaPath, getResourcePath(""), emitProgress);
    return { ...res, status: inspectGtaFolder(cfg.gtaPath) };
  });

  ipcMain.handle("deps:autoUpdate", async () => {
    const cfg = loadConfig();
    const res = await depsManager.checkAndAutoUpdate(cfg.gtaPath, getResourcePath(""), emitProgress);
    return { ...res, status: inspectGtaFolder(cfg.gtaPath) };
  });

  ipcMain.handle("deps:cancel", () => {
    depsManager.cancelActiveDownload();
    return { ok: true };
  });

  ipcMain.handle("deps:repair", async (_evt, mode) => {
    const cfg = loadConfig();
    const res = await depsManager.repairGame(cfg.gtaPath, mode || "quick", getResourcePath(""), emitProgress);
    return { ...res, status: inspectGtaFolder(cfg.gtaPath) };
  });

  ipcMain.handle("game:launch", () => {
    const cfg = loadConfig();
    const nick = (cfg.nickname || "").trim();
    if (!/^[A-Za-z0-9_\[\]\(\)\$@\.=]{3,20}$/.test(nick)) {
      return { ok: false, message: "Некорректный никнейм (3–20 символов, латиница/цифры/_)." };
    }

    const status = inspectGtaFolder(cfg.gtaPath);
    if (!status.hasGtaExe) {
      return { ok: false, message: "В выбранной папке не найден zombi.exe / gta_sa.exe!" };
    }
    if (!status.hasSampExe || !status.hasSampDll) {
      return { ok: false, message: "В папке GTA не установлен клиент SA-MP 0.3.7 (samp.exe / samp.dll)!" };
    }

    writeSampRegistry(cfg.gtaPath, nick);

    // Завершаем зависшие старые процессы zombi.exe / gta_sa.exe / renderer.exe, чтобы не было краша 0x00746929
    try { execFileSync("taskkill.exe", ["/F", "/IM", "zombi.exe", "/IM", "gta_sa.exe", "/IM", "renderer.exe"], { stdio: "ignore" }); } catch (_) {}

    // Подстраховка: копируем встроенный ASI-модуль ТОЛЬКО если нет ни zombi_core.asi, ни dh_hidehud.asi
    try {
      const asiCustom = path.join(cfg.gtaPath, "zombi_core.asi");
      const asiDst = path.join(cfg.gtaPath, "dh_hidehud.asi");
      const asiSrc = path.join(getResourcePath("cef_binaries"), "dh_hidehud.asi");
      if (!fs.existsSync(asiCustom) && !fs.existsSync(asiDst) && fs.existsSync(asiSrc)) {
        fs.copyFileSync(asiSrc, asiCustom);
      }

      const txdDir = path.join(cfg.gtaPath, "models", "txd");
      const loadDst = path.join(txdDir, "dh_load.txd");
      const loadSrc = path.join(getResourcePath("cef_binaries"), "dh_load.txd");
      if (!fs.existsSync(loadDst) && fs.existsSync(loadSrc)) {
        fs.mkdirSync(txdDir, { recursive: true });
        fs.copyFileSync(loadSrc, loadDst);
      }
    } catch (_) {}

    const sampExe = path.join(cfg.gtaPath, "samp.exe");
    const child = spawn(sampExe, [`${SERVER_HOST}:${SERVER_PORT}`, `-n${nick}`], {
      cwd: cfg.gtaPath,
      detached: true,
      stdio: "ignore"
    });
    child.unref();

    return { ok: true, message: `Запускаем SA-MP 0.3.7 под ником ${nick} на ${SERVER_HOST}:${SERVER_PORT}...` };
  });

  ipcMain.handle("shell:openFolder", (_evt, folder) => {
    if (folder && fs.existsSync(folder)) shell.openPath(folder);
  });
});

app.on("window-all-closed", () => {
  logCrash("window-all-closed", "все окна закрыты — выходим");
  if (cefServer) {
    try { cefServer.close(); } catch (_) {}
  }
  app.quit();
});
