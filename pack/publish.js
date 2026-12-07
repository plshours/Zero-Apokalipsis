#!/usr/bin/env node
// ============================================================================
// pack/publish.js — публикация собранного пакета в GitHub Releases
//   * параллельная заливка (по умолчанию 3 потока — один поток GitHub режет)
//   * уже загруженные ассеты того же размера пропускаются (докачка после обрыва)
//   * манифест — последним, чтобы клиент не увидел битые ссылки
//
//   node pack/publish.js [--dry-run] [--jobs 3] [--only parts|delta|manifest]
// ============================================================================
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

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

function run(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("error", (e) => resolve({ code: -1, out, err: e.message }));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

function human(bytes) {
  const units = ["Б", "КБ", "МБ", "ГБ"];
  let v = bytes, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function hms(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}ч ${m}м` : m ? `${m}м ${s}с` : `${s}с`;
}

async function listAssets(repo, tag) {
  const res = await run("gh", ["release", "view", tag, "--repo", repo, "--json", "assets"]);
  if (res.code !== 0) return new Map();
  try {
    return new Map((JSON.parse(res.out).assets || []).map((a) => [a.name, a.size]));
  } catch (_) {
    return new Map();
  }
}

async function ensureRelease(repo, tag, title, notes) {
  const view = await run("gh", ["release", "view", tag, "--repo", repo, "--json", "tagName"]);
  if (view.code === 0) return false;
  const created = await run("gh", ["release", "create", tag, "--repo", repo, "--title", title, "--notes", notes || "Client pack", "--latest"]);
  if (created.code !== 0) throw new Error(`gh release create: ${created.err || created.out}`);
  return true;
}

async function uploadAsset(repo, tag, absPath) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const started = Date.now();
    const res = await run("gh", ["release", "upload", tag, absPath, "--repo", repo, "--clobber"]);
    if (res.code === 0) {
      const secs = Math.max(0.5, (Date.now() - started) / 1000);
      return { ok: true, secs, mb: fs.statSync(absPath).size / 1048576 };
    }
    if (attempt === 3) return { ok: false, error: (res.err || res.out).trim().slice(0, 300) };
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const cfgPath = path.resolve(args.config || path.join(__dirname, "pack.json"));
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const outDir = path.resolve(cfg.outDir, cfg.version);
  const publish = JSON.parse(fs.readFileSync(path.join(outDir, "publish.json"), "utf8"));
  const jobs = Math.max(1, parseInt(args.jobs || "3", 10));

  const src = path.resolve(cfg.source);
  const resolveDelta = (item) => {
    const staged = path.join(outDir, item.asset);
    if (fs.existsSync(staged)) return staged;
    for (const extra of cfg.extraSources || []) {
      if (item.path.startsWith(extra.to + "/")) return path.join(path.resolve(extra.from), item.path.slice(extra.to.length + 1));
    }
    return path.join(src, item.path);
  };

  const partItems = publish.parts.map((p) => ({ asset: p.asset, abs: p.abs, bytes: p.bytes, kind: "part" }));
  const deltaItems = publish.delta.map((d) => ({ asset: d.asset, abs: resolveDelta(d), bytes: d.bytes, kind: "delta" }))
    .filter((d) => fs.existsSync(d.abs));
  const manifestItem = { asset: "modpack_manifest.json", abs: publish.manifest, bytes: fs.statSync(publish.manifest).size, kind: "manifest" };

  const totalBytes = [...partItems, ...deltaItems].reduce((s, x) => s + x.bytes, 0);
  console.log(`repo:  ${cfg.repo}`);
  console.log(`tag:   ${cfg.tag}`);
  console.log(`parts: ${partItems.length} · delta: ${deltaItems.length} · потоков: ${jobs} · объём: ${human(totalBytes)}`);

  if (args["dry-run"]) {
    for (const it of [...partItems, ...deltaItems, manifestItem]) console.log(`  + ${it.asset}  ${human(it.bytes)}`);
    return;
  }

  const created = await ensureRelease(cfg.repo, cfg.tag, cfg.title, cfg.notes);
  console.log(created ? "релиз создан" : "релиз уже существует");

  const existing = await listAssets(cfg.repo, cfg.tag);
  if (existing.size) console.log(`в релизе уже ${existing.size} ассетов — совпадающие по размеру пропущу`);

  const queue = (!args.only || args.only === "parts" || args.only === "delta")
    ? [...(args.only === "delta" ? [] : partItems), ...(args.only === "parts" ? [] : deltaItems)]
    : [];

  let doneBytes = 0;
  let doneCount = 0;
  const startedAt = Date.now();
  const failures = [];

  async function worker(item) {
    const size = fs.existsSync(item.abs) ? fs.statSync(item.abs).size : -1;
    if (existing.get(item.asset) === size) {
      doneBytes += item.bytes; doneCount++;
      console.log(`= ${item.asset} — уже в релизе`);
      return;
    }
    const r = await uploadAsset(cfg.repo, cfg.tag, item.abs);
    if (!r.ok) {
      failures.push(item.asset);
      console.log(`✗ ${item.asset}: ${r.error}`);
      return;
    }
    doneBytes += item.bytes; doneCount++;
    const elapsed = (Date.now() - startedAt) / 1000;
    const rate = doneBytes / 1048576 / Math.max(1, elapsed);
    const left = (totalBytes - doneBytes) / 1048576 / Math.max(0.05, rate);
    console.log(`↑ ${item.asset.padEnd(34)} ${human(item.bytes).padStart(9)}  ${(r.mb / r.secs).toFixed(2)} МБ/с  [${doneCount}/${queue.length}] осталось ~${hms(left)}`);
  }

  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    while (cursor < queue.length) {
      const item = queue[cursor++];
      await worker(item);
    }
  }));

  if (failures.length) throw new Error(`не залились: ${failures.join(", ")}`);

  if (!args.only || args.only === "manifest") {
    // стабильная точка входа для клиентов: релиз-указатель с фиксированным тегом.
    // Помечен prerelease, чтобы не перетягивать на себя "latest" у клиентских сборок.
    const mTag = cfg.manifestTag || "manifest";
    const view = await run("gh", ["release", "view", mTag, "--repo", cfg.repo, "--json", "tagName"]);
    if (view.code !== 0) {
      const c = await run("gh", ["release", "create", mTag, "--repo", cfg.repo,
        "--title", "Manifest", "--notes", "Указатель на актуальный modpack_manifest.json, обновляется publish.js",
        "--prerelease"]);
      if (c.code !== 0) throw new Error(`не создался релиз-указатель ${mTag}: ${c.err || c.out}`);
      console.log(`создан релиз-указатель ${mTag}`);
    }
    const r = await uploadAsset(cfg.repo, mTag, manifestItem.abs);
    console.log(r.ok ? `↑ modpack_manifest.json → релиз ${mTag}` : `✗ манифест: ${r.error}`);
    if (!r.ok) throw new Error("манифест не загрузился");

    const r2 = await uploadAsset(cfg.repo, cfg.tag, manifestItem.abs);
    console.log(r2.ok ? `↑ modpack_manifest.json → ${cfg.tag}` : `! копия в ${cfg.tag}: ${r2.error}`);
  }

  const totalSec = (Date.now() - startedAt) / 1000;
  console.log(`готово: ${doneCount}/${queue.length} за ${hms(totalSec)}, средняя ${(doneBytes / 1048576 / Math.max(1, totalSec)).toFixed(2)} МБ/с`);
  console.log(`ссылка: https://github.com/${cfg.repo}/releases/tag/${cfg.tag}`);
}

main().catch((e) => { console.error("FATAL:", e.message); process.exit(1); });
