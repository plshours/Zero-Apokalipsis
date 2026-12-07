let currentCfg = null;
let currentStatus = null;
let isBusy = false;
let toastTimer = null;

const DEP_ICONS = {
  gta: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>',
  samp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  asiloader: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9 9h6v6H9zM9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2"/></svg>',
  cef_plugin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5M2 12l10 5 10-5"/></svg>',
  cef_runtime: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M7 20h10M12 18v2"/></svg>',
  dh_module: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l7 4v5c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V7l7-4z"/></svg>',
  drivers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4l-5.6 5.6a1.5 1.5 0 0 0 2.1 2.1l5.6-5.6a4 4 0 0 0 5.4-5.4l-2.2 2.2-2.1-2.1 2.2-2.2z"/></svg>'
};

function switchTab(name) {
  document.querySelectorAll(".nav-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".view").forEach((t) => t.classList.toggle("active", t.id === "tab-" + name));
}

function showToast(msg, isOk) {
  const box = document.getElementById("toast-box");
  box.textContent = msg;
  box.className = "toast " + (isOk ? "ok" : "err");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.add("hidden"), 5000);
}

function setBusy(flag) {
  isBusy = flag;
  document.querySelectorAll("#btn-play, #btn-install-all, .act-btn, .dep-btn").forEach((b) => {
    b.disabled = flag;
  });
}

function renderProgress(p) {
  const dockStatus = document.getElementById("dock-status-wrap");
  const dockProg = document.getElementById("dock-progress-wrap");
  const depsProg = document.getElementById("deps-progress-box");

  if (!p || !p.active) {
    dockProg.classList.add("hidden");
    depsProg.classList.add("hidden");
    dockStatus.classList.remove("hidden");
    return;
  }

  dockStatus.classList.add("hidden");
  dockProg.classList.remove("hidden");
  depsProg.classList.remove("hidden");

  const label = p.label || "Загрузка...";
  const pct = Math.max(0, Math.min(100, Number(p.percent) || 0));
  const stats = (p.speedMBs && p.speedMBs !== "—")
    ? `${p.downloadedMB} / ${p.totalMB} МБ • ${p.speedMBs} МБ/с`
    : (p.phase === "extract" ? "Распаковка..." : "Установка...");

  document.getElementById("dl-label").textContent = label;
  document.getElementById("dl-stats").textContent = stats;
  document.getElementById("dl-pct").textContent = pct + "%";
  document.getElementById("dl-fill").style.width = pct + "%";

  document.getElementById("dl-label-2").textContent = label;
  document.getElementById("dl-stats-2").textContent = stats;
  document.getElementById("dl-pct-2").textContent = pct + "%";
  document.getElementById("dl-fill-2").style.width = pct + "%";
}

function renderDepsStatus(st) {
  if (!st) return;
  currentStatus = st;

  const badge = document.getElementById("nav-deps-badge");
  const missing = Number(st.missingCount || 0);
  badge.textContent = String(missing);
  badge.classList.toggle("hidden", missing === 0);

  const playBtn = document.getElementById("btn-play");
  const playTitle = document.getElementById("btn-play-title");
  const playSub = document.getElementById("btn-play-sub");
  const hint = document.getElementById("play-deps-hint");

  if (!st.hasGtaExe) {
    playBtn.classList.add("needs-deps");
    if (st.exists) {
      playTitle.textContent = "УСТАНОВИТЬ КЛИЕНТ (~4.9 ГБ)";
      playSub.textContent = "Скачать сборку целиком";
      hint.className = "dock-hint warn";
      hint.textContent = "Папка выбрана, файлов клиента в ней нет. Нажмите кнопку справа — лаунчер скачает и установит полную сборку.";
    } else {
      playTitle.textContent = "УКАЗАТЬ ПАПКУ УСТАНОВКИ";
      playSub.textContent = "Куда поставить клиент";
      hint.className = "dock-hint warn";
      hint.textContent = "Укажите папку (можно пустую) — лаунчер скачает клиент, SA-MP и CEF-интерфейсы.";
    }
  } else if (missing > 0) {
    playBtn.classList.add("needs-deps");
    playTitle.textContent = `СКАЧАТЬ ЗАВИСИМОСТИ (${missing})`;
    playSub.textContent = "Автоустановка SA-MP / ASI / CEF";
    hint.className = "dock-hint warn";
    hint.textContent = `Не хватает компонентов: ${missing}. Нажмите кнопку справа для автоматической загрузки.`;
  } else {
    playBtn.classList.remove("needs-deps");
    playTitle.textContent = "ИГРАТЬ";
    playSub.textContent = "5.182.4.101:8193";
    hint.className = "dock-hint ok";
    hint.textContent = "Клиент готов — все зависимости (SA-MP 0.3.7-R3, ASI Loader, CEF 89, HUD/Чат) установлены.";
  }

  const list = document.getElementById("deps-list");
  if (!list || !Array.isArray(st.items)) return;
  list.innerHTML = "";

  const pillText = { ok: "Установлено", outdated: "Обновить", missing: "Нет файла" };

  st.items.forEach((it) => {
    const card = document.createElement("div");
    card.className = "dep-card " + it.status;

    const btnHtml = it.canDownload
      ? `<button class="dep-btn ${it.status === "ok" ? "reinstall" : ""}" ${isBusy ? "disabled" : ""} onclick="handleInstallDep('${it.id}', ${it.status === "ok"})">${it.status === "ok" ? "Переустановить" : "Скачать"}</button>`
      : `<button class="dep-btn reinstall" onclick="handlePickGta()">Выбрать</button>`;

    card.innerHTML =
      `<div class="dep-left">` +
        `<div class="dep-icon">${DEP_ICONS[it.id] || DEP_ICONS.gta}</div>` +
        `<div class="dep-meta">` +
          `<div class="dep-title">${it.name}<span class="dep-pill ${it.status}">${pillText[it.status] || it.status}</span></div>` +
          `<div class="dep-desc" title="${it.desc}">${it.desc}</div>` +
        `</div>` +
      `</div>` +
      `<div class="dep-right">` +
        `<span class="dep-size">${it.sizeLabel}</span>` +
        btnHtml +
      `</div>`;

    list.appendChild(card);
  });
}

async function refreshServerStatus() {
  const res = await window.launcherApi.queryServer();
  const dot = document.getElementById("srv-dot");
  const st = document.getElementById("srv-status");
  const ping = document.getElementById("srv-ping");
  const players = document.getElementById("srv-players");
  const bar = document.getElementById("srv-bar");
  const pctEl = document.getElementById("srv-slots-pct");

  if (res.online) {
    const pct = Math.min(100, Math.round((res.players / Math.max(1, res.maxPlayers)) * 100));
    dot.className = "srv-dot online";
    st.textContent = "ОНЛАЙН";
    ping.textContent = res.ping + " ms";
    players.textContent = `${res.players} / ${res.maxPlayers}`;
    bar.style.width = pct + "%";
    pctEl.textContent = pct + "%";
  } else {
    dot.className = "srv-dot offline";
    st.textContent = "ОФЛАЙН";
    ping.textContent = "-- ms";
    players.textContent = "0 / 100";
    bar.style.width = "0%";
    pctEl.textContent = "0%";
  }
}

function reloadCefPreview() {
  const frame = document.getElementById("cef-preview-frame");
  if (frame && currentCfg) {
    frame.src = currentCfg.cefUrl + "?t=" + Date.now();
  }
}

async function handlePrimaryAction() {
  if (isBusy) return;
  if (!currentStatus) return;
  if (!currentStatus.hasGtaExe) {
    if (currentStatus.exists) {
      await handleInstallDep("dh_module", false);
      return;
    }
    switchTab("settings");
    await handlePickGta();
    return;
  }
  if (currentStatus.missingCount > 0) {
    await handleInstallAllDeps();
    return;
  }
  await handleLaunch();
}

async function handleAutoFindGta() {
  const res = await window.launcherApi.autoFindGta();
  if (res.ok && res.gtaPath) {
    currentCfg.gtaPath = res.gtaPath;
    document.getElementById("inp-gta-path").value = res.gtaPath;
    if (res.status) renderDepsStatus(res.status);
  }
  showToast(res.message, res.ok);
}

async function handleLaunch() {
  const nick = document.getElementById("inp-nick").value.trim();
  await window.launcherApi.saveConfig({ nickname: nick });
  const res = await window.launcherApi.launchGame();
  showToast(res.message, res.ok);
}

async function handlePickGta() {
  const res = await window.launcherApi.pickGtaFolder();
  if (!res) return;
  currentCfg.gtaPath = res.gtaPath;
  document.getElementById("inp-gta-path").value = res.gtaPath;
  renderDepsStatus(res.status);
  showToast("Папка GTA SA обновлена и проверена.", true);
}

function handleOpenGta() {
  if (currentCfg && currentCfg.gtaPath) {
    window.launcherApi.openFolder(currentCfg.gtaPath);
  }
}

async function handleRefreshDeps() {
  const st = await window.launcherApi.inspectDeps();
  renderDepsStatus(st);
  showToast(st.allReady ? "Все зависимости установлены и актуальны." : `Не хватает зависимостей: ${st.missingCount}.`, st.allReady);
}

async function handleInstallDep(depId, forceOnline) {
  if (isBusy) return;
  setBusy(true);
  try {
    const res = await window.launcherApi.installDep(depId, Boolean(forceOnline));
    renderProgress(null);
    if (res.status) renderDepsStatus(res.status);
    showToast(res.message, res.ok);
  } finally {
    setBusy(false);
  }
}

async function handleInstallAllDeps() {
  if (isBusy) return;
  setBusy(true);
  try {
    const res = await window.launcherApi.installAllDeps();
    renderProgress(null);
    if (res.status) renderDepsStatus(res.status);
    showToast(res.message, res.ok);
  } finally {
    setBusy(false);
  }
}

async function handleRepairGame(mode) {
  if (isBusy) return;
  setBusy(true);
  try {
    const res = await window.launcherApi.repairGame(mode);
    renderProgress(null);
    if (res.status) renderDepsStatus(res.status);
    showToast(res.message, res.ok);
  } finally {
    setBusy(false);
  }
}

function handleCancelDeps() {
  window.launcherApi.cancelDeps();
}

(async () => {
  window.launcherApi.onDepsProgress((p) => renderProgress(p));

  currentCfg = await window.launcherApi.getConfig();
  document.getElementById("inp-nick").value = currentCfg.nickname || "Fill_Paolini";
  document.getElementById("inp-gta-path").value = currentCfg.gtaPath || "";
  document.getElementById("cef-preview-frame").src = currentCfg.cefUrl;
  renderDepsStatus(currentCfg.status);

  document.getElementById("inp-nick").addEventListener("change", (e) => {
    window.launcherApi.saveConfig({ nickname: e.target.value.trim() });
  });

  await refreshServerStatus();
  setInterval(refreshServerStatus, 8000);

  // Автообновление: при каждом запуске проверяем GitHub (plshours/Zero-Apokalipsis)
  // и автоматически догружаем новые или обновлённые компоненты мод-пака и CEF
  if (currentCfg && currentCfg.status && currentCfg.status.hasGtaExe) {
    setBusy(true);
    try {
      const upd = await window.launcherApi.autoUpdate();
      renderProgress(null);
      if (upd && upd.status) renderDepsStatus(upd.status);
      if (upd && upd.updated) {
        showToast(upd.message, upd.ok);
      }
    } catch (_) {
      renderProgress(null);
    } finally {
      setBusy(false);
    }
  }
})();
