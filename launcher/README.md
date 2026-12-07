# launcher/ — исходники лаунчера DEAD HORIZON RP

Electron-лаунчер: окно, CEF-превью HUD, статус сервера, установка клиента и автообновление.

```
main.js           процесс Electron: окно, локальный HTTP для CEF (:27915), IPC, запуск игры
deps_manager.js   менеджер зависимостей: GTA, SA-MP, ASI Loader, CEF, драйверы + мост к updater.js
updater.js        движок обновления клиента по манифесту schema 2 (части, дельта, repair)
updater-cli.js    тот же движок из консоли — проверка без сборки лаунчера
renderer/         интерфейс лаунчера
client_manifest.json  адреса манифеста обновлений
```

## Что происходит на старте

1. `config:get` → `inspectAllDeps()` — что уже есть на диске.
2. Renderer зовёт `autoUpdate()` → `deps_manager.checkAndAutoUpdate()`:
   - папка выбрана, клиента нет → `applyClientPack()` ставит полную сборку (4.9 ГБ, 10 частей);
   - клиент есть → `applyClientPack()` сверяет `sha256` и тянет только изменившееся;
   - параллельно доустанавливаются недостающие CEF/ASI-компоненты.
3. `game:launch` пишет реестр SA-MP и запускает `samp.exe <host>:<port> -n<nick>`.

## Сборка

```powershell
npm i
npm run build          # dist/ZombiLauncher.exe (portable)
```

`package.json → build.files` должен содержать `updater.js`: без него `require("./updater")` в собранном exe падает.

## Установка не поверх, а в пустую папку

`deps_manager.installDependency("dh_module", …)` разрешён даже если `zombi.exe` ещё нет — сборка приносит его с собой. Остальные зависимости (SA-MP-инсталлятор, драйверы) по-прежнему требуют существующий клиент.

## Починка

`deps:repair` (`quick` / `deep`) чистит кэш CEF и гоняет `updater.repair()` — полный проход по `sha256` всех 513 файлов, битое перекачивается. `deep` дополнительно переустанавливает CEF-плагин.
