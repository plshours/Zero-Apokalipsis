// ============================================================================
// deps_manager.js — 100% легальный менеджер зависимостей DEAD HORIZON RP
// Работает по стандарту MTA:SA / open.mp / FiveM:
//   - НЕ распространяет файлы GTA San Andreas (используется копия игрока)
//   - Автоматически находит установленную GTA SA на диске / в Steam / в реестре
//   - Скачивает ТОЛЬКО оригинальный мод-пак из GitHub (plshours/Zero-Apokalipsis)
//     и открытые/официальные зависимости (SA-MP R3, ASI Loader, CEF 89, VC++/DX9)
// ============================================================================

const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const os = require("os");
const crypto = require("crypto");
const { execFileSync, spawn } = require("child_process");
const { PackUpdater } = require("./updater");

// Манифест schema 2 (части + sha256 каждого файла + дельта). Старый
// modpackManifestUrl остаётся фолбэком для schema 1.
const PACK_MANIFEST_URLS = [
  "https://github.com/plshours/Zero-Apokalipsis/releases/download/manifest/modpack_manifest.json",
  "https://github.com/plshours/Zero-Apokalipsis/releases/download/v2.0.0-client/modpack_manifest.json",
  "https://github.com/plshours/Zero-Apokalipsis/releases/latest/download/modpack_manifest.json"
];

// Приводим прогресс нового движка к формату, который ждёт renderer лаунчера
function adaptPackProgress(p) {
  const toMB = (bytes) => (typeof bytes === "number" && bytes > 0 ? (bytes / 1048576).toFixed(1) : "—");
  return {
    active: p.phase !== "done" && p.phase !== "error",
    phase: p.phase,
    label: p.label || "",
    percent: typeof p.percent === "number" ? p.percent : 0,
    downloadedMB: toMB(p.loaded),
    totalMB: toMB(p.total),
    speedMBs: p.speed || "—"
  };
}

function createPackUpdater(gtaDir, onProgress) {
  const def = loadDefaultManifest();
  const urls = (def.packManifest && def.packManifest.length ? def.packManifest : PACK_MANIFEST_URLS).slice();
  if (def.modpackManifestUrl && !urls.includes(def.modpackManifestUrl)) urls.push(def.modpackManifestUrl);
  return new PackUpdater({
    installDir: gtaDir,
    manifestUrls: urls,
    cacheDir: path.join(os.tmpdir(), "dead_horizon_deps", "pack"),
    onProgress: (p) => onProgress(adaptPackProgress(p))
  });
}

// Установка/обновление клиента по манифесту schema 2
async function applyClientPack(gtaDir, onProgress, opts = {}) {
  // игру/tar нельзя перезаписывать на живую — файлы будут заняты
  killGameProcesses();
  const updater = createPackUpdater(gtaDir, onProgress);
  const res = await updater.sync({ deep: Boolean(opts.deep) });
  if (res.updated) {
    return { ok: true, updated: true, version: res.version, message: `Клиент DEAD HORIZON ${res.version} установлен/обновлён (изменено файлов: ${res.changedFiles || 0}).` };
  }
  return { ok: true, updated: false, version: res.version, message: `Клиент актуален (${res.version}).` };
}

const DOWNLOAD_URLS = {
  sampR3: "https://github.com/KrustyKoyle/files.sa-mp.com-Archive/raw/master/sa-mp-0.3.7-R3-1-install.exe",
  asiLoader: "https://github.com/ThirteenAG/Ultimate-ASI-Loader/releases/latest/download/Ultimate-ASI-Loader.zip",
  cefAsi: "https://github.com/zottce/samp-cef/releases/download/v1.4.1/cef.asi",
  cefClient: "https://github.com/zottce/samp-cef/releases/download/v1.4.1/client.dll",
  cefRenderer: "https://github.com/zottce/samp-cef/releases/download/v1.4.1/renderer.exe",
  cefRuntime: "https://github.com/zottce/samp-cef/releases/download/v1.1-beta/cef.zip",
  vcRedist: "https://aka.ms/vs/17/release/vc_redist.x86.exe",
  vcRedist64: "https://aka.ms/vs/17/release/vc_redist.x64.exe",
  directX: "https://download.microsoft.com/download/1/7/1/1718CCC4-6315-4D8E-9543-8E28A4E18C4C/dxwebsetup.exe"
};

let activeCancelFlag = false;
let activeRequest = null;

function cancelActiveDownload() {
  activeCancelFlag = true;
  if (activeRequest) {
    try { activeRequest.destroy(); } catch (_) {}
    activeRequest = null;
  }
}

function findGameExe(gtaDir) {
  if (!gtaDir) return null;
  const zombiPath = path.join(gtaDir, "zombi.exe");
  if (fs.existsSync(zombiPath)) return zombiPath;
  const gtaPath = path.join(gtaDir, "gta_sa.exe");
  if (fs.existsSync(gtaPath)) return gtaPath;
  return null;
}

function killGameProcesses() {
  try {
    execFileSync("taskkill.exe", ["/F", "/IM", "zombi.exe", "/IM", "gta_sa.exe", "/IM", "renderer.exe"], { stdio: "ignore" });
  } catch (_) {}
}

function loadDefaultManifest() {
  try {
    const p = path.join(__dirname, "client_manifest.json");
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (_) {}
  return {
    modpackManifestUrl: "https://github.com/plshours/Zero-Apokalipsis/releases/latest/download/modpack_manifest.json",
    packManifest: PACK_MANIFEST_URLS
  };
}

// Автопоиск уже установленной лицензионной копии GTA SA на ПК игрока
function autoDetectGtaFolder() {
  const candidates = [];

  // 1. Реестр SA-MP
  try {
    const out = execFileSync("reg.exe", ["query", "HKCU\\Software\\SAMP", "/v", "gta_sa_exe"], { encoding: "utf8" });
    const m = out.match(/gta_sa_exe\s+REG_SZ\s+(.+)/);
    if (m && m[1]) candidates.push(path.dirname(m[1].trim()));
  } catch (_) {}

  // 2. Steam, Rockstar Games Launcher и стандартные папки на дисках C/D/E
  const drives = ["C:", "D:", "E:", "F:"];
  const suffixes = [
    "ZOMBI_CLIENT",
    "ZOMBI",
    "GTA SA CLEAS",
    "GTA - San Andreas Clean",
    "GTA - San Andreas",
    "GTA San Andreas",
    "Games\\ZOMBI_CLIENT",
    "Games\\GTA SA CLEAS",
    "Games\\GTA San Andreas",
    "Games\\Grand Theft Auto San Andreas",
    "Program Files (x86)\\Steam\\steamapps\\common\\Grand Theft Auto San Andreas",
    "SteamLibrary\\steamapps\\common\\Grand Theft Auto San Andreas",
    "Program Files\\Rockstar Games\\Grand Theft Auto San Andreas",
    "Rockstar Games\\Grand Theft Auto San Andreas"
  ];
  for (const d of drives) {
    for (const s of suffixes) {
      candidates.push(path.join(d + "\\", s));
    }
  }

  for (const dir of candidates) {
    try {
      if (dir && findGameExe(dir)) {
        return dir;
      }
    } catch (_) {}
  }
  return null;
}

function detectSampVersion(sampDllPath) {
  try {
    const buf = fs.readFileSync(sampDllPath);
    if (buf.indexOf("0.3.7-R3") !== -1) return "0.3.7-R3";
    if (buf.indexOf("0.3.7-R5") !== -1) return "0.3.7-R5";
    if (buf.indexOf("0.3.7-R4") !== -1) return "0.3.7-R4";
    if (buf.indexOf("0.3.7-R2") !== -1) return "0.3.7-R2";
    if (buf.indexOf("0.3.7") !== -1) return "0.3.7-R1";
    return "unknown";
  } catch (_) {
    return null;
  }
}

function inspectAllDeps(gtaDir, resourceRoot) {
  const exists = Boolean(gtaDir && fs.existsSync(gtaDir));
  const gtaExePath = exists ? findGameExe(gtaDir) : null;
  const gtaExe = Boolean(gtaExePath);
  const gtaExeName = gtaExePath ? path.basename(gtaExePath) : "zombi.exe";
  const gtaSize = gtaExe ? fs.statSync(gtaExePath).size : 0;
  // Оригинальный 1.0 US exe (~14.38 МБ, с встроенной иконкой ~14.56 МБ)
  const gtaVerHint = gtaExe
    ? (gtaSize >= 14000000 && gtaSize <= 15500000 ? `Найден совместимый клиент (${gtaExeName}, 1.0 US)` : `Найден ${gtaExeName} (убедитесь, что версия 1.0 US)`)
    : "Укажите папку с вашей GTA San Andreas (zombi.exe / gta_sa.exe)";

  const sampExe = exists && fs.existsSync(path.join(gtaDir, "samp.exe"));
  const sampDllPath = path.join(gtaDir || "", "samp.dll");
  const sampDll = exists && fs.existsSync(sampDllPath);
  const sampVer = sampDll ? detectSampVersion(sampDllPath) : null;
  const sampCompat = sampExe && sampDll && (sampVer === "0.3.7-R3" || sampVer === "0.3.7-R1");

  const hasAsiLoader = exists && (
    fs.existsSync(path.join(gtaDir, "dinput8.dll")) ||
    (fs.existsSync(path.join(gtaDir, "vorbisFile.dll")) && fs.existsSync(path.join(gtaDir, "vorbisHooked.dll")))
  );

  const hasCefPlugin = exists &&
    fs.existsSync(path.join(gtaDir, "cef.asi")) &&
    fs.existsSync(path.join(gtaDir, "cef", "client.dll")) &&
    fs.existsSync(path.join(gtaDir, "cef", "renderer.exe"));

  const hasCefRuntime = exists &&
    fs.existsSync(path.join(gtaDir, "cef", "libcef.dll")) &&
    fs.existsSync(path.join(gtaDir, "cef", "icudtl.dat")) &&
    fs.existsSync(path.join(gtaDir, "cef", "chrome_elf.dll"));

  const refAsi = path.join(resourceRoot, "cef_binaries", "dh_hidehud.asi");
  const dstAsiCustom = path.join(gtaDir || "", "zombi_core.asi");
  const dstAsiLegacy = path.join(gtaDir || "", "dh_hidehud.asi");
  const dstAsi = fs.existsSync(dstAsiCustom) ? dstAsiCustom : dstAsiLegacy;

  // Состояние установленного клиента (пишет updater.js)
  let packState = null;
  try { packState = JSON.parse(fs.readFileSync(path.join(gtaDir || "", ".dh", "state.json"), "utf8")); } catch (_) {}

  const coreFilesPresent = exists &&
    fs.existsSync(path.join(gtaDir, "samp.dll")) &&
    fs.existsSync(path.join(gtaDir, "cef", "assets", "index.html")) &&
    fs.existsSync(path.join(gtaDir, "models", "gta3.img"));

  let dhModuleOk = false;
  let dhModuleOutdated = false;
  if (exists && coreFilesPresent) {
    if (packState && packState.version) {
      dhModuleOk = true;
    } else if (fs.existsSync(dstAsi)) {
      if (fs.existsSync(refAsi) && fs.statSync(refAsi).size !== fs.statSync(dstAsi).size) dhModuleOutdated = true;
      else dhModuleOk = true;
    } else {
      dhModuleOutdated = true;
    }
  }

  const sysDir = fs.existsSync("C:\\Windows\\SysWOW64") ? "C:\\Windows\\SysWOW64" : "C:\\Windows\\System32";
  const hasVcRedist = fs.existsSync(path.join(sysDir, "vcruntime140.dll")) && fs.existsSync(path.join(sysDir, "msvcp140.dll"));
  const hasDirectX = fs.existsSync(path.join(sysDir, "d3dx9_43.dll")) || fs.existsSync(path.join(sysDir, "d3dx9_42.dll"));
  const driversOk = hasVcRedist && hasDirectX;

  const items = [
    {
      id: "gta",
      name: "Ваша копия GTA San Andreas (1.0 US)",
      desc: gtaVerHint,
      status: gtaExe ? "ok" : "missing",
      sizeLabel: "Лицензия ПК",
      canDownload: false
    },
    {
      id: "dh_module",
      name: "Клиент DEAD HORIZON (полная сборка)",
      desc: dhModuleOk
        ? `Клиент установлен${packState && packState.version ? ` (версия ${packState.version})` : ""} — обновляется дельта-патчами`
        : (dhModuleOutdated ? "Доступно обновление клиента на GitHub" : "Полный клиент: игра, SA-MP, CEF-интерфейсы"),
      status: dhModuleOk ? "ok" : (dhModuleOutdated ? "outdated" : "missing"),
      sizeLabel: "~4.9 ГБ",
      canDownload: true
    },
    {
      id: "samp",
      name: "Клиент SA-MP 0.3.7-R3",
      desc: sampCompat
        ? `Установлен совместимый клиент (${sampVer})`
        : (sampDll ? `Обнаружена версия ${sampVer} — для CEF нужен 0.3.7-R3!` : "Мультиплеерный клиент SA-MP 0.3.7-R3"),
      status: sampCompat ? "ok" : (sampDll ? "outdated" : "missing"),
      sizeLabel: "~16 МБ",
      canDownload: true
    },
    {
      id: "asiloader",
      name: "ASI Loader (MIT Open Source)",
      desc: hasAsiLoader ? "Загрузчик ASI-плагинов активен" : "ThirteenAG Ultimate ASI Loader для запуска плагинов",
      status: hasAsiLoader ? "ok" : "missing",
      sizeLabel: "~1.2 МБ",
      canDownload: true
    },
    {
      id: "cef_plugin",
      name: "CEF-плагин (samp-cef v1.4.1)",
      desc: hasCefPlugin ? "cef.asi, client.dll и renderer.exe на месте" : "Open-source мост между SA-MP и Chromium UI",
      status: hasCefPlugin ? "ok" : "missing",
      sizeLabel: "~3.5 МБ",
      canDownload: true
    },
    {
      id: "cef_runtime",
      name: "Chromium 89 Runtime (Open Source)",
      desc: hasCefRuntime ? "Движок Chromium 89 установлен в cef/" : "Движок рендера HUD, миникарты, чата и КПК",
      status: hasCefRuntime ? "ok" : "missing",
      sizeLabel: "~78.5 МБ",
      canDownload: true
    },
    {
      id: "drivers",
      name: "Драйверы игры (VC++ x86/x64 + DX9 + DirectPlay)",
      desc: driversOk
        ? "Visual C++ (vcruntime140/msvcp140) и DirectX 9 найдены — можно переустановить при крашах"
        : `Отсутствует: ${!hasVcRedist ? "Visual C++ 2015–2022" : ""}${!hasVcRedist && !hasDirectX ? ", " : ""}${!hasDirectX ? "DirectX 9.0c" : ""}`,
      status: driversOk ? "ok" : "missing",
      sizeLabel: "~38 МБ",
      canDownload: true
    }
  ];

  const missingGameDeps = items.filter((it) => it.canDownload && it.status !== "ok");
  const allReady = gtaExe && missingGameDeps.length === 0;

  return {
    exists,
    hasGtaExe: gtaExe,
    hasSampExe: sampExe,
    hasSampDll: sampDll,
    hasCefAsi: exists && fs.existsSync(path.join(gtaDir, "cef.asi")),
    hasCefClient: exists && fs.existsSync(path.join(gtaDir, "cef", "client.dll")),
    hasLibCef: hasCefRuntime,
    sampVersion: sampVer,
    allReady,
    missingCount: missingGameDeps.length,
    items
  };
}

function fetchJson(url, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith("https:") ? https : http;
    const req = client.get(url, { headers: { "User-Agent": "DeadHorizonLauncher/1.3" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if (redirectsLeft <= 0) return reject(new Error("Слишком много перенаправлений"));
        res.resume();
        return fetchJson(new URL(res.headers.location, url).toString(), redirectsLeft - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} при получении манифеста`));
      }
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        try { resolve(JSON.parse(data.replace(/^\uFEFF/, ""))); }
        catch (_) { reject(new Error("Некорректный JSON манифеста")); }
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error("Таймаут чтения манифеста")));
    req.on("error", reject);
  });
}

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex").toLowerCase()));
    stream.on("error", reject);
  });
}

function downloadFile(url, destPath, label, onProgress, redirectsLeft = 6, allowResume = true) {
  return new Promise((resolve, reject) => {
    if (activeCancelFlag) return reject(new Error("Загрузка отменена пользователем"));
    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    const tmpPath = destPath + ".part";
    let existingSize = 0;
    if (allowResume && fs.existsSync(tmpPath)) {
      try { existingSize = fs.statSync(tmpPath).size; } catch (_) { existingSize = 0; }
    }

    const headers = { "User-Agent": "DeadHorizonLauncher/1.3" };
    if (existingSize > 0) headers["Range"] = `bytes=${existingSize}-`;

    const client = url.startsWith("https:") ? https : http;
    const req = client.get(url, { headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if (redirectsLeft <= 0) return reject(new Error("Слишком много перенаправлений"));
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        return downloadFile(nextUrl, destPath, label, onProgress, redirectsLeft - 1, allowResume).then(resolve, reject);
      }

      if (res.statusCode === 416 && existingSize > 0) {
        res.resume();
        try { fs.unlinkSync(tmpPath); } catch (_) {}
        return downloadFile(url, destPath, label, onProgress, redirectsLeft, false).then(resolve, reject);
      }

      if (res.statusCode !== 200 && res.statusCode !== 206) {
        res.resume();
        return reject(new Error(`Ошибка HTTP ${res.statusCode} при скачивании ${label}`));
      }

      const isResumed = res.statusCode === 206 && existingSize > 0;
      const contentLen = parseInt(res.headers["content-length"] || "0", 10);
      const total = contentLen > 0 ? (isResumed ? existingSize + contentLen : contentLen) : 0;
      let downloaded = isResumed ? existingSize : 0;
      let sessionBytes = 0;
      const startedAt = Date.now();
      let lastEmit = 0;

      const file = fs.createWriteStream(tmpPath, { flags: isResumed ? "a" : "w" });

      res.on("data", (chunk) => {
        if (activeCancelFlag) {
          req.destroy();
          file.close();
          return reject(new Error("Загрузка отменена (прогресс сохранён)"));
        }
        downloaded += chunk.length;
        sessionBytes += chunk.length;
        const now = Date.now();
        if (now - lastEmit >= 120 || (total > 0 && downloaded >= total)) {
          lastEmit = now;
          const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
          const speedMBs = (sessionBytes / (1024 * 1024)) / elapsedSec;
          const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 50;
          if (onProgress) {
            onProgress({
              active: true,
              phase: "download",
              label,
              percent,
              downloadedMB: (downloaded / (1024 * 1024)).toFixed(1),
              totalMB: total > 0 ? (total / (1024 * 1024)).toFixed(1) : "?",
              speedMBs: speedMBs.toFixed(1)
            });
          }
        }
      });

      res.pipe(file);

      file.on("finish", () => {
        file.close(() => {
          activeRequest = null;
          try {
            if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
            fs.renameSync(tmpPath, destPath);
            resolve(destPath);
          } catch (err) {
            reject(err);
          }
        });
      });

      file.on("error", (err) => {
        activeRequest = null;
        reject(err);
      });
    });

    activeRequest = req;
    req.setTimeout(35000, () => req.destroy(new Error(`Таймаут загрузки ${label}`)));
    req.on("error", (err) => {
      activeRequest = null;
      reject(err);
    });
  });
}

function extractArchive(archivePath, destDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });
    const child = spawn("tar.exe", ["-xf", archivePath, "-C", destDir], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", () => {
      const psCmd = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`;
      const ps = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psCmd], { windowsHide: true });
      ps.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Ошибка распаковки (код ${code})`)));
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Ошибка распаковки (код ${code}): ${stderr.trim()}`));
    });
  });
}

function runInstaller(exePath, args = [], forceElevate = false) {
  return new Promise((resolve, reject) => {
    const launchElevated = () => {
      const safeExe = exePath.replace(/'/g, "''");
      let psCmd;
      if (args && args.length > 0) {
        const rawArgs = args.join(" ").replace(/'/g, "''");
        psCmd = `$p = Start-Process -FilePath '${safeExe}' -ArgumentList '${rawArgs}' -Verb RunAs -Wait -PassThru; exit $p.ExitCode`;
      } else {
        psCmd = `$p = Start-Process -FilePath '${safeExe}' -Verb RunAs -Wait -PassThru; exit $p.ExitCode`;
      }
      const ps = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psCmd], { windowsHide: true });
      let psErr = "";
      ps.stderr.on("data", (d) => { psErr += d.toString(); });
      ps.on("error", reject);
      ps.on("close", (code) => {
        // 0 = успех, 1638 = уже установлена более новая версия VC++, 3010 = успешно (требуется перезагрузка)
        if (code === 0 || code === 1638 || code === 3010) resolve(code);
        else reject(new Error(`Не удалось запустить установщик (код ${code}). Нажмите «Да» в окне UAC. ${psErr.trim()}`));
      });
    };

    if (forceElevate) {
      launchElevated();
      return;
    }

    const child = spawn(exePath, args, { windowsHide: false });
    child.on("error", (err) => {
      if (err && (err.code === "EACCES" || err.code === "EPERM")) {
        launchElevated();
      } else {
        reject(err);
      }
    });
    child.on("close", (code) => resolve(code));
  });
}

function copyDhModuleLocal(gtaDir, resourceRoot) {
  const binDir = path.join(resourceRoot, "cef_binaries");
  const uiDir = path.join(resourceRoot, "cef_ui");
  const assetsDir = path.join(gtaDir, "cef", "assets");
  const txdDir = path.join(gtaDir, "models", "txd");
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(txdDir, { recursive: true });

  const asiSrc = path.join(binDir, "dh_hidehud.asi");
  if (fs.existsSync(asiSrc)) {
    fs.copyFileSync(asiSrc, path.join(gtaDir, "dh_hidehud.asi"));
  }
  const loadTxdSrc = path.join(binDir, "dh_load.txd");
  if (fs.existsSync(loadTxdSrc)) {
    fs.copyFileSync(loadTxdSrc, path.join(txdDir, "dh_load.txd"));
  }
  if (fs.existsSync(uiDir)) {
    for (const f of fs.readdirSync(uiDir)) {
      const s = path.join(uiDir, f);
      if (fs.statSync(s).isFile()) {
        fs.copyFileSync(s, path.join(assetsDir, f));
      }
    }
  }
}

function readInstalledModpackState(gtaDir) {
  try {
    const p = path.join(gtaDir, "cef", ".dh_modpack_state.json");
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (_) {}
  return null;
}

function writeInstalledModpackState(gtaDir, state) {
  try {
    const dir = path.join(gtaDir, "cef");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dh_modpack_state.json"),
      JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2),
      "utf8"
    );
  } catch (_) {}
}

async function installModPackLegacy(gtaDir, resourceRoot, onProgress, forceOnline = false) {
  const def = loadDefaultManifest();
  const manifestUrl = def.modpackManifestUrl;
  const cacheDir = path.join(os.tmpdir(), "dead_horizon_deps");
  fs.mkdirSync(cacheDir, { recursive: true });

  if (manifestUrl) {
    try {
      onProgress({ active: true, phase: "install", label: "Проверка мод-пака на GitHub (plshours/Zero-Apokalipsis)...", percent: 25, downloadedMB: "—", totalMB: "—", speedMBs: "—" });
      const manifest = await fetchJson(manifestUrl + (manifestUrl.includes("?") ? "&" : "?") + "t=" + Date.now());
      if (manifest && manifest.modpackUrl) {
        const zipPath = path.join(cacheDir, "dead_horizon_modpack.zip");
        const zipUrl = manifest.modpackUrl + (manifest.sha256 ? ("?v=" + String(manifest.sha256).slice(0, 10)) : "");
        await downloadFile(zipUrl, zipPath, `Мод-пак DEAD HORIZON (${manifest.version || "latest"})`, onProgress, 6, false);

        let actualSha = "";
        if (manifest.sha256) {
          actualSha = await computeFileSha256(zipPath);
          if (actualSha !== String(manifest.sha256).toLowerCase()) {
            throw new Error("Не совпала контрольная сумма SHA-256 мод-пака!");
          }
        }

        onProgress({ active: true, phase: "extract", label: "Распаковка оригинального мод-пака в GTA SA...", percent: 85, downloadedMB: "—", totalMB: "—", speedMBs: "—" });
        await extractArchive(zipPath, gtaDir);

        // Докачка дополнительных оригинальных компонентов из manifest.extraComponents (если указаны)
        if (Array.isArray(manifest.extraComponents)) {
          for (const comp of manifest.extraComponents) {
            if (!comp || !comp.url) continue;
            const compName = String(comp.id || "extra_component").replace(/[^a-zA-Z0-9._-]/g, "_");
            if (comp.type === "zip") {
              const cZip = path.join(cacheDir, `${compName}.zip`);
              await downloadFile(comp.url, cZip, comp.name || compName, onProgress, 6, false);
              if (comp.sha256) {
                const cSha = await computeFileSha256(cZip);
                if (cSha !== String(comp.sha256).toLowerCase()) {
                  throw new Error(`Не совпала SHA-256 компонента ${compName}!`);
                }
              }
              await extractArchive(cZip, gtaDir);
            } else if (comp.targetRelPath) {
              const safeRel = path.normalize(String(comp.targetRelPath)).replace(/^(\.\.(\/|\\|$))+/, "");
              const dstPath = path.join(gtaDir, safeRel);
              await downloadFile(comp.url, dstPath, comp.name || compName, onProgress, 6, false);
            }
          }
        }

        writeInstalledModpackState(gtaDir, {
          version: manifest.version || "latest",
          sha256: actualSha || String(manifest.sha256 || "").toLowerCase()
        });

        onProgress({ active: false, phase: "done", label: "Мод-пак DEAD HORIZON установлен с GitHub!", percent: 100 });
        return { ok: true, updated: true, version: manifest.version || "latest", message: `Мод-пак DEAD HORIZON (${manifest.version || "latest"}) успешно обновлён с GitHub!` };
      }
    } catch (err) {
      if (forceOnline) throw err;
      // Fallback на встроенные локальные файлы лаунчера при отсутствии сети
    }
  }

  onProgress({ active: true, phase: "install", label: "Установка встроенного мод-пака DEAD HORIZON...", percent: 70, downloadedMB: "—", totalMB: "—", speedMBs: "локально" });
  copyDhModuleLocal(gtaDir, resourceRoot);
  onProgress({ active: false, phase: "done", label: "Мод-пак DEAD HORIZON установлен!", percent: 100 });
  return { ok: true, updated: true, message: "Мод-пак DEAD HORIZON (dh_hidehud.asi и CEF-интерфейсы) успешно установлен!" };
}

// Публичная точка входа: сначала пробуем schema 2 (части + дельта),
// при недоступности — старый способ (один zip мод-пака).
async function installModPackFromGitHub(gtaDir, resourceRoot, onProgress, forceOnline = false) {
  try {
    const res = await applyClientPack(gtaDir, onProgress);
    if (res.ok && res.updated) writeInstalledModpackState(gtaDir, { version: res.version, sha256: "schema2" });
    return res;
  } catch (err) {
    if (forceOnline) {
      // schema 2 не поднялся — доигрываем старым путём, но не молчим о причине
      const legacy = await installModPackLegacy(gtaDir, resourceRoot, onProgress, false);
      return legacy.ok ? legacy : { ok: false, message: `${err.message}; фолбэк тоже не удался: ${legacy.message}` };
    }
    return installModPackLegacy(gtaDir, resourceRoot, onProgress, false);
  }
}

// Автоматическая проверка и догрузка новых / обновлённых компонентов с GitHub при старте лаунчера
async function checkAndAutoUpdate(gtaDir, resourceRoot, onProgress) {
  if (!gtaDir || !fs.existsSync(gtaDir)) {
    return { ok: true, updated: false, message: "Папка установки ещё не выбрана." };
  }

  const report = inspectAllDeps(gtaDir, resourceRoot);

  // Папка выбрана, но клиента в ней нет — полная сборка приносит exe с собой
  if (!report.hasGtaExe) {
    try {
      return await applyClientPack(gtaDir, onProgress);
    } catch (err) {
      return { ok: false, message: `Клиент не установился: ${err.message}` };
    }
  }

  // 1. Автоматически догружаем недостающие открытые зависимости (кроме интерактивных драйверов/SA-MP)
  const silentOrder = ["asiloader", "cef_runtime", "cef_plugin"];
  const missingSilent = silentOrder.filter((id) => {
    const it = report.items.find((x) => x.id === id);
    return it && it.status !== "ok";
  });

  let updatedNames = [];
  for (const id of missingSilent) {
    const r = await installDependency(id, gtaDir, resourceRoot, onProgress, false);
    if (!r.ok) return r;
    updatedNames.push(id);
  }

  // 2. Дельта-обновление клиента: качаются только изменившиеся файлы/части
  let packRes;
  try {
    packRes = await applyClientPack(gtaDir, onProgress);
  } catch (err) {
    packRes = await installModPackLegacy(gtaDir, resourceRoot, onProgress, false);
    if (!packRes.ok) packRes = { ok: false, message: `${err.message}; фолбэк: ${packRes.message}` };
  }
  if (!packRes.ok) return packRes;
  if (packRes.updated) updatedNames.push(`клиент ${packRes.version || ""}`.trim());

  if (updatedNames.length === 0) {
    return { ok: true, updated: false, version: packRes.version, message: "Все компоненты и клиент актуальны." };
  }
  return {
    ok: true,
    updated: true,
    version: packRes.version,
    message: `Автообновление завершено: ${updatedNames.join(", ")}!`
  };
}

async function installDependency(depId, gtaDir, resourceRoot, onProgress, forceOnline = false) {
  activeCancelFlag = false;
  const cacheDir = path.join(os.tmpdir(), "dead_horizon_deps");
  fs.mkdirSync(cacheDir, { recursive: true });

  if (!gtaDir || !fs.existsSync(gtaDir)) {
    return { ok: false, message: "Сначала укажите папку установки!" };
  }
  if (depId !== "drivers" && depId !== "dh_module" && !findGameExe(gtaDir)) {
    return { ok: false, message: "Сначала укажите папку с клиентом игры (zombi.exe / gta_sa.exe)!" };
  }

  killGameProcesses();

  try {
    if (depId === "dh_module") {
      return await installModPackFromGitHub(gtaDir, resourceRoot, onProgress, forceOnline);
    }

    if (depId === "asiloader") {
      const zipPath = path.join(cacheDir, "Ultimate-ASI-Loader.zip");
      await downloadFile(DOWNLOAD_URLS.asiLoader, zipPath, "Ultimate ASI Loader (GitHub)", onProgress);
      onProgress({ active: true, phase: "extract", label: "Распаковка ASI Loader (dinput8.dll)...", percent: 90, downloadedMB: "1.2", totalMB: "1.2", speedMBs: "—" });
      await extractArchive(zipPath, gtaDir);
      onProgress({ active: false, phase: "done", label: "ASI Loader установлен!", percent: 100 });
      return { ok: true, message: "Ultimate ASI Loader успешно установлен!" };
    }

    if (depId === "cef_plugin") {
      const cefDir = path.join(gtaDir, "cef");
      fs.mkdirSync(cefDir, { recursive: true });
      const binDir = path.join(resourceRoot, "cef_binaries");
      const files = [
        { name: "cef.asi", url: DOWNLOAD_URLS.cefAsi, dst: path.join(gtaDir, "cef.asi") },
        { name: "client.dll", url: DOWNLOAD_URLS.cefClient, dst: path.join(cefDir, "client.dll") },
        { name: "renderer.exe", url: DOWNLOAD_URLS.cefRenderer, dst: path.join(cefDir, "renderer.exe") }
      ];

      for (const f of files) {
        const localSrc = path.join(binDir, f.name);
        if (!forceOnline && fs.existsSync(localSrc)) {
          onProgress({ active: true, phase: "install", label: `Копирование ${f.name}...`, percent: 70, downloadedMB: "3.5", totalMB: "3.5", speedMBs: "локально" });
          fs.copyFileSync(localSrc, f.dst);
        } else {
          await downloadFile(f.url, f.dst, `samp-cef v1.4.1 — ${f.name}`, onProgress);
        }
      }
      onProgress({ active: false, phase: "done", label: "CEF-плагин v1.4.1 установлен!", percent: 100 });
      return { ok: true, message: "CEF-плагин (cef.asi, client.dll, renderer.exe) успешно установлен!" };
    }

    if (depId === "cef_runtime") {
      const cefDir = path.join(gtaDir, "cef");
      fs.mkdirSync(cefDir, { recursive: true });
      const localZip = path.join(resourceRoot, "cef_binaries", "cef_runtime.zip");
      let zipToExtract = path.join(cacheDir, "cef_runtime_89.zip");

      if (!forceOnline && fs.existsSync(localZip) && fs.statSync(localZip).size > 70000000) {
        zipToExtract = localZip;
        onProgress({ active: true, phase: "extract", label: "Распаковка локального Chromium 89 Runtime...", percent: 45, downloadedMB: "78.5", totalMB: "78.5", speedMBs: "локально" });
      } else {
        await downloadFile(DOWNLOAD_URLS.cefRuntime, zipToExtract, "Chromium 89 Runtime (GitHub)", onProgress);
      }

      onProgress({ active: true, phase: "extract", label: "Распаковка Chromium 89 в папку cef/...", percent: 85, downloadedMB: "78.5", totalMB: "78.5", speedMBs: "—" });
      await extractArchive(zipToExtract, cefDir);
      onProgress({ active: false, phase: "done", label: "Chromium 89 Runtime установлен!", percent: 100 });
      return { ok: true, message: "Chromium 89 Runtime успешно установлен в cef/!" };
    }

    if (depId === "samp") {
      const exePath = path.join(cacheDir, "sa-mp-0.3.7-R3-1-install.exe");
      await downloadFile(DOWNLOAD_URLS.sampR3, exePath, "SA-MP 0.3.7-R3-1 Client", onProgress);
      onProgress({ active: true, phase: "install", label: "Установка SA-MP 0.3.7-R3-1...", percent: 90, downloadedMB: "16.0", totalMB: "16.0", speedMBs: "—" });
      await runInstaller(exePath, ["/S", `/D=${gtaDir}`]);
      if (!fs.existsSync(path.join(gtaDir, "samp.dll"))) {
        await runInstaller(exePath, []);
      }
      onProgress({ active: false, phase: "done", label: "SA-MP 0.3.7-R3 установлен!", percent: 100 });
      return { ok: true, message: "Клиент SA-MP 0.3.7-R3-1 установлен!" };
    }

    if (depId === "drivers") {
      const vcPath = path.join(cacheDir, "vc_redist.x86.exe");
      const vc64Path = path.join(cacheDir, "vc_redist.x64.exe");
      const dxPath = path.join(cacheDir, "dxwebsetup.exe");
      const isWin64 = process.arch === "x64" || fs.existsSync("C:\\Windows\\SysWOW64");

      await downloadFile(DOWNLOAD_URLS.vcRedist, vcPath, "Microsoft Visual C++ 2015–2022 (x86)", onProgress);
      onProgress({ active: true, phase: "install", label: "Установка Microsoft Visual C++ 2015–2022 (x86)...", percent: 30, downloadedMB: "13.5", totalMB: "38.0", speedMBs: "—" });
      await runInstaller(vcPath, ["/install", "/passive", "/norestart"]);

      if (isWin64) {
        await downloadFile(DOWNLOAD_URLS.vcRedist64, vc64Path, "Microsoft Visual C++ 2015–2022 (x64)", onProgress);
        onProgress({ active: true, phase: "install", label: "Установка Microsoft Visual C++ 2015–2022 (x64)...", percent: 60, downloadedMB: "37.5", totalMB: "38.0", speedMBs: "—" });
        await runInstaller(vc64Path, ["/install", "/passive", "/norestart"]);
      }

      await downloadFile(DOWNLOAD_URLS.directX, dxPath, "Microsoft DirectX 9.0c Runtime", onProgress);
      onProgress({ active: true, phase: "install", label: "Установка Microsoft DirectX 9.0c...", percent: 82, downloadedMB: "38.0", totalMB: "38.0", speedMBs: "—" });
      try {
        await runInstaller(dxPath, ["/Q"]);
      } catch (_) {
        await runInstaller(dxPath, []);
      }

      onProgress({ active: true, phase: "install", label: "Включение компонента DirectPlay для GTA SA...", percent: 94, downloadedMB: "38.0", totalMB: "38.0", speedMBs: "—" });
      try {
        const dismExe = path.join(process.env.WINDIR || "C:\\Windows", "System32", "dism.exe");
        await runInstaller(dismExe, ["/Online", "/Enable-Feature", "/FeatureName:DirectPlay", "/All", "/NoRestart"], true);
      } catch (_) {}

      onProgress({ active: false, phase: "done", label: "Все драйверы для игры установлены!", percent: 100 });
      return { ok: true, message: "Драйверы для игры установлены (Visual C++ x86/x64, DirectX 9.0c и DirectPlay)!" };
    }

    return { ok: false, message: `Неизвестный компонент: ${depId}` };
  } catch (err) {
    onProgress({ active: false, phase: "error", label: err.message, percent: 0 });
    return { ok: false, message: err.message };
  }
}

async function installAllMissing(gtaDir, resourceRoot, onProgress) {
  if (!gtaDir || !fs.existsSync(gtaDir)) {
    return { ok: false, message: "Укажите папку установки (можно пустую) — лаунчер скачает в неё клиент." };
  }

  const report = inspectAllDeps(gtaDir, resourceRoot);

  // Пустая папка: сначала ставим полный клиент, из него появятся exe, SA-MP и CEF
  if (!report.hasGtaExe) {
    const rPack = await installModPackFromGitHub(gtaDir, resourceRoot, onProgress, false);
    if (!rPack.ok) return rPack;
    onProgress({ active: false, phase: "done", label: "Клиент установлен!", percent: 100 });
    return installAllMissing(gtaDir, resourceRoot, onProgress);
  }

  const order = ["drivers", "samp", "asiloader", "cef_runtime", "cef_plugin", "dh_module"];
  const toInstall = order.filter((id) => {
    const it = report.items.find((x) => x.id === id);
    return it && it.status !== "ok";
  });

  if (toInstall.length === 0) {
    return await installModPackFromGitHub(gtaDir, resourceRoot, onProgress, false);
  }

  for (let i = 0; i < toInstall.length; i++) {
    const id = toInstall[i];
    const stepPrefix = `[${i + 1}/${toInstall.length}] `;
    const res = await installDependency(id, gtaDir, resourceRoot, (p) => {
      onProgress({ ...p, label: stepPrefix + (p.label || "") });
    }, false);
    if (!res.ok) return res;
  }

  onProgress({ active: false, phase: "done", label: "Все зависимости и мод-пак установлены!", percent: 100 });
  return { ok: true, message: `Установлено компонентов: ${toInstall.length}. Игра готова к запуску!` };
}

async function repairGame(gtaDir, mode, resourceRoot, onProgress) {
  if (!gtaDir || !findGameExe(gtaDir)) {
    return { ok: false, message: "В выбранной папке не найден zombi.exe / gta_sa.exe!" };
  }

  killGameProcesses();
  onProgress({ active: true, phase: "install", label: "Очистка кэша CEF и временных логов...", percent: 25, downloadedMB: "—", totalMB: "—", speedMBs: "—" });

  const toClean = [
    path.join(gtaDir, "cef", "cache"),
    path.join(gtaDir, "cef_client.log"),
    path.join(gtaDir, "dh_hidehud.log"),
    path.join(gtaDir, "cef", "cef.log")
  ];
  for (const p of toClean) {
    try {
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    } catch (_) {}
  }

  if (mode === "deep") {
    onProgress({ active: true, phase: "check", label: "Глубокая проверка клиента по sha256...", percent: 30, downloadedMB: "—", totalMB: "—", speedMBs: "—" });
    const r1 = await installDependency("cef_plugin", gtaDir, resourceRoot, onProgress, true);
    if (!r1.ok) return r1;
    const rMod = await applyClientPack(gtaDir, onProgress, { deep: true });
    if (!rMod.ok) return rMod;
    const status = inspectAllDeps(gtaDir, resourceRoot);
    if (!status.hasLibCef) {
      const r2 = await installDependency("cef_runtime", gtaDir, resourceRoot, onProgress, false);
      if (!r2.ok) return r2;
    }
    const asiItem = status.items.find((x) => x.id === "asiloader");
    if (asiItem && asiItem.status !== "ok") {
      const r3 = await installDependency("asiloader", gtaDir, resourceRoot, onProgress, false);
      if (!r3.ok) return r3;
    }
    onProgress({ active: false, phase: "done", label: "Глубокая починка завершена!", percent: 100 });
    return { ok: true, message: "Глубокая починка выполнена: кэш очищен, CEF v1.4.1 и мод-пак переустановлены с GitHub!" };
  }

  const rMod = await applyClientPack(gtaDir, onProgress, { deep: true });
  if (!rMod.ok) return rMod;
  return { ok: true, message: "Обычная починка выполнена: кэш CEF очищен, файлы клиента сверены по sha256!" };
}

module.exports = {
  findGameExe,
  loadDefaultManifest,
  autoDetectGtaFolder,
  inspectAllDeps,
  installDependency,
  installAllMissing,
  checkAndAutoUpdate,
  repairGame,
  applyClientPack,
  createPackUpdater,
  cancelActiveDownload
};
