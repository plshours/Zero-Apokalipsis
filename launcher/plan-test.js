// сверка его папки через реальный список адресов из client_manifest.json
const { PackUpdater } = require('C:\\Users\\zxccu\\Downloads\\п\\zombie_rp\\launcher\\updater.js');
const fs = require('fs');

let ticks = 0, maxGap = 0, last = Date.now();
const timer = setInterval(() => {
  const now = Date.now();
  maxGap = Math.max(maxGap, now - last);
  last = now; ticks++;
}, 20);

(async () => {
  const def = JSON.parse(fs.readFileSync('C:\\Users\\zxccu\\Downloads\\п\\zombie_rp\\launcher\\client_manifest.json', 'utf8'));
  const up = new PackUpdater({
    installDir: 'D:\\GTA - San Andreas Clean',
    manifestUrls: def.packManifest
  });
  const t0 = Date.now();
  const m = await up.fetchManifest();
  console.log('манифест:', m.version, '| адрес отработал');
  const plan = await up.plan({ deep: false });
  clearInterval(timer);
  console.log(`план: mode=${plan.mode} changed=${plan.changed} files=${plan.files.map(f => f.path).join(', ')} parts=${JSON.stringify(plan.parts)}`);
  console.log(`сверка ${((Date.now() - t0) / 1000).toFixed(1)} с | максимальная задержка главного потока ${maxGap} мс`);
})();
