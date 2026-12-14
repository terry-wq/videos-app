// @ts-check
/**
 * Cliente ES6+ para MediaVault DL.
 * Gestiona envío de descargas, sondeo de progreso en vivo, historial,
 * filtros en cliente, apertura de carpetas locales y notificaciones toast.
 */

(() => {
  "use strict";

  /** @type {{ mode: string, filter: string, search: string, activeJobId: string | null, pollTimer: number | null, historyItems: Array<any> }} */
  const state = {
    mode: "video",
    filter: "all",
    search: "",
    activeJobId: null,
    pollTimer: null,
    historyItems: [],
  };

  const els = {
    form: /** @type {HTMLFormElement} */ (document.getElementById("download-form")),
    urlInput: /** @type {HTMLInputElement} */ (document.getElementById("url-input")),
    platformHint: /** @type {HTMLElement} */ (document.getElementById("platform-hint")),
    btnClearUrl: /** @type {HTMLButtonElement} */ (document.getElementById("btn-clear-url")),
    btnPasteUrl: /** @type {HTMLButtonElement} */ (document.getElementById("btn-paste-url")),
    btnSubmit: /** @type {HTMLButtonElement} */ (document.getElementById("btn-submit")),
    submitLabel: /** @type {HTMLElement} */ (document.getElementById("submit-label")),
    qualitySelect: /** @type {HTMLSelectElement} */ (document.getElementById("quality-select")),
    browserSelect: /** @type {HTMLSelectElement} */ (document.getElementById("browser-select")),
    cookieAdvisory: /** @type {HTMLElement} */ (document.getElementById("cookie-advisory")),
    modeButtons: Array.from(document.querySelectorAll(".mode-btn")),
    activeJobPanel: /** @type {HTMLElement} */ (document.getElementById("active-job-panel")),
    activeStatusLabel: /** @type {HTMLElement} */ (document.getElementById("active-status-label")),
    activeEngineLabel: /** @type {HTMLElement} */ (document.getElementById("active-engine-label")),
    activePercentLabel: /** @type {HTMLElement} */ (document.getElementById("active-percent-label")),
    activeProgressBar: /** @type {HTMLElement} */ (document.getElementById("active-progress-bar")),
    activeErrorBox: /** @type {HTMLElement} */ (document.getElementById("active-error-box")),
    historyContainer: /** @type {HTMLElement} */ (document.getElementById("history-container")),
    historySearch: /** @type {HTMLInputElement} */ (document.getElementById("history-search")),
    filterButtons: Array.from(document.querySelectorAll(".filter-btn")),
    downloadsPathLabel: /** @type {HTMLElement} */ (document.getElementById("downloads-path-label")),
    btnOpenRootFolder: /** @type {HTMLButtonElement} */ (document.getElementById("btn-open-root-folder")),
    btnRefreshHealth: /** @type {HTMLButtonElement} */ (document.getElementById("btn-refresh-health")),
    healthYtdlp: /** @type {HTMLElement} */ (document.getElementById("health-ytdlp")),
    healthGallerydl: /** @type {HTMLElement} */ (document.getElementById("health-gallerydl")),
    healthFfmpeg: /** @type {HTMLElement} */ (document.getElementById("health-ffmpeg")),
    toastContainer: /** @type {HTMLElement} */ (document.getElementById("toast-container")),
  };

  /**
   * Formatea bytes a unidades legibles.
   * @param {number} bytes
   * @returns {string}
   */
  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const value = bytes / 1024 ** exp;
    return `${value.toFixed(exp === 0 ? 0 : 1)} ${units[exp]}`;
  }

  /**
   * Formatea marcas de tiempo ISO a hora local legible.
   * @param {string} isoString
   * @returns {string}
   */
  function formatDate(isoString) {
    try {
      const date = new Date(isoString);
      return new Intl.DateTimeFormat("es-ES", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      }).format(date);
    } catch {
      return isoString;
    }
  }

  /**
   * Detecta la plataforma probable según la URL ingresada.
   * @param {string} rawUrl
   * @returns {string}
   */
  function detectPlatform(rawUrl) {
    const lower = rawUrl.toLowerCase();
    if (!lower.trim()) return "Soporta video, audio y galerías";
    if (lower.includes("youtube.com") || lower.includes("youtu.be")) return "Detectado: YouTube";
    if (lower.includes("twitter.com") || lower.includes("x.com")) return "Detectado: X / Twitter";
    if (lower.includes("instagram.com")) return "Detectado: Instagram";
    if (lower.includes("tiktok.com")) return "Detectado: TikTok";
    if (lower.includes("reddit.com") || lower.includes("redd.it")) return "Detectado: Reddit";
    if (lower.includes("twitch.tv")) return "Detectado: Twitch";
    return "Enlace web detectado";
  }

  /**
   * Muestra una notificación tipo toast accesible.
   * @param {string} message
   * @param {"info" | "success" | "warning" | "error"} [variant="info"]
   */
  function showToast(message, variant = "info") {
    const styles = {
      info: "border-slate-700 bg-slate-900/95 text-slate-100",
      success: "border-emerald-500/40 bg-slate-900/95 text-emerald-200",
      warning: "border-amber-500/40 bg-slate-900/95 text-amber-200",
      error: "border-rose-500/40 bg-slate-900/95 text-rose-200",
    };

    const toast = document.createElement("div");
    toast.className = `toast-enter pointer-events-auto rounded-xl border px-4 py-3 text-xs font-medium shadow-lg backdrop-blur-md ${styles[variant]}`;
    toast.setAttribute("role", "status");
    toast.textContent = message;

    els.toastContainer.appendChild(toast);
    window.setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 200ms ease";
      window.setTimeout(() => toast.remove(), 220);
    }, 4200);
  }

  /**
   * Realiza una petición JSON centralizando extracción de errores FastAPI.
   * @param {string} url
   * @param {RequestInit} [options]
   * @returns {Promise<any>}
   */
  async function apiFetch(url, options = {}) {
    const response = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });

    if (response.status === 204) return null;

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (!response.ok) {
      let detail = `Error HTTP ${response.status}`;
      if (data && typeof data.detail === "string") {
        detail = data.detail;
      } else if (data && Array.isArray(data.detail) && data.detail[0]?.msg) {
        detail = data.detail[0].msg;
      }
      throw new Error(detail);
    }

    return data;
  }

  function updateModeControls() {
    els.modeButtons.forEach((btn) => {
      const btnMode = btn.getAttribute("data-mode");
      const active = btnMode === state.mode;
      btn.classList.toggle("bg-indigo-600", active);
      btn.classList.toggle("text-white", active);
      btn.classList.toggle("text-slate-400", !active);
      btn.classList.toggle("hover:text-white", !active);
      btn.setAttribute("aria-checked", active ? "true" : "false");
    });
    els.qualitySelect.disabled = state.mode !== "video";
  }

  function updateBrowserAdvisory() {
    const val = els.browserSelect.value;
    const risky = val === "chrome" || val === "edge" || val === "brave" || val === "opera";
    els.cookieAdvisory.classList.toggle("hidden", !risky);
  }

  function updateUrlFieldActions() {
    const hasValue = els.urlInput.value.trim().length > 0;
    els.btnClearUrl.classList.toggle("hidden", !hasValue);
    els.platformHint.textContent = detectPlatform(els.urlInput.value);
  }

  /**
   * Actualiza la barra y estado del trabajo en curso.
   * @param {any} job
   */
  function renderActiveJob(job) {
    els.activeJobPanel.classList.remove("hidden");
    els.activeStatusLabel.textContent = job.status_message;
    els.activeEngineLabel.textContent = job.engine || "motor dual";
    els.activePercentLabel.textContent = `${Number(job.progress_percent || 0).toFixed(1)}%`;
    els.activeProgressBar.style.width = `${Math.min(100, Math.max(0, job.progress_percent || 0))}%`;

    if (job.status === "failed") {
      els.activeProgressBar.classList.remove("bg-indigo-500", "bg-emerald-500", "progress-shimmer");
      els.activeProgressBar.classList.add("bg-rose-500");
      els.activeErrorBox.textContent = job.error_detail || "Error desconocido durante la descarga.";
      els.activeErrorBox.classList.remove("hidden");
    } else if (job.status === "completed") {
      els.activeProgressBar.classList.remove("bg-indigo-500", "bg-rose-500", "progress-shimmer");
      els.activeProgressBar.classList.add("bg-emerald-500");
      els.activeErrorBox.classList.add("hidden");
    } else {
      els.activeProgressBar.classList.remove("bg-emerald-500", "bg-rose-500");
      els.activeProgressBar.classList.add("bg-indigo-500", "progress-shimmer");
      els.activeErrorBox.classList.add("hidden");
    }
  }

  /**
   * @param {boolean} busy
   */
  function setSubmitting(busy) {
    els.btnSubmit.disabled = busy;
    els.submitLabel.textContent = busy ? "Procesando..." : "Descargar";
  }

  /**
   * Inicia el sondeo asíncrono hasta completar o fallar.
   * @param {string} jobId
   */
  function startPolling(jobId) {
    if (state.pollTimer !== null) {
      window.clearInterval(state.pollTimer);
    }
    state.activeJobId = jobId;

    const poll = async () => {
      try {
        const job = await apiFetch(`/api/downloads/${encodeURIComponent(jobId)}`);
        renderActiveJob(job);

        if (job.status === "completed" || job.status === "failed") {
          if (state.pollTimer !== null) {
            window.clearInterval(state.pollTimer);
            state.pollTimer = null;
          }
          setSubmitting(false);
          await loadHistory();

          if (job.status === "completed") {
            showToast(
              `Descarga lista (${job.files.length} archivo${job.files.length === 1 ? "" : "s"}).`,
              "success"
            );
          } else {
            showToast(job.error_detail || "La descarga no pudo completarse.", "error");
          }
        }
      } catch (err) {
        if (state.pollTimer !== null) {
          window.clearInterval(state.pollTimer);
          state.pollTimer = null;
        }
        setSubmitting(false);
        showToast(err instanceof Error ? err.message : "Error al consultar el progreso.", "error");
      }
    };

    void poll();
    state.pollTimer = window.setInterval(poll, 900);
  }

  /**
   * Construye un elemento seguro del historial usando DOM API (sin HTML sin escapar).
   * @param {any} item
   * @returns {HTMLElement}
   */
  function buildHistoryCard(item) {
    const card = document.createElement("article");
    card.className = "glass-panel rounded-2xl p-4 sm:p-5 space-y-3";

    const topRow = document.createElement("div");
    topRow.className = "flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between";

    const infoBlock = document.createElement("div");
    infoBlock.className = "min-w-0 space-y-1";

    const urlLink = document.createElement("p");
    urlLink.className = "truncate text-sm font-semibold text-white";
    urlLink.title = item.url;
    urlLink.textContent = item.url;

    const metaRow = document.createElement("div");
    metaRow.className = "flex flex-wrap items-center gap-2 text-xs text-slate-400";

    const statusText = document.createElement("span");
    /** @type {Record<string, { label: string, cls: string }>} */
    const statusMap = {
      completed: { label: "Completado", cls: "text-emerald-400 font-medium" },
      failed: { label: "Error", cls: "text-rose-400 font-medium" },
      running: { label: "En progreso", cls: "text-indigo-300 font-medium" },
      queued: { label: "En cola", cls: "text-slate-300 font-medium" },
    };
    const st = statusMap[String(item.status)] || statusMap.queued;
    statusText.className = st.cls;
    statusText.textContent = st.label;

    const sep1 = document.createElement("span");
    sep1.setAttribute("aria-hidden", "true");
    sep1.textContent = "·";

    const engineSpan = document.createElement("span");
    engineSpan.className = "font-mono-tabular";
    engineSpan.textContent = item.engine ? `${item.engine}${item.fallback_used ? " (respaldo)" : ""}` : item.mode;

    const sep2 = document.createElement("span");
    sep2.setAttribute("aria-hidden", "true");
    sep2.textContent = "·";

    const dateSpan = document.createElement("span");
    dateSpan.className = "tabular-nums";
    dateSpan.textContent = formatDate(item.created_at);

    metaRow.append(statusText, sep1, engineSpan, sep2, dateSpan);
    infoBlock.append(urlLink, metaRow);

    const actionRow = document.createElement("div");
    actionRow.className = "flex items-center gap-2 shrink-0";

    if (item.status === "completed") {
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className =
        "min-h-[36px] whitespace-nowrap rounded-lg border border-slate-700/80 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-800";
      openBtn.textContent = "Abrir carpeta";
      openBtn.addEventListener("click", () => void openFolder(item.job_id));
      actionRow.appendChild(openBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className =
      "min-h-[36px] whitespace-nowrap rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-1.5 text-xs font-medium text-slate-400 transition-colors hover:border-rose-500/40 hover:text-rose-300";
    delBtn.textContent = "Eliminar";
    delBtn.addEventListener("click", () => void deleteHistoryEntry(item.job_id));
    actionRow.appendChild(delBtn);

    topRow.append(infoBlock, actionRow);
    card.appendChild(topRow);

    if (item.error_detail) {
      const errEl = document.createElement("p");
      errEl.className = "rounded-xl border border-rose-500/25 bg-rose-500/10 p-3 text-xs text-rose-200";
      errEl.textContent = item.error_detail;
      card.appendChild(errEl);
    }

    if (Array.isArray(item.files) && item.files.length > 0) {
      const filesList = document.createElement("div");
      filesList.className = "divide-y divide-slate-800/80 rounded-xl border border-slate-800/80 bg-slate-950/50";

      item.files.forEach((/** @type {any} */ file) => {
        const row = document.createElement("div");
        row.className = "flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between";

        const fileMeta = document.createElement("div");
        fileMeta.className = "min-w-0 flex items-center gap-3";

        const typeLabel = document.createElement("span");
        typeLabel.className = "text-xs font-mono-tabular uppercase text-indigo-400 shrink-0";
        typeLabel.textContent = file.media_type;

        const nameEl = document.createElement("span");
        nameEl.className = "truncate text-xs font-medium text-slate-200";
        nameEl.title = file.filename;
        nameEl.textContent = file.filename;

        const sizeEl = document.createElement("span");
        sizeEl.className = "text-xs font-mono-tabular text-slate-500 shrink-0";
        sizeEl.textContent = formatBytes(file.size_bytes);

        fileMeta.append(typeLabel, nameEl, sizeEl);

        const dlLink = document.createElement("a");
        dlLink.className =
          "inline-flex min-h-[34px] items-center justify-center whitespace-nowrap shrink-0 rounded-lg bg-indigo-600/90 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-500";
        dlLink.textContent = "Guardar archivo";
        dlLink.download = file.filename;
        // Validación estricta para permitir solo rutas internas seguras
        dlLink.href =
          typeof file.download_url === "string" && file.download_url.startsWith("/api/files/")
            ? file.download_url
            : "#";

        row.append(fileMeta, dlLink);
        filesList.appendChild(row);
      });

      card.appendChild(filesList);
    }

    return card;
  }

  function renderHistory() {
    els.historyContainer.replaceChildren();

    const query = state.search.trim().toLowerCase();
    const filtered = state.historyItems.filter((item) => {
      if (state.filter !== "all" && item.status !== state.filter) return false;
      if (!query) return true;
      const urlMatch = (item.url || "").toLowerCase().includes(query);
      const fileMatch =
        Array.isArray(item.files) &&
        item.files.some((/** @type {any} */ f) => (f.filename || "").toLowerCase().includes(query));
      return urlMatch || fileMatch;
    });

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "glass-panel rounded-2xl p-8 text-center space-y-1.5";
      const title = document.createElement("p");
      title.className = "text-sm font-semibold text-slate-200";
      title.textContent =
        state.historyItems.length === 0
          ? "Aún no hay descargas registradas"
          : "No hay resultados para el filtro aplicado";
      const sub = document.createElement("p");
      sub.className = "text-xs text-slate-400";
      sub.textContent =
        "Pega un enlace arriba y pulsa Descargar para conservar archivos en tu carpeta local.";
      empty.append(title, sub);
      els.historyContainer.appendChild(empty);
      return;
    }

    filtered.forEach((item) => {
      els.historyContainer.appendChild(buildHistoryCard(item));
    });
  }

  async function loadHistory() {
    try {
      const data = await apiFetch("/api/history");
      state.historyItems = Array.isArray(data.items) ? data.items : [];
      if (data.downloads_dir) {
        els.downloadsPathLabel.textContent = `Carpeta local: ${data.downloads_dir}`;
      }
      renderHistory();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo cargar el historial.", "error");
    }
  }

  async function loadHealth() {
    try {
      const health = await apiFetch("/api/health");
      /**
       * @param {HTMLElement} el
       * @param {boolean} ok
       * @param {string} okText
       * @param {string} failText
       */
      const setBadge = (el, ok, okText, failText) => {
        el.textContent = ok ? okText : failText;
        el.className = `text-xs font-mono-tabular font-medium ${ok ? "text-emerald-400" : "text-amber-400"}`;
      };
      setBadge(els.healthYtdlp, Boolean(health.yt_dlp_available), "Instalado", "Faltante");
      setBadge(els.healthGallerydl, Boolean(health.gallery_dl_available), "Instalado", "Faltante");
      setBadge(els.healthFfmpeg, Boolean(health.ffmpeg_available), "Disponible", "No detectado");
    } catch {
      els.healthYtdlp.textContent = "Sin conexión";
      els.healthGallerydl.textContent = "Sin conexión";
      els.healthFfmpeg.textContent = "Sin conexión";
    }
  }

  /**
   * @param {string | null} [jobId=null]
   */
  async function openFolder(jobId = null) {
    try {
      const data = await apiFetch("/api/open-folder", {
        method: "POST",
        body: JSON.stringify(jobId ? { job_id: jobId } : {}),
      });
      showToast(data.message || "Carpeta local abierta.", "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo abrir la carpeta.", "warning");
    }
  }

  /**
   * @param {string} jobId
   */
  async function deleteHistoryEntry(jobId) {
    try {
      await apiFetch(`/api/history/${encodeURIComponent(jobId)}`, { method: "DELETE" });
      state.historyItems = state.historyItems.filter((item) => item.job_id !== jobId);
      renderHistory();
      showToast("Registro y archivos eliminados.", "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Error al eliminar el registro.", "error");
    }
  }

  // Registro de eventos
  els.modeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      state.mode = btn.getAttribute("data-mode") || "video";
      updateModeControls();
    });
  });

  els.browserSelect.addEventListener("change", updateBrowserAdvisory);
  els.urlInput.addEventListener("input", updateUrlFieldActions);

  els.btnClearUrl.addEventListener("click", () => {
    els.urlInput.value = "";
    updateUrlFieldActions();
    els.urlInput.focus();
  });

  els.btnPasteUrl.addEventListener("click", async () => {
    if (!navigator.clipboard?.readText) {
      showToast("Tu navegador bloquea lectura automática del portapapeles. Usa Ctrl+V.", "warning");
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) {
        els.urlInput.value = text.trim();
        updateUrlFieldActions();
        showToast("Enlace pegado desde el portapapeles.", "info");
      }
    } catch {
      showToast("Concede permiso de portapapeles o pega manualmente con Ctrl+V.", "warning");
    }
  });

  els.filterButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      state.filter = btn.getAttribute("data-filter") || "all";
      els.filterButtons.forEach((item) => {
        const active = item.getAttribute("data-filter") === state.filter;
        item.classList.toggle("bg-slate-800", active);
        item.classList.toggle("text-white", active);
        item.classList.toggle("text-slate-400", !active);
      });
      renderHistory();
    });
  });

  els.historySearch.addEventListener("input", () => {
    state.search = els.historySearch.value;
    renderHistory();
  });

  els.btnOpenRootFolder.addEventListener("click", () => void openFolder(null));
  els.btnRefreshHealth.addEventListener("click", () => void loadHealth());

  els.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const rawUrl = els.urlInput.value.trim();
    if (!rawUrl) {
      showToast("Introduce una URL válida antes de descargar.", "warning");
      els.urlInput.focus();
      return;
    }

    setSubmitting(true);
    try {
      const payload = {
        url: rawUrl,
        mode: state.mode,
        quality: els.qualitySelect.value,
        browser: els.browserSelect.value,
      };
      const job = await apiFetch("/api/downloads", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      renderActiveJob(job);
      if (job.cookie_warning) {
        showToast(job.cookie_warning, "warning");
      }
      startPolling(job.job_id);
    } catch (err) {
      setSubmitting(false);
      showToast(err instanceof Error ? err.message : "No se pudo iniciar la descarga.", "error");
    }
  });

  // Inicialización
  updateModeControls();
  updateBrowserAdvisory();
  updateUrlFieldActions();
  void loadHistory();
  void loadHealth();
})();
