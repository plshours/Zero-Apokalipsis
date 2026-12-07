// проверка: во время сверки хэшей главный поток не должен залипать
const { PackUpdater } = require('D:\\dh-pack\\repo\\launcher\\updater.js');

let ticks = 0, maxGap = 0, last = Date.now();
const timer = setInterval(() => {
  const now = Date.now();
  maxGap = Math.max(maxGap, now - last);
  last = now;
  ticks++;
}, 20);

(async () => {
  const up = new PackUpdater({
    installDir: 'D:\\GTA - San Andreas Clean',
    manifestUrls: ['https://github.com/plshours/Zero-Apocalypse/releases/latest/download/modpack_manifest.json'.replace('Zero-Apocalypse', 'Zero-Apokalipsis')]
  });
  const t0 = Date.now();
  await up.fetchManifest();
  const plan = await up.plan({ deep: false });
  const secs = (Date.now() - t0) / 1000;
  clearInterval(timer);
  console.log(`план: mode=${plan.mode} changed=${plan.changed} files=${plan.files.length} parts=${JSON.stringify(plan.parts)}`);
  console.log(`время сверки: ${secs.toFixed(1)} с | тиков таймера: ${ticks} | максимальная задержка: ${maxGap} мс`);
  console.log(maxGap < 500 ? 'ОК: главный поток не блокируется' : 'ПЛОХО: поток залипал');
})();
