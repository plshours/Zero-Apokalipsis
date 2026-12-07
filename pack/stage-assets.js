#!/usr/bin/env node
// ============================================================================
// pack/stage-assets.js — раскладывает дельта-файлы рядом с частями
//   Из манифеста берутся записи с asset/url, файлы копируются в out/<version>/
//   под именем ассета. Так локальный serve.js и publish.js видят ровно ту же
//   плоскую раскладку, что будет в релизе GitHub.
//
//   node pack/stage-assets.js [--config pack/pack.json]
// ============================================================================
const fs = require("fs");
const path = require("path");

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

function stage(configPath) {
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const outDir = path.resolve(cfg.outDir, cfg.version);
  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, "modpack_manifest.json"), "utf8"));
  const src = path.resolve(cfg.source);

  const roots = [{ to: "", from: src }].concat(
    (cfg.extraSources || []).map((e) => ({ to: e.to + "/", from: path.resolve(e.from) }))
  );

  let copied = 0, bytes = 0;
  for (const f of manifest.files || []) {
    if (!f.asset) continue;
    const source = roots.find((r) => f.path.startsWith(r.to));
    if (!source) continue;
    const abs = path.join(source.from, f.path.slice(source.to.length));
    if (!fs.existsSync(abs)) { console.log(`! нет файла ${f.path}`); continue; }
    const dst = path.join(outDir, f.asset);
    fs.copyFileSync(abs, dst);
    copied++;
    bytes += fs.statSync(dst).size;
  }
  console.log(`разложено дельта-ассетов: ${copied} (${(bytes / 1048576).toFixed(1)} МБ) → ${outDir}`);
  return copied;
}

if (require.main === module) {
  stage(path.resolve(parseArgs(process.argv).config || path.join(__dirname, "pack.json")));
}

module.exports = { stage };
