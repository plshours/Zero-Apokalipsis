#!/usr/bin/env node
// ============================================================================
// pack/build.js — сборка клиентского пакета DEAD HORIZON RP
//   * режет клиент на zip-части < 2 ГиБ (лимит одного ассета GitHub)
//   * считает sha256 каждой части и каждого файла
//   * пишет modpack_manifest.json (schema 2) для автообновления в лаунчере
//   * готовит список ассетов для заливки (pack/publish.js)
//
//   node pack/build.js [--config pack/pack.json]
// ============================================================================

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

// ----------------------------------------------------------------------------
// утилиты
// ----------------------------------------------------------------------------
function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    out[key] = next && !next.startsWith("--") ? argv[++i] : true;
  }
  return out;
}

function walkFiles(root, arcPrefix) {
  const out = [];
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? path.join(root, rel) : root;
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { stack.push(childRel); continue; }
      if (!e.isFile()) continue;
      const st = fs.statSync(path.join(root, childRel));
      out.push({
        path: arcPrefix ? `${arcPrefix}/${childRel}` : childRel,
        size: st.size,
        mtimeMs: st.mtimeMs,
        srcRoot: root
      });
    }
  }
  return out;
}

function globToRegExp(glob) {
  let re = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") { re += ".*"; i++; }
      else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if ("\\^$.|+()[]{}".includes(c)) re += "\\" + c;
    else re += c;
  }
  return new RegExp(re + "$", "i");
}

function compileGlobs(list) {
  return (list || []).map(globToRegExp);
}

function matchAny(globs, rel) {
  for (const g of globs) if (g.test(rel)) return true;
  return false;
}

function sha256File(absPath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function human(bytes) {
  const units = ["Б", "КБ", "МБ", "ГБ"];
  let v = bytes, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

// ----------------------------------------------------------------------------
// раскладка файлов по частям
// ----------------------------------------------------------------------------
function bucketOf(relPath) {
  const seg = relPath.split("/");
  return seg.length === 1 ? "core" : seg[0];
}

function planParts(files, maxPartBytes) {
  const buckets = new Map();
  for (const f of files) {
    const b = bucketOf(f.path);
    if (!buckets.has(b)) buckets.set(b, []);
    buckets.get(b).push(f);
  }

  const parts = [];
  for (const [bucket, list] of [...buckets.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const total = list.reduce((s, f) => s + f.size, 0);
    if (total <= maxPartBytes) {
      parts.push({ id: bucket, entries: list, bytes: total });
      continue;
    }
    let n = 0;
    let chunk = { id: "", entries: [], bytes: 0 };
    const flush = () => { if (chunk.entries.length) parts.push(chunk); };
    chunk = { id: `${bucket}_1`, entries: [], bytes: 0 };
    n = 1;
    for (const f of list) {
      if (chunk.bytes > 0 && chunk.bytes + f.size > maxPartBytes) {
        flush();
        n++;
        chunk = { id: `${bucket}_${n}`, entries: [], bytes: 0 };
      }
      chunk.entries.push(f);
      chunk.bytes += f.size;
    }
    flush();
  }
  return parts;
}

// ----------------------------------------------------------------------------
// упаковка части: bsdtar из Windows 10+ пишет zip через -a
// ----------------------------------------------------------------------------
function makeZipPart(part, outPath) {
  const roots = new Set(part.entries.map((f) => f.srcRoot));
  if (roots.size !== 1) throw new Error(`часть ${part.id} смешивает корни: ${[...roots].join(", ")}`);
  const srcRoot = [...roots][0];

  const listFile = outPath + ".list.txt";
  fs.writeFileSync(listFile, part.entries.map((f) => f.path).join("\n"), "utf8");
  const res = spawnSync(
    "tar.exe",
    ["-a", "-cf", outPath, "--options=zip:compression=store", "-C", srcRoot, "-T", listFile],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  );
  try { fs.unlinkSync(listFile); } catch (_) {}
  if (res.status !== 0) throw new Error(`tar не собрал ${path.basename(outPath)}: ${(res.stderr || "").trim() || res.status}`);
  return outPath;
}

// ----------------------------------------------------------------------------
// main
// ----------------------------------------------------------------------------
function main() {
  const args = parseArgs(process.argv);
  const cfgPath = path.resolve(args.config || path.join(__dirname, "pack.json"));
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const src = path.resolve(cfg.source);
  const outDir = path.resolve(cfg.outDir, cfg.version);
  fs.mkdirSync(outDir, { recursive: true });
  if (!fs.existsSync(src)) throw new Error(`Нет исходной папки клиента: ${src}`);

  const exclude = compileGlobs(cfg.exclude);
  const deltaGlobs = compileGlobs(cfg.deltaGlobs);

  console.log(`[1/5] обход ${src}`);
  let files = walkFiles(src, "").filter((f) => !matchAny(exclude, f.path));
  for (const extra of cfg.extraSources || []) {
    const from = path.resolve(extra.from);
    if (!fs.existsSync(from)) continue;
    files = files.concat(walkFiles(from, extra.to));
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  console.log(`      файлов: ${files.length}, объём: ${human(totalBytes)}`);

  console.log(`[2/5] план частей (лимит ${human(cfg.maxPartBytes)})`);
  const parts = planParts(files, cfg.maxPartBytes);
  for (const p of parts) console.log(`      ${p.id.padEnd(14)} ${String(p.entries.length).padStart(4)} файлов  ${human(p.bytes)}`);

  console.log(`[3/5] sha256 каждого файла`);
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    f.sha256 = sha256File(path.join(f.srcRoot, f.path));
    if ((i + 1) % 100 === 0 || i + 1 === files.length) process.stdout.write(`\r      ${i + 1}/${files.length}`);
  }
  process.stdout.write("\n");

  console.log(`[4/5] сборка zip-частей`);
  const assetParts = [];
  for (const part of parts) {
    const zipName = `part_${part.id}.zip`;
    const zipPath = path.join(outDir, zipName);
    makeZipPart(part, zipPath);
    const st = fs.statSync(zipPath);
    const sha = sha256File(zipPath);
    assetParts.push({ part: part.id, name: zipName, size: st.size, sha256: sha, files: part.entries.length, uncompressed: part.bytes });
    console.log(`      ${zipName.padEnd(24)} ${human(st.size).padStart(10)}  ${sha.slice(0, 12)}`);
    if (st.size > 2000000000) throw new Error(`${zipName} больше 2 ГБ — уменьшите maxPartBytes`);
  }

  console.log(`[5/5] манифест`);
  const base = `https://github.com/${cfg.repo}/releases/download/${cfg.tag}`;
  const partOfFile = new Map();
  for (const p of parts) for (const e of p.entries) partOfFile.set(e.path, p.id);

  const manifestFiles = files.map((f) => {
    const entry = { path: f.path, size: f.size, sha256: f.sha256, part: partOfFile.get(f.path) };
    const deltaEligible = matchAny(deltaGlobs, f.path) && f.size > 0 && f.size <= cfg.deltaMaxBytes;
    if (deltaEligible) {
      entry.asset = `f_${f.sha256.slice(0, 12)}_${path.basename(f.path).replace(/[^A-Za-z0-9._-]/g, "_")}`;
      entry.url = `${base}/${entry.asset}`;
      entry.srcRoot = f.srcRoot;
    }
    return entry;
  });

  const manifest = {
    schema: 2,
    project: cfg.project,
    version: cfg.version,
    tag: cfg.tag,
    name: cfg.title,
    generated: new Date().toISOString(),
    notes: cfg.notes,
    mirror: base,
    mirrors: [base],
    // совместимость с лаунчером ≤ 1.3: он читает modpackUrl + sha256 и тянет один zip
    modpackUrl: (cfg.legacyZip && cfg.legacyZip.url) || `${base}/modpack_manifest.json`,
    sha256: (cfg.legacyZip && cfg.legacyZip.sha256) || undefined,
    sizeBytes: (cfg.legacyZip && cfg.legacyZip.sizeBytes) || undefined,
    totalBytes,
    totalFiles: files.length,
    parts: assetParts,
    files: manifestFiles.map(({ srcRoot, ...rest }) => rest),
    cleanup: cfg.cleanup || [],
    components: cfg.components || []
  };

  const manifestPath = path.join(outDir, "modpack_manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  const prevPath = path.join(outDir, "prev_manifest.json");
  const prev = fs.existsSync(prevPath) ? JSON.parse(fs.readFileSync(prevPath, "utf8")) : null;
  const prevSha = new Map(((prev && prev.files) || []).map((f) => [f.path, f.sha256]));

  const deltaAssets = manifestFiles
    .filter((f) => f.asset && prevSha.get(f.path) !== f.sha256)
    .map((f) => ({ path: f.path, abs: path.join(f.srcRoot, f.path), asset: f.asset, bytes: f.size }));

  fs.writeFileSync(path.join(outDir, "publish.json"), JSON.stringify({
    tag: cfg.tag,
    title: cfg.title,
    notes: cfg.notes,
    manifest: manifestPath,
    parts: assetParts.map((a) => ({ asset: a.name, abs: path.join(outDir, a.name), bytes: a.size })),
    delta: deltaAssets.map(({ abs, ...rest }) => rest)
  }, null, 2), "utf8");

  console.log(`      ${manifestPath}`);
  console.log(`      частей: ${assetParts.length} · дельта-ассетов: ${deltaAssets.length} · файлов в манифесте: ${files.length}`);

  // дельта-файлы кладём рядом с частями: и локальный тест, и публикация видят одну раскладку
  const { stage } = require("./stage-assets");
  stage(cfgPath);
  console.log(`      объём к заливке: ${human(assetParts.reduce((s, a) => s + a.size, 0) + deltaAssets.reduce((s, a) => s + a.bytes, 0))}`);
}

main();
