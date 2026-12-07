#!/usr/bin/env node
// ============================================================================
// pack/publish.js — публикация собранного пакета в GitHub Releases
//   порядок важен: сначала все части и дельта-файлы, манифест — последним,
//   чтобы клиент никогда не увидел манифест со ссылками на отсутствующие ассеты.
//
//   node pack/publish.js --config pack/pack.json [--dry-run] [--only parts|delta|manifest]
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

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d.toString(); if (opts.onStdout) opts.onStdout(d.toString()); });
    child.stderr.on("data", (d) => { err += d.toString(); if (opts.onStderr) opts.onStderr(d.toString()); });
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

async function ensureRelease(repo, tag, title, notes) {
  const view = await run("gh", ["release", "view", tag, "--repo", repo, "--json", "tagName"]);
  if (view.code === 0) return { created: false };
  const created = await run("gh", [
    "release", "create", tag,
    "--repo", repo,
    "--title", title,
    "--notes", notes || "Client pack",
    "--latest"
  ]);
  if (created.code !== 0) throw new Error(`gh release create: ${created.err || created.out}`);
  return { created: true };
}

async function uploadAsset(repo, tag, absPath, assetName, attempt = 1) {
  const started = Date.now();
  const res = await run("gh", [
    "release", "upload", tag, absPath,
    `--repo`, repo,
    "--clobber"
  ]);
  if (res.code === 0) {
    const secs = Math.max(1, (Date.now() - started) / 1000);
    const mb = fs.statSync(absPath).size / (1024 * 1024);
    return { ok: true, assetName, seconds: secs, mbps: mb / secs };
  }
  if (attempt < 3) {
    await new Promise((r) => setTimeout(r, 2000 * attempt));
    return uploadAsset(repo, tag, absPath, assetName, attempt + 1);
  }
  return { ok: false, assetName, error: (res.err || res.out).trim().slice(0, 400) };
}

async function main() {
  const args = parseArgs(process.argv);
  const cfgPath = path.resolve(args.config || path.join(__dirname, "pack.json"));
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const outDir = path.resolve(cfg.outDir, cfg.version);
  const publish = JSON.parse(fs.readFileSync(path.join(outDir, "publish.json"), "utf8"));

  const src = path.resolve(cfg.source);
  const resolveDelta = (item) => {
    for (const extra of cfg.extraSources || []) {
      if (item.path.startsWith(extra.to + "/")) return path.join(path.resolve(extra.from), item.path.slice(extra.to.length + 1));
    }
    return path.join(src, item.path);
  };

  console.log(`repo:  ${cfg.repo}`);
  console.log(`tag:   ${cfg.tag}`);
  console.log(`parts: ${publish.parts.length} (${human(publish.parts.reduce((s, p) => s + p.bytes, 0))})`);
  console.log(`delta: ${publish.delta.length} (${human(publish.delta.reduce((s, d) => s + d.bytes, 0))})`);

  if (args["dry-run"]) {
    for (const p of publish.parts) console.log(`  + ${p.asset}  ${human(p.bytes)}`);
    for (const d of publish.delta) console.log(`  + ${d.asset}  ${human(d.bytes)}  ← ${d.path}`);
    console.log(`  + modpack_manifest.json`);
    return;
  }

  const rel = await ensureRelease(cfg.repo, cfg.tag, cfg.title, cfg.notes);
  console.log(rel.created ? "релиз создан" : "релиз уже существует");

  const only = args.only ? String(args.only) : null;
  const results = [];

  if (!only || only === "parts") {
    for (const p of publish.parts) {
      process.stdout.write(`↑ ${p.asset} (${human(p.bytes)}) ... `);
      const r = await uploadAsset(cfg.repo, cfg.tag, p.abs, p.asset);
      results.push(r);
      console.log(r.ok ? `ok ${r.seconds.toFixed(0)}s (${r.mbps.toFixed(1)} МБ/с)` : `ОШИБКА: ${r.error}`);
      if (!r.ok) throw new Error(`Не загрузилась часть ${p.asset}: ${r.error}`);
    }
  }

  if (!only || only === "delta") {
    for (const d of publish.delta) {
      const staged = path.join(outDir, d.asset);
      const abs = fs.existsSync(staged) ? staged : resolveDelta(d);
      if (!fs.existsSync(abs)) { console.log(`! пропуск ${d.path} — файла нет`); continue; }
      process.stdout.write(`↑ ${d.asset} (${human(d.bytes)}) ... `);
      const r = await uploadAsset(cfg.repo, cfg.tag, abs, d.asset);
      results.push(r);
      console.log(r.ok ? "ok" : `ОШИБКА: ${r.error}`);
    }
  }

  if (!only || only === "manifest") {
    process.stdout.write(`↑ modpack_manifest.json ... `);
    const r = await uploadAsset(cfg.repo, cfg.tag, publish.manifest, "modpack_manifest.json");
    results.push(r);
    console.log(r.ok ? "ok" : `ОШИБКА: ${r.error}`);
    if (!r.ok) throw new Error("манифест не загрузился");
  }

  const totalMb = results.filter((r) => r.ok).reduce((s, r) => s + (r.mbps || 0), 0);
  console.log(`готово: ${results.filter((r) => r.ok).length}/${results.length} ассетов`);
  console.log(`ссылка: https://github.com/${cfg.repo}/releases/tag/${cfg.tag}`);
}

main().catch((e) => { console.error("FATAL:", e.message); process.exit(1); });
