#!/usr/bin/env node
// ============================================================================
// launcher/updater-cli.js — проверка движка обновления без Electron
//   node launcher/updater-cli.js info    --dir D:\test
//   node launcher/updater-cli.js check   --dir D:\test --manifest http://127.0.0.1:8099/modpack_manifest.json
//   node launcher/updater-cli.js install --dir D:\test --manifest http://127.0.0.1:8099/modpack_manifest.json
//   node launcher/updater-cli.js repair  --dir D:\test --manifest http://127.0.0.1:8099/modpack_manifest.json
// ============================================================================
const path = require("path");
const { PackUpdater } = require("./updater");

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

async function main() {
  const [cmd] = process.argv.slice(2);
  const args = parseArgs(process.argv);
  const dir = path.resolve(args.dir || "./test_install");
  const manifestUrls = args.manifest ? [String(args.manifest)] : [];

  const updater = new PackUpdater({
    installDir: dir,
    manifestUrls,
    mirrorBase: args.base ? String(args.base) : null,
    onProgress: (p) => {
      const pct = p.percent != null ? String(p.percent).padStart(3) + "%" : "   ";
      const extra = p.totalLabel && p.totalLabel !== "—" ? `  ${p.loadedLabel}/${p.totalLabel}  ${p.speed} МБ/с` : "";
      process.stdout.write(`\r${p.phase.padEnd(9)} ${pct}  ${(p.label || "").padEnd(52)}${extra}`.slice(0, 160));
      if (p.phase === "done") process.stdout.write("\n");
    }
  });

  if (cmd === "info") {
    console.log(`папка:   ${dir}`);
    console.log(`состояние: ${JSON.stringify(updater.installedInfo(), null, 2)}`);
    return;
  }
  if (!manifestUrls.length) throw new Error("нужен --manifest URL");

  const t0 = Date.now();
  const res = await updater.sync({ deep: cmd === "repair" });
  console.log(`\nитог: ${JSON.stringify(res)}  за ${((Date.now() - t0) / 1000).toFixed(1)} с`);
}

main().catch((e) => { console.error("\nОШИБКА:", e.message); process.exit(1); });
