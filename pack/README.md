# pack/ — сборка и раздача клиента DEAD HORIZON RP

Конвейер целиком: исходная папка клиента → zip-части → манифест schema 2 → GitHub Releases → дельта-обновление в лаунчере.

Без зависимостей и без Node у игрока: сборка гоняется на твоей машине, у игроков работает только лаунчер.

```
pack/
  pack.json     конфиг: источник, тег релиза, лимит части, дельта-маски
  build.js      хэши файлов, нарезка на части, сборка modpack_manifest.json
  publish.js    заливка частей/дельты/манифеста через gh (манифест — последним)
  serve.js      локальная эмуляция CDN: Range 206, HEAD, CORS, 403 на папку
launcher/
  updater.js       движок: установка, дельта-обновление, repair, компоненты
  updater-cli.js   тот же движок из консоли (проверка без Electron)
  deps_manager.js  интеграция в лаунчер (checkAndAutoUpdate → applyClientPack)
```

## 1. Сборка

```powershell
node pack/build.js
```

Что делает:

1. обходит `source` из `pack.json`, выкидывает `exclude`;
2. считает sha256 каждого файла (4 МБ буфер, 513 файлов ≈ минута);
3. раскладывает по частям: первый сегмент пути = часть (`models/` → `models`), верхний уровень → `core`; папка тяжелее `maxPartBytes` режется на `_1`, `_2`;
4. пакует части `tar.exe -a -cf part_<id>.zip --options=zip:compression=store` (bsdtar из Windows 10+, zip64 сам);
5. пишет `modpack_manifest.json` + `publish.json`.

Лимит ассета на GitHub — 2 ГиБ (2 147 483 648 Б). Отсюда `maxPartBytes: 1.9e9`. Скрипт падает, если часть больше.

## 2. Манифест schema 2

```json
{
  "schema": 2,
  "version": "2.0.0",
  "tag": "v2.0.0-client",
  "mirrors": ["https://github.com/plshours/Zero-Apokalipsis/releases/download/v2.0.0-client"],
  "parts":  [{ "part": "models", "name": "part_models.zip", "size": 1234, "sha256": "…", "files": 94 }],
  "files":  [{ "path": "models/gta3.img", "size": 1234, "sha256": "…", "part": "models" }],
  "components": []
}
```

- `parts` — крупные куски, качаются один раз и распаковываются целиком.
- `files` — то, по чему считается дельта. У файла есть `url`, если он маленький и меняется часто (`deltaGlobs`): такой файл при обновлении тянется отдельно, без перекачки всей части.
- `components` — всё, что добавляется отдельно: `{id, name, kind: "zip"|"file", url, sha256, target, detect[], required}`. Появился новый компонент — лаунчер сам поставит его при следующем старте.

## 3. Публикация

```powershell
node pack/publish.js --dry-run   # что и сколько уйдёт
node pack/publish.js             # заливка
```

Порядок жёсткий: `gh release create` → части → дельта-файлы → `modpack_manifest.json` последним. Клиент никогда не увидит манифест, который ссылается на ещё не загруженный ассет.

Новая версия — новый тег:

1. обновить `tag`/`version` в `pack.json`;
2. положить в `out/<version>/prev_manifest.json` прошлый манифест (иначе дельта соберётся по всем файлам);
3. `node pack/build.js && node pack/publish.js`.

## 4. Проверка до релиза

```powershell
node pack/serve.js D:\dh-pack\out\2.0.0 8099
node launcher/updater-cli.js install --dir D:\test_install --manifest http://127.0.0.1:8099/modpack_manifest.json
node launcher/updater-cli.js install --dir D:\test_install --manifest http://127.0.0.1:8099/modpack_manifest.json   # второй прогон: updated=false
node launcher/updater-cli.js repair  --dir D:\test_install --manifest http://127.0.0.1:8099/modpack_manifest.json
```

Ожидаемо: первый прогон — 10 частей, второй — `updated: false` за секунды, третий — пересчёт хэшей без загрузок.

## 5. Зеркало вместо GitHub

Любой статик, который умеет Range/HEAD/CORS (Cloudflare R2, nginx). Меняется одна строка в манифесте — `mirrors[0]`. GitHub остаётся вторым зеркалом: `updater.js` перебирает `mirrors[]` по очереди при отказе хоста, докачка идёт с места обрыва по `Range`.

## 6. Обновление самого лаунчера

`launcher/updater.js` умеет и это: `stageLauncherUpdate(url, sha256, currentExePath, cacheDir)` кладёт новый exe в `.dh/cache`, пишет `swap-launcher.cmd`, который ждёт разблокировки файла, подменяет и перезапускает. Включается полем в манифесте:

```json
"launcher": { "version": "2.1.0", "url": "https://…/ZombiLauncher.exe", "sha256": "…" }
```

В `main.js` на старте: если `manifest.launcher.version !== app.getVersion()` — стейджим и предлагаем перезапуск (подмена идёт после выхода, чтобы не ловить `EBUSY`).

## 7. Что важно помнить

- Части неизменяемы: поменялось содержимое → новый тег релиза. Иначе старые клиенты получат `sha256`-несовпадение на неизменном URL.
- `sha256` части проверяется до распаковки, `sha256` файла — после скачивания дельты. Битое не распаковывается.
- Распаковка идёт в папку установки, поверх. Свои файлы игрока не трогаются: удаляются только пути из `.dh/state.json`, которых больше нет в манифесте.
- Перед установкой проверяется свободное место: `totalNeed * 1.15 + 200 МБ`.
- Файл нулевого размера персональную ссылку не получает: GitHub отклоняет такой ассет (`400 Bad Content-Length`). Он живёт только внутри части, и при его изменении тянется вся часть.
- Один поток GitHub отдаёт ~0.3 МБ/с на аплоаде; `publish.js --jobs 3` качает три параллельно, а `--jobs 1` выбирается, если канал общий и мешает остальным.
- Если дельта-файл не скачался (ассет не принят релизом), `updater.js` молча переходит на целую часть — установка не падает.


