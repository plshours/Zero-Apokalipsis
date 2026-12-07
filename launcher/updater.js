// ============================================================================
// updater.js — движок автообновления клиента DEAD HORIZON RP (manifest schema 2)
//
// Что умеет:
//   * первичная установка клиента по частям (zip-части < 2 ГиБ)
//   * дельта-обновление: качает только изменившиеся файлы и/или части
//   * проверка sha256 после каждой загрузки, докачка с места обрыва (Range)
//   * удаление файлов, которых больше нет в манифесте (только свои, по state)
//   * установка дополнительных компонентов (components[]) при их появлении
//   * repair: полный проход по хэшам и лечение битых файлов
//   * самообновление лаунчера (подмена exe после выхода)
//
// Зависимостей нет — только node core. Распаковка: tar.exe (Win10+) c фолбэком
// на PowerShell Expand-Archive. Никакого Electron внутри: модуль тестируется
// из CLI (см. updater-cli.js).
// ============================================================================

const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const UA = "DeadHorizonLauncher/2.0 (+pack-updater)";
const STATE_REL = ".dh/state.json";
const CACHE_REL = ".dh/cache";

// ----------------------------------------------------------------------------
// мелкие утилиты
// ----------------------------------------------------------------------------
function human(bytes) {
  const units = ["Б", "КБ", "МБ", "ГБ"];
  let v = Math.max(0, bytes), i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function safeRel(rel) {
  if (typeof rel !== "string" || !rel) return null;
  const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (/^[A-Za-z]:/.test(norm)) return null;
  const parts = norm.split("/").filter((p) => p && p !== ".");
  if (!parts.length || parts.some((p) => p === "..")) return null;
  return parts.join("/");
}

function sha256File(absPath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(absPath, { highWaterMark: 4 * 1024 * 1024 });
    stream.on("data", (c) => hash.update(c));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

function sha256FileSync(absPath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest("hex");
}

function statOrNull(p) {
  try { return fs.statSync(p); } catch (_) { return null; }
}

// ----------------------------------------------------------------------------
// класс
// ----------------------------------------------------------------------------
class PackUpdater {
  /**
   * @param {object} opts
   * @param {string} opts.installDir      папка клиента (куда кладём файлы игры)
   * @param {string[]} opts.manifestUrls  список URL манифеста (зеркала)
   * @param {(p:object)=>void} [opts.onProgress]
   * @param {string} [opts.cacheDir]      папка кэша загрузок
   */
  constructor(opts) {
    this.installDir = path.resolve(opts.installDir);
    this.manifestUrls = (opts.manifestUrls || []).filter(Boolean);
    this.onProgress = opts.onProgress || (() => {});
    this.cacheDir = opts.cacheDir || path.join(this.installDir, CACHE_REL);
    this.statePath = path.join(this.installDir, STATE_REL);
    this.mirrorBase = opts.mirrorBase ? String(opts.mirrorBase).replace(/\/+$/, "") : null; // подмена CDN для тестов
    this.cancelled = false;
    this.activeReq = null;
    this.manifest = null;
    this.state = this.readState();
  }

  // --- состояние -------------------------------------------------------------
  readState() {
    try {
      const raw = fs.readFileSync(this.statePath, "utf8");
      const st = JSON.parse(raw);
      if (st && st.schema === 2 && st.files) return st;
    } catch (_) {}
    return { schema: 2, version: null, parts: {}, files: {}, components: {} };
  }

  writeState(next) {
    this.state = next;
    const dir = path.dirname(this.statePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.statePath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
    fs.renameSync(tmp, this.statePath);
  }

  emit(payload) {
    try { this.onProgress({ ...payload, at: Date.now() }); } catch (_) {}
  }

  cancel() {
    this.cancelled = true;
    if (this.activeReq) { try { this.activeReq.destroy(new Error("cancelled")); } catch (_) {} }
  }

  // --- сеть ------------------------------------------------------------------
  async fetchJson(url, { timeoutMs = 20000, redirects = 6 } = {}) {
    const target = url + (url.includes("?") ? "&" : "?") + "_=" + Date.now();
    return new Promise((resolve, reject) => {
      const client = target.startsWith("https:") ? https : http;
      const req = client.get(target, { headers: { "User-Agent": UA, "Cache-Control": "no-cache" } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirects <= 0) return reject(new Error("слишком много редиректов"));
          return this.fetchJson(new URL(res.headers.location, target).toString(), { timeoutMs, redirects: redirects - 1 }).then(resolve, reject);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { data += c; });
        res.on("end", () => {
          try { resolve(JSON.parse(data.replace(/^\uFEFF/, ""))); }
          catch (_) { reject(new Error("битый JSON манифеста")); }
        });
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error("таймаут манифеста")));
      req.on("error", reject);
    });
  }

  async fetchManifest() {
    let lastErr;
    for (const url of this.manifestUrls) {
      try {
        const m = await this.fetchJson(url);
        if (!m || m.schema !== 2 || !Array.isArray(m.files)) throw new Error("манифест не schema 2");
        this.manifest = m;
        return m;
      } catch (e) { lastErr = e; }
    }
    throw new Error(`манифест недоступен: ${lastErr ? lastErr.message : "нет URL"}`);
  }

  /** скачивание с докачкой; srcs — список зеркал, пробуем по очереди */
  async download(srcs, destAbs, expectedSha, expectedSize, label) {
    const urls = (Array.isArray(srcs) ? srcs : [srcs]).filter(Boolean);
    if (!urls.length) throw new Error(`нет ссылки на ${label}`);
    fs.mkdirSync(path.dirname(destAbs), { recursive: true });
    const partPath = destAbs + ".part";
    let lastErr;

    for (let attempt = 1; attempt <= 4; attempt++) {
      for (const url of urls) {
        if (this.cancelled) throw new Error("отменено");
        try {
          await this._downloadOnce(url, destAbs, partPath, expectedSha, expectedSize, label);
          return destAbs;
        } catch (e) {
          lastErr = e;
          if (this.cancelled) throw new Error("отменено");
        }
      }
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
    throw new Error(`не скачалось «${label}»: ${lastErr ? lastErr.message : "?"}`);
  }

  _downloadOnce(url, destAbs, partPath, expectedSha, expectedSize, label) {
    return new Promise((resolve, reject) => {
      let startSize = 0;
      if (fs.existsSync(partPath)) {
        try { startSize = fs.statSync(partPath).size; } catch (_) { startSize = 0; }
      }
      // .part уже совпадает по размеру — только проверить хэш
      if (expectedSize && startSize === expectedSize) {
        return sha256File(partPath)
          .then((h) => {
            if (!expectedSha || h === expectedSha) {
              fs.renameSync(partPath, destAbs);
              resolve(destAbs);
            } else { try { fs.unlinkSync(partPath); } catch (_) {} ; reject(new Error("хэш .part не совпал")); }
          })
          .catch(reject);
      }
      if (expectedSize && startSize > expectedSize) {
        try { fs.unlinkSync(partPath); } catch (_) {}
        startSize = 0;
      }

      const headers = { "User-Agent": UA, "Accept-Encoding": "identity" };
      if (startSize > 0) headers.Range = `bytes=${startSize}-`;

      const client = url.startsWith("https:") ? https : http;
      const req = client.get(url, { headers }, (res) => {
        this.activeReq = req;
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          this.activeReq = null;
          return this._downloadOnce(new URL(res.headers.location, url).toString(), destAbs, partPath, expectedSha, expectedSize, label)
            .then(resolve, reject);
        }
        if (res.statusCode === 416) { res.resume(); try { fs.unlinkSync(partPath); } catch (_) {} ; this.activeReq = null; return reject(new Error("416 — начнём заново")); }
        if (res.statusCode !== 200 && res.statusCode !== 206) { res.resume(); this.activeReq = null; return reject(new Error(`HTTP ${res.statusCode}`)); }

        const resumed = res.statusCode === 206 && startSize > 0;
        const contentLen = parseInt(res.headers["content-length"] || "0", 10);
        const total = expectedSize || (resumed ? startSize + contentLen : contentLen);
        let done = resumed ? startSize : 0;
        let sessionBytes = 0;
        const startedAt = Date.now();
        let lastEmit = 0;
        const hash = crypto.createHash("sha256");
        const file = fs.createWriteStream(partPath, { flags: resumed ? "a" : "w" });
        let hashedPrefix = false;

        const finishHashWithPrefix = () => new Promise((res2, rej2) => {
          // при докачке первые байты уже на диске — пересчитываем весь .part из файла
          const r = fs.createReadStream(partPath, { highWaterMark: 4 * 1024 * 1024 });
          const h2 = crypto.createHash("sha256");
          r.on("data", (c) => h2.update(c));
          r.on("end", () => res2(h2.digest("hex")));
          r.on("error", rej2);
        });

        res.on("data", (chunk) => {
          if (this.cancelled) { req.destroy(new Error("cancelled")); try { file.close(); } catch (_) {} ; return reject(new Error("отменено")); }
          done += chunk.length;
          sessionBytes += chunk.length;
          if (!resumed) hash.update(chunk);
          const now = Date.now();
          if (now - lastEmit >= 150 || (total && done >= total)) {
            lastEmit = now;
            const secs = Math.max(0.2, (now - startedAt) / 1000);
            this.emit({
              phase: "download",
              label,
              percent: total ? Math.min(100, Math.round((done / total) * 100)) : 0,
              loaded: done,
              total,
              loadedLabel: human(done),
              totalLabel: total ? human(total) : "?",
              speed: (sessionBytes / (1024 * 1024) / secs).toFixed(1)
            });
          }
        });

        res.pipe(file);

        file.on("finish", () => {
          file.close(async () => {
            this.activeReq = null;
            try {
              if (expectedSize && done !== expectedSize) throw new Error(`размер ${done} вместо ${expectedSize}`);
              let actual = !resumed ? hash.digest("hex") : await finishHashWithPrefix();
              if (expectedSha && actual !== expectedSha) {
                try { fs.unlinkSync(partPath); } catch (_) {}
                return reject(new Error("sha256 не совпал"));
              }
              try { if (fs.existsSync(destAbs)) fs.unlinkSync(destAbs); } catch (_) {}
              fs.renameSync(partPath, destAbs);
              resolve(destAbs);
            } catch (e) { reject(e); }
          });
        });

        file.on("error", (e) => { this.activeReq = null; reject(e); });
      });

      req.setTimeout(45000, () => req.destroy(new Error("таймаут загрузки")));
      req.on("error", (e) => { this.activeReq = null; reject(e); });
    });
  }

  // --- распаковка ------------------------------------------------------------
  async extractZip(zipPath, destDir, label) {
    fs.mkdirSync(destDir, { recursive: true });
    this.emit({ phase: "extract", label: `Распаковка ${label}`, percent: 0, loadedLabel: "—", totalLabel: "—", speed: "—" });
    const ok = await new Promise((resolve) => {
      const child = spawn("tar.exe", ["-xf", zipPath, "-C", destDir], { windowsHide: true });
      let err = "";
      child.stderr.on("data", (d) => { err += d.toString(); });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0 ? true : err));
    });
    if (ok === true) return true;

    // фолбэк: PowerShell (медленнее, но без tar)
    const psCmd = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`;
    const code = await new Promise((resolve) => {
      const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psCmd], { windowsHide: true });
      child.on("error", () => resolve(-1));
      child.on("close", (c) => resolve(c));
    });
    if (code !== 0) throw new Error(`распаковка ${label} не удалась: ${String(ok).slice(0, 200)}`);
    return true;
  }

  // --- проверка свободного места --------------------------------------------
  freeBytes(dir) {
    try {
      const stats = fs.statfsSync(dir);
      return stats.bavail * stats.bsize;
    } catch (_) {
      return Number.MAX_SAFE_INTEGER;
    }
  }

  // --- планирование ----------------------------------------------------------
  /** сравнение локального состояния с манифестом (хэши считаются асинхронно — окно не виснет) */
  async plan({ deep = false } = {}) {
    const m = this.manifest;
    const st = this.state;
    const installed = Boolean(st.version) && Boolean(st.files) && Object.keys(st.files).length > 0;

    // компоненты, которых нет на диске или которые устарели
    const componentsNeeded = [];
    for (const c of m.components || []) {
      const detect = Array.isArray(c.detect) ? c.detect : (c.target ? [c.target] : []);
      const present = detect.length > 0 && detect.every((d) => fs.existsSync(path.join(this.installDir, safeRel(d) || d)));
      const inst = st.components && st.components[c.id];
      const outdated = Boolean(c.sha256 && present && (!inst || inst.sha256 !== c.sha256));
      if (!present || outdated) componentsNeeded.push(c);
    }

    if (!installed) {
      return { mode: "install", changed: m.files.length, files: [], parts: [], deletes: [], components: componentsNeeded };
    }

    const actions = { files: [], parts: new Set(), deletes: [] };

    let changed = 0;
    let checked = 0;
    const total = m.files.length;
    for (const f of m.files) {
      const rel = safeRel(f.path);
      if (!rel) continue;
      const abs = path.join(this.installDir, rel);
      const s = statOrNull(abs);
      const local = st.files[rel];
      if (!s || !s.isFile()) { actions.files.push(f); changed++; continue; }
      if (!deep && local && local.size === s.size && local.sha256 === f.sha256) continue;
      if (s.size !== f.size) { actions.files.push(f); changed++; continue; }
      if (deep || !local || local.sha256 !== f.sha256) {
        checked++;
        if (checked % 8 === 0 || checked === 1) {
          this.emit({ phase: "check", label: `Сверка файлов (${checked}/${total})`, percent: Math.min(99, Math.round((checked / total) * 100)) });
        }
        const actual = await sha256File(abs);
        if (actual !== f.sha256) { actions.files.push(f); changed++; }
      }
    }

    // файлы, которых больше нет в манифесте
    const remotePaths = new Set(m.files.map((f) => f.path));
    for (const rel of Object.keys(st.files)) {
      if (!remotePaths.has(rel) && safeRel(rel)) actions.deletes.push(rel);
    }

    // изменившиеся части: часть уходит в перекачку, если в ней есть файл без персональной ссылки
    for (const f of actions.files) {
      if (!f.url && f.part) actions.parts.add(f.part);
    }

    const mode = (changed === 0 && actions.parts.size === 0 && actions.deletes.length === 0 && componentsNeeded.length === 0)
      ? "none"
      : "update";
    return { mode, changed, files: actions.files, parts: [...actions.parts], deletes: actions.deletes, components: componentsNeeded };
  }

  // --- применение ------------------------------------------------------------
  async sync({ deep = false } = {}) {
    this.cancelled = false;
    if (!this.manifest) await this.fetchManifest();
    const m = this.manifest;

    this.emit({ phase: "check", label: `Проверка версии ${m.version}`, percent: 0 });
    const parts = m.parts || [];
    const partById = new Map(parts.map((x) => [x.part, x]));

    // 0) устаревшие файлы прошлых сборок: в манифесте их нет, но они ломают игру
    for (const rel of m.cleanup || []) {
      const safe = safeRel(rel);
      if (!safe) continue;
      const abs = path.join(this.installDir, safe);
      try {
        if (fs.existsSync(abs)) {
          fs.unlinkSync(abs);
          this.emit({ phase: "check", label: `Удалён устаревший ${safe}`, percent: 0 });
          const st0 = this.readState();
          if (st0.files && st0.files[safe]) { delete st0.files[safe]; this.writeState(st0); }
        }
      } catch (_) {}
    }

    const p = await this.plan({ deep });
    if (p.mode === "none") {
      this.emit({ phase: "done", label: `Клиент актуален (${m.version})`, percent: 100 });
      return { ok: true, updated: false, version: m.version };
    }

    fs.mkdirSync(this.cacheDir, { recursive: true });

    const totalNeed = (p.mode === "install" ? parts : p.parts.map((id) => partById.get(id)).filter(Boolean))
      .reduce((s, x) => s + x.size, 0)
      + p.files.filter((f) => f.url).reduce((s, f) => s + (f.size || 0), 0);

    const free = this.freeBytes(this.installDir);
    if (totalNeed > 0 && free < totalNeed * 1.15 + 200 * 1024 * 1024) {
      throw new Error(`мало места на диске: нужно ~${human(totalNeed * 1.15)}, свободно ${human(free)}`);
    }

    // 1) части
    const partsToGet = p.mode === "install" ? parts.map((x) => x.part) : p.parts;
    let index = 0;
    for (const partId of partsToGet) {
      if (this.cancelled) throw new Error("отменено");
      const meta = partById.get(partId);
      if (!meta) continue;
      index++;
      const prefix = partsToGet.length > 1 ? `[${index}/${partsToGet.length}] ` : "";
      await this.applyPart(meta, prefix);
    }

    // 2) персональные файлы (дельта); не скачался — берём всю его часть
    const directFiles = p.files.filter((f) => f.url);
    const fallbackParts = new Set();
    index = 0;
    for (const f of directFiles) {
      if (this.cancelled) throw new Error("отменено");
      const rel = safeRel(f.path);
      if (!rel) continue;
      index++;
      const dst = path.join(this.installDir, rel);
      try {
        await this.download(
          [...this.withMirrors(path.basename(f.url)), f.url],
          dst, f.sha256, f.size,
          `Файл «${rel}» (${index}/${directFiles.length})`
        );
      } catch (err) {
        if (!f.part) throw err;
        // релиз мог не принять файл (пустой/битый ассет) — лечим целой частью
        fallbackParts.add(f.part);
        this.emit({ phase: "download", label: `«${rel}» недоступен отдельно — беру часть ${f.part}`, percent: 0 });
        continue;
      }
      const st = this.readState();
      const s = statOrNull(dst);
      st.files[rel] = { size: f.size, sha256: f.sha256, mtimeMs: s ? s.mtimeMs : Date.now() };
      this.writeState(st);
    }

    let fallbackIndex = 0;
    for (const partId of fallbackParts) {
      const meta = partById.get(partId);
      if (!meta) continue;
      fallbackIndex++;
      await this.applyPart(meta, `[${fallbackIndex}/${fallbackParts.size}] `);
    }

    // 3) удаление лишнего
    for (const rel of p.deletes) {
      const abs = path.join(this.installDir, rel);
      try {
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      } catch (_) {}
      const st = this.readState();
      delete st.files[rel];
      this.writeState(st);
    }

    // 4) дополнительные компоненты
    for (const c of p.components) {
      if (this.cancelled) throw new Error("отменено");
      await this.installComponent(c);
    }

    // 5) финальная сверка установленных файлов из плана
    const st = this.readState();
    for (const f of m.files) {
      const rel = safeRel(f.path);
      if (!rel) continue;
      const s = statOrNull(path.join(this.installDir, rel));
      if (s) st.files[rel] = { size: s.size, sha256: f.sha256, mtimeMs: s.mtimeMs };
    }
    st.schema = 2;
    st.version = m.version;
    st.tag = m.tag;
    st.installedAt = st.installedAt || new Date().toISOString();
    st.parts = st.parts || {};
    for (const meta of parts) {
      const installedFiles = m.files.some((f) => f.part === meta.part && st.files[safeRel(f.path)]);
      if (installedFiles) st.parts[meta.part] = meta.sha256;
    }
    st.updatedAt = new Date().toISOString();
    this.writeState(st);

    this.emit({ phase: "done", label: `Клиент обновлён до ${m.version}`, percent: 100 });
    return { ok: true, updated: true, version: m.version, mode: p.mode, changedFiles: p.changed };
  }

  /** скачать и распаковать одну часть, обновить состояние её файлов */
  async applyPart(meta, prefix) {
    const m = this.manifest;
    const zipPath = path.join(this.cacheDir, meta.name);
    const cachedOk = fs.existsSync(zipPath) && (await sha256File(zipPath)) === meta.sha256;
    if (!cachedOk) {
      await this.download(
        this.withMirrors(meta.name),
        zipPath, meta.sha256, meta.size,
        `${prefix}Часть «${meta.part}» (${human(meta.size)})`
      );
    }
    await this.extractZip(zipPath, this.installDir, `${prefix}${meta.part}`);
    try { fs.unlinkSync(zipPath); } catch (_) {}

    const st = this.readState();
    st.schema = 2;
    st.parts = st.parts || {};
    st.parts[meta.part] = meta.sha256;
    st.files = st.files || {};
    for (const f of m.files) {
      if (f.part !== meta.part) continue;
      const rel = safeRel(f.path);
      if (!rel) continue;
      const s = statOrNull(path.join(this.installDir, rel));
      st.files[rel] = { size: f.size, sha256: f.sha256, mtimeMs: s ? s.mtimeMs : Date.now() };
    }
    if (!st.version) st.version = m.version;
    st.tag = m.tag;
    st.installedAt = st.installedAt || new Date().toISOString();
    this.writeState(st);
    return zipPath;
  }

  withMirrors(assetName) {    const list = [];
    if (this.mirrorBase) list.push(this.mirrorBase + "/" + assetName);
    for (const base of (this.manifest && this.manifest.mirrors) || []) {
      if (!base) continue;
      const u = base.replace(/\/+$/, "") + "/" + assetName;
      if (!list.includes(u)) list.push(u);
    }
    if (this.manifest && this.manifest.mirror) {
      const u = this.manifest.mirror.replace(/\/+$/, "") + "/" + assetName;
      if (!list.includes(u)) list.push(u);
    }
    return list;
  }

  async installComponent(c) {
    const rel = c.target ? safeRel(c.target) : null;
    if (!c.url) return;
    if (c.kind === "zip") {
      const zipPath = path.join(this.cacheDir, `comp_${String(c.id).replace(/[^A-Za-z0-9._-]/g, "_")}.zip`);
      await this.download([c.url], zipPath, c.sha256, c.size || 0, `Компонент «${c.name || c.id}»`);
      await this.extractZip(zipPath, this.installDir, c.name || c.id);
      try { fs.unlinkSync(zipPath); } catch (_) {}
    } else if (rel) {
      const dst = path.join(this.installDir, rel);
      await this.download([c.url], dst, c.sha256, c.size || 0, `Компонент «${c.name || c.id}»`);
    }
    const st = this.readState();
    st.components = st.components || {};
    st.components[c.id] = { sha256: c.sha256 || null, at: new Date().toISOString() };
    this.writeState(st);
  }

  /** полная проверка по хэшам (repair) */
  async repair() {
    return this.sync({ deep: true });
  }

  /** версия/дата установленного клиента */
  installedInfo() {
    const st = this.readState();
    return { version: st.version, installedAt: st.installedAt, updatedAt: st.updatedAt, files: Object.keys(st.files || {}).length };
  }
}

// ----------------------------------------------------------------------------
// самообновление лаунчера: кладём новый exe рядом и подменяем после выхода
// ----------------------------------------------------------------------------
async function stageLauncherUpdate(newExeUrl, sha256, currentExePath, cacheDir) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const staged = path.join(cacheDir, "ZombiLauncher.new.exe");
  const up = new PackUpdater({ installDir: cacheDir, manifestUrls: [], cacheDir });
  await up.download([newExeUrl], staged, sha256, 0, "Обновление лаунчера");
  const cmdPath = path.join(cacheDir, "swap-launcher.cmd");
  const lines = [
    "@echo off",
    ":wait",
    "timeout /t 2 /nobreak >nul",
    `move /y "${staged}" "${currentExePath}" >nul 2>&1 || goto wait`,
    `start "" "${currentExePath}"`,
    "del \"%~f0\""
  ];
  fs.writeFileSync(cmdPath, lines.join("\r\n"), "utf8");
  return { staged, cmdPath };
}

module.exports = { PackUpdater, sha256File, sha256FileSync, safeRel, human, stageLauncherUpdate };
