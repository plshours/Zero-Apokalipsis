# DEAD HORIZON RP — Zero Apokalipsis (Official Mod Pack)

Модульный zombie-apocalypse roleplay для SA-MP 0.3.7: собственный Electron-лаунчер, CEF-интерфейсы, серверная часть на pawn.

## Как это работает

```
pack/        сборка клиента → zip-части → modpack_manifest.json → GitHub Releases
launcher/    лаунчер: установка с нуля, дельта-обновление, repair, компоненты
```

Лаунчер при старте тянет `modpack_manifest.json` из последнего релиза и сравнивает `sha256` каждого файла со своим состоянием в `.dh/state.json`:

- **первый запуск** — качает части (`part_*.zip`), проверяет sha256 каждой, распаковывает;
- **обновление** — качает только изменившиеся файлы (у мелких файлов своя ссылка) и только те части, где поменялись тяжёлые ассеты;
- **починка** — полный проход по хэшам и перезакачка битого;
- **новые компоненты** — всё, что появилось в `components[]`, доустанавливается при следующем старте.

Подробности конвейера: [`pack/README.md`](pack/README.md).

## Legal Disclaimer

DEAD HORIZON RP is an independent fan-made multiplayer modification.
The launcher, CEF UI and packaging tools in this repository are original work.
The `v2.0.0-client` release asset is a ready-to-play client build distributed for the project's own players; the pack tools can also be pointed at a player's own copy of the game (`pack.json → source`).
It is **not affiliated with, endorsed by, or sponsored by Rockstar Games or Take-Two Interactive**.
