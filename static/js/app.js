// @ts-check
/**
 * Cliente ES6+ para MediaVault DL.
 * Gestiona vista previa previa a la descarga, colecciones, reproducción en vivo
 * dentro del navegador, descarga al dispositivo y registro de actividad legible.
 */

(() => {
  "use strict";

  /** @type {{
   *   view: "library" | "collections" | "logs",
   *   mode: string,
   *   filter: string,
   *   collectionFilter: string,
   *   search: string,
   *   logFilter: string,
   *   logSearch: string,
   *   activeJobId: string | null,
   *   pollTimer: number | null,
   *   historyItems: Array<any>,
   *   collections: Array<any>,
   *   logs: Array<any>,
   *   previewData: any | null
   * }} */
  const state = {
    view: "library",
    mode: "video",
    filter: "all",
    collectionFilter: "all",
    search: "",
    logFilter: "all",
    logSearch: "",
    activeJobId: null,
    pollTimer: null,
    historyItems: [],
    collections: [],
    logs: [],
    previewData: null,
  };

  const els = {
    viewLibrary: /** @type {HTMLElement} */ (document.getElementById("view-library")),
    viewCollections: /** @type {HTMLElement} */ (document.getElementById("view-collections")),
    viewLogs: /** @type {HTMLElement} */ (document.getElementById("view-logs")),
    navViewBtns: Array.from(document.querySelectorAll(".nav-view-btn")),

    form: /** @type {HTMLFormElement} */ (document.getElementById("download-form")),
    urlInput: /** @type {HTMLInputElement} */ (document.getElementById("url-input")),
    platformHint: /** @type {HTMLElement} */ (document.getElementById("platform-hint")),
    btnClearUrl: /** @type {HTMLButtonElement} */ (document.getElementById("btn-clear-url")),
    btnPasteUrl: /** @type {HTMLButtonElement} */ (document.getElementById("btn-paste-url")),
    btnPreview: /** @type {HTMLButtonElement} */ (document.getElementById("btn-preview")),
    previewBtnLabel: /** @type {HTMLElement} */ (document.getElementById("preview-btn-label")),
    btnSubmit: /** @type {HTMLButtonElement} */ (document.getElementById("btn-submit")),
    submitLabel: /** @type {HTMLElement} */ (document.getElementById("submit-label")),
    qualitySelect: /** @type {HTMLSelectElement} */ (document.getElementById("quality-select")),
    collectionSelect: /** @type {HTMLSelectElement} */ (document.getElementById("collection-select")),
    browserSelect: /** @type {HTMLSelectElement} */ (document.getElementById("browser-select")),
    cookieAdvisory: /** @type {HTMLElement} */ (document.getElementById("cookie-advisory")),
    modeButtons: Array.from(document.querySelectorAll(".mode-btn")),

    previewCard: /** @type {HTMLElement} */ (document.getElementById("preview-card")),
    previewThumbImg: /** @type {HTMLImageElement} */ (document.getElementById("preview-thumb-img")),
    previewVideoEl: /** @type {HTMLVideoElement} */ (document.getElementById("preview-video-el")),
    previewFallbackLabel: /** @type {HTMLElement} */ (document.getElementById("preview-fallback-label")),
    previewPlatform: /** @type {HTMLElement} */ (document.getElementById("preview-platform")),
    previewAuthor: /** @type {HTMLElement} */ (document.getElementById("preview-author")),
    previewDurationSep: /** @type {HTMLElement} */ (document.getElementById("preview-duration-sep")),
    previewDuration: /** @type {HTMLElement} */ (document.getElementById("preview-duration")),
    previewTitle: /** @type {HTMLElement} */ (document.getElementById("preview-title")),
    previewItemsSummary: /** @type {HTMLElement} */ (document.getElementById("preview-items-summary")),
    previewGalleryStrip: /** @type {HTMLElement} */ (document.getElementById("preview-gallery-strip")),
    previewNotice: /** @type {HTMLElement} */ (document.getElementById("preview-notice")),
    btnConfirmPreview: /** @type {HTMLButtonElement} */ (document.getElementById("btn-confirm-preview-download")),
    btnDismissPreview: /** @type {HTMLButtonElement} */ (document.getElementById("btn-dismiss-preview")),

    activeJobPanel: /** @type {HTMLElement} */ (document.getElementById("active-job-panel")),
    activeStatusLabel: /** @type {HTMLElement} */ (document.getElementById("active-status-label")),
    activePercentLabel: /** @type {HTMLElement} */ (document.getElementById("active-percent-label")),
    activeProgressBar: /** @type {HTMLElement} */ (document.getElementById("active-progress-bar")),
    activeErrorBox: /** @type {HTMLElement} */ (document.getElementById("active-error-box")),
    activeErrorSummary: /** @type {HTMLElement} */ (document.getElementById("active-error-summary")),
    activeErrorExplanation: /** @type {HTMLElement} */ (document.getElementById("active-error-explanation")),
    activeErrorSuggestion: /** @type {HTMLElement} */ (document.getElementById("active-error-suggestion")),
    activeErrorDetailWrap: document.getElementById("active-error-detail-wrap"),
    activeErrorDetail: document.getElementById("active-error-detail"),

    historyContainer: /** @type {HTMLElement} */ (document.getElementById("history-container")),
    historySearch: /** @type {HTMLInputElement} */ (document.getElementById("history-search")),
    historyCollectionFilter: /** @type {HTMLSelectElement} */ (document.getElementById("history-collection-filter")),
    filterButtons: Array.from(document.querySelectorAll(".filter-btn")),
    btnOpenRootFolder: /** @type {HTMLButtonElement} */ (document.getElementById("btn-open-root-folder")),

    collectionForm: /** @type {HTMLFormElement} */ (document.getElementById("collection-form")),
    collectionNameInput: /** @type {HTMLInputElement} */ (document.getElementById("collection-name-input")),
    collectionDescInput: /** @type {HTMLInputElement} */ (document.getElementById("collection-desc-input")),
    collectionsGrid: /** @type {HTMLElement} */ (document.getElementById("collections-grid")),

    logsContainer: /** @type {HTMLElement} */ (document.getElementById("logs-container")),
    logsSearch: /** @type {HTMLInputElement} */ (document.getElementById("logs-search")),
    logFilterBtns: Array.from(document.querySelectorAll(".log-filter-btn")),
    btnClearLogs: /** @type {HTMLButtonElement} */ (document.getElementById("btn-clear-logs")),

    mediaModal: /** @type {HTMLElement} */ (document.getElementById("media-modal")),
    modalTitle: /** @type {HTMLElement} */ (document.getElementById("modal-title")),
    modalSubtitle: /** @type {HTMLElement} */ (document.getElementById("modal-subtitle")),
    modalDownloadBtn: /** @type {HTMLAnchorElement} */ (document.getElementById("modal-download-btn")),
    modalCloseBtn: /** @type {HTMLButtonElement} */ (document.getElementById("modal-close-btn")),
    modalBody: /** @type {HTMLElement} */ (document.getElementById("modal-body")),

    toastContainer: /** @type {HTMLElement} */ (document.getElementById("toast-container")),
  };

  /**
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
   * @param {number | null | undefined} totalSeconds
   * @returns {string}
   */
  function formatDuration(totalSeconds) {
    if (!Number.isFinite(totalSeconds) || !totalSeconds || totalSeconds <= 0) return "";
    const mins = Math.floor(totalSeconds / 60);
    const secs = Math.floor(totalSeconds % 60);
    return `${mins}:${String(secs).padStart(2, "0")}`;
  }

  /**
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
   * @param {string} rawInput
   * @returns {string}
   */
  function extractCleanUrl(rawInput) {
    const trimmed = String(rawInput || "").trim();
    if (!trimmed) return "";
    const iframeMatch = trimmed.match(/src=["'](https?:\/\/[^"']+)["']/i);
    if (iframeMatch && iframeMatch[1]) return iframeMatch[1].trim();
    const urlMatch = trimmed.match(/https?:\/\/[^\s"'<>]+/i);
    if (urlMatch && urlMatch[0]) return urlMatch[0].replace(/[),.;]+$/, "");
    if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/|\?|$)/i.test(trimmed)) return `https://${trimmed}`;
    return trimmed;
  }

  /**
   * @param {string} rawUrl
   * @returns {string}
   */
  function detectPlatform(rawUrl) {
    const lower = extractCleanUrl(rawUrl).toLowerCase();
    if (!lower.trim()) return "Videos, audios e imágenes";
    if (lower.includes("youtube.com") || lower.includes("youtu.be")) return "YouTube";
    if (
      lower.includes("twitter.com") ||
      lower.includes("x.com") ||
      lower.includes("fxtwitter.com") ||
      lower.includes("vxtwitter.com") ||
      lower.includes("fixupx.com")
    ) {
      return "X (Twitter)";
    }
    if (
      lower.includes("instagram.com") ||
      lower.includes("ddinstagram.com") ||
      lower.includes("kkinstagram.com") ||
      lower.includes("eeinstagram.com")
    ) {
      return "Instagram";
    }
    if (lower.includes("facebook.com") || lower.includes("fb.watch") || lower.includes("fb.com")) {
      return "Facebook";
    }
    if (lower.includes("tiktok.com")) return "TikTok";
    if (lower.includes("reddit.com") || lower.includes("redd.it")) return "Reddit";
    if (lower.includes("twitch.tv")) return "Twitch";
    if (lower.includes("pornhub.")) return "Pornhub";
    return "Enlace web";
  }

  /** @type {any} */
  let previewHlsInstance = null;

  function destroyPreviewHls() {
    if (previewHlsInstance) {
      try {
        previewHlsInstance.destroy();
      } catch {
        // Ignorar
      }
      previewHlsInstance = null;
    }
  }

  /**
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
   * @param {string} url
   * @param {RequestInit} [options]
   * @returns {Promise<any>}
   */
  async function apiFetch(url, options = {}) {
    const response = await fetch(url, {
      cache: "no-store",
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
      let detail = "Ocurrió un problema inesperado al procesar tu solicitud.";
      if (data && typeof data.detail === "string") {
        detail = data.detail;
      } else if (data && Array.isArray(data.detail) && data.detail[0]?.msg) {
        detail = data.detail[0].msg;
      }
      throw new Error(detail);
    }

    return data;
  }

  /**
   * @param {"library" | "collections" | "logs"} viewName
   */
  function switchView(viewName) {
    state.view = viewName;
    els.viewLibrary.classList.toggle("hidden", viewName !== "library");
    els.viewCollections.classList.toggle("hidden", viewName !== "collections");
    els.viewLogs.classList.toggle("hidden", viewName !== "logs");

    els.navViewBtns.forEach((btn) => {
      const active = btn.getAttribute("data-view") === viewName;
      const isMobileTab = Boolean(btn.closest("[role='tablist']"));
      if (isMobileTab) {
        btn.classList.toggle("bg-indigo-600", active);
        btn.classList.toggle("text-white", active);
        btn.classList.toggle("text-slate-400", !active);
      } else {
        btn.classList.toggle("text-white", active);
        btn.classList.toggle("text-slate-400", !active);
      }
    });

    if (viewName === "logs") {
      void loadLogs();
    }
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
   * @param {any} preview
   */
  function renderPreviewCard(preview) {
    state.previewData = preview;
    els.previewCard.classList.remove("hidden");

    els.previewPlatform.textContent = preview.platform || "Web";
    els.previewAuthor.textContent = preview.uploader || "Autor desconocido";
    els.previewTitle.textContent = preview.title || "Contenido multimedia";

    const dur = formatDuration(preview.duration_seconds);
    if (dur) {
      els.previewDuration.textContent = dur;
      els.previewDuration.classList.remove("hidden");
      els.previewDurationSep.classList.remove("hidden");
    } else {
      els.previewDuration.classList.add("hidden");
      els.previewDurationSep.classList.add("hidden");
    }

    const itemsCount = Number(preview.items_count || 1);
    els.previewItemsSummary.textContent =
      itemsCount > 1
        ? `Incluye ${itemsCount} archivos multimedia en esta publicación.`
        : `Contenido listo para guardar como ${
            preview.suggested_mode === "audio"
              ? "audio"
              : preview.suggested_mode === "gallery"
              ? "imagen o galería"
              : "video"
          }.`;

    destroyPreviewHls();
    els.previewThumbImg.classList.add("hidden");
    els.previewVideoEl.classList.add("hidden");
    els.previewVideoEl.removeAttribute("src");
    els.previewVideoEl.removeAttribute("poster");
    els.previewFallbackLabel.classList.add("hidden");

    if (preview.preview_video_url && preview.preview_video_url.startsWith("/api/")) {
      const videoUrl = preview.preview_video_url;
      if (preview.thumbnail_url && preview.thumbnail_url.startsWith("/api/")) {
        els.previewVideoEl.poster = preview.thumbnail_url;
      }
      const isHls = videoUrl.includes("/api/hls-proxy") || /\.m3u8(\?|$)/i.test(videoUrl);
      const mp4Fallback = videoUrl.replace("/api/hls-proxy?", "/api/hls-preview?");
      let fallbackTried = false;
      els.previewVideoEl.onerror = () => {
        if (isHls && !fallbackTried) {
          fallbackTried = true;
          destroyPreviewHls();
          els.previewVideoEl.preload = "auto";
          els.previewVideoEl.src = mp4Fallback;
          els.previewVideoEl.load();
          return;
        }
        els.previewVideoEl.classList.add("hidden");
        if (preview.thumbnail_url && preview.thumbnail_url.startsWith("/api/")) {
          els.previewThumbImg.src = preview.thumbnail_url;
          els.previewThumbImg.classList.remove("hidden");
        } else {
          els.previewFallbackLabel.classList.remove("hidden");
        }
      };
      // @ts-ignore Hls loaded globally via CDN
      const HlsLib = window.Hls;
      if (isHls && HlsLib && HlsLib.isSupported()) {
        const hls = new HlsLib({ enableWorker: false, lowLatencyMode: false });
        previewHlsInstance = hls;
        hls.on(HlsLib.Events.ERROR, (/** @type {any} */ _ev, /** @type {any} */ data) => {
          if (data && data.fatal && !fallbackTried) {
            fallbackTried = true;
            destroyPreviewHls();
            els.previewVideoEl.preload = "auto";
            els.previewVideoEl.src = mp4Fallback;
            els.previewVideoEl.load();
          }
        });
        hls.loadSource(videoUrl);
        hls.attachMedia(els.previewVideoEl);
      } else if (isHls && !els.previewVideoEl.canPlayType("application/vnd.apple.mpegurl")) {
        fallbackTried = true;
        els.previewVideoEl.preload = "auto";
        els.previewVideoEl.src = mp4Fallback;
      } else {
        els.previewVideoEl.src = videoUrl;
      }
      els.previewVideoEl.classList.remove("hidden");
    } else if (preview.thumbnail_url && preview.thumbnail_url.startsWith("/api/")) {
      els.previewThumbImg.src = preview.thumbnail_url;
      els.previewThumbImg.classList.remove("hidden");
    } else {
      els.previewFallbackLabel.classList.remove("hidden");
    }

    els.previewGalleryStrip.replaceChildren();
    if (Array.isArray(preview.items) && preview.items.length > 1) {
      els.previewGalleryStrip.classList.remove("hidden");
      preview.items.forEach((/** @type {any} */ mItem) => {
        if (mItem.thumbnail_url && mItem.thumbnail_url.startsWith("/api/")) {
          const thumb = document.createElement("img");
          thumb.src = mItem.thumbnail_url;
          thumb.alt = "Elemento de galería";
          thumb.className = "h-14 w-14 shrink-0 rounded-lg border border-slate-800 object-cover";
          els.previewGalleryStrip.appendChild(thumb);
        }
      });
    } else {
      els.previewGalleryStrip.classList.add("hidden");
    }

    if (preview.notice) {
      els.previewNotice.textContent = preview.notice;
      els.previewNotice.classList.remove("hidden");
    } else {
      els.previewNotice.textContent = "";
      els.previewNotice.classList.add("hidden");
    }

    if (preview.suggested_mode) {
      state.mode = preview.suggested_mode;
      updateModeControls();
    }
  }

  function dismissPreview() {
    state.previewData = null;
    destroyPreviewHls();
    els.previewVideoEl.pause();
    els.previewVideoEl.removeAttribute("src");
    els.previewNotice.textContent = "";
    els.previewNotice.classList.add("hidden");
    els.previewCard.classList.add("hidden");
  }

  /**
   * @param {any} job
   */
  function renderActiveJob(job) {
    els.activeJobPanel.classList.remove("hidden");
    els.activeStatusLabel.textContent = job.status_message;
    els.activePercentLabel.textContent = `${Number(job.progress_percent || 0).toFixed(1)}%`;
    els.activeProgressBar.style.width = `${Math.min(100, Math.max(0, job.progress_percent || 0))}%`;

    if (job.status === "failed" && job.error_info) {
      els.activeProgressBar.classList.remove("bg-indigo-500", "bg-emerald-500", "progress-shimmer");
      els.activeProgressBar.classList.add("bg-rose-500");
      els.activeErrorSummary.textContent = job.error_info.summary;
      els.activeErrorExplanation.textContent = job.error_info.explanation;
      els.activeErrorSuggestion.textContent = `Sugerencia: ${job.error_info.suggestion}`;
      if (els.activeErrorDetailWrap && els.activeErrorDetail) {
        if (job.error_info.detail) {
          els.activeErrorDetail.textContent = job.error_info.detail;
          els.activeErrorDetailWrap.classList.remove("hidden");
        } else {
          els.activeErrorDetail.textContent = "";
          els.activeErrorDetailWrap.classList.add("hidden");
        }
      }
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
    els.btnConfirmPreview.disabled = busy;
    els.submitLabel.textContent = busy ? "Iniciando..." : "Descargar";
  }

  /** @type {Map<string, string>} */
  const prevJobStatuses = new Map();

  /**
   * @param {string} jobId
   */
  function startPolling(jobId) {
    if (state.pollTimer !== null) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    state.activeJobId = jobId;

    const poll = async () => {
      try {
        const data = await apiFetch("/api/history");
        /** @type {Array<any>} */
        const items = Array.isArray(data.items) ? data.items : [];
        state.collections = Array.isArray(data.collections) ? data.collections : [];

        for (const item of items) {
          const prev = prevJobStatuses.get(item.job_id);
          if (prev === "queued" || prev === "running") {
            if (item.status === "completed") {
              showToast("Descarga lista. Ya puedes verla aquí o guardarla en tu dispositivo.", "success");
            } else if (item.status === "failed" && item.error_info) {
              showToast(item.error_info.summary, "error");
            }
          }
          prevJobStatuses.set(item.job_id, item.status);
        }

        state.historyItems = items;
        syncCollectionSelects();
        renderHistory();
        renderCollectionsView();

        const currentJob =
          items.find((it) => it.job_id === state.activeJobId) ||
          items.find((it) => it.status === "queued" || it.status === "running") ||
          null;
        if (currentJob) {
          state.activeJobId = currentJob.job_id;
          renderActiveJob(currentJob);
        }

        const stillActive = items.some((it) => it.status === "queued" || it.status === "running");
        if (!stillActive && state.pollTimer !== null) {
          window.clearInterval(state.pollTimer);
          state.pollTimer = null;
        }
      } catch (err) {
        if (state.pollTimer !== null) {
          window.clearInterval(state.pollTimer);
          state.pollTimer = null;
        }
        showToast(err instanceof Error ? err.message : "No se pudo consultar el avance.", "error");
      }
    };

    void poll();
    state.pollTimer = window.setInterval(poll, 850);
  }

  /**
   * Abre el reproductor o visor en tiempo real dentro del navegador.
   * @param {any} file
   */
  function openMediaModal(file) {
    const safeStreamUrl =
      typeof file.stream_url === "string" && file.stream_url.startsWith("/api/media/")
        ? file.stream_url
        : "";
    const safeDownloadUrl =
      typeof file.download_url === "string" && file.download_url.startsWith("/api/files/")
        ? file.download_url
        : "#";

    if (!safeStreamUrl) return;

    els.modalTitle.textContent = file.filename;
    els.modalSubtitle.textContent = formatBytes(file.size_bytes);
    els.modalDownloadBtn.href = safeDownloadUrl;
    els.modalDownloadBtn.download = file.filename;
    els.modalBody.replaceChildren();

    /** @param {string} reasonText */
    const showModalFallback = (reasonText) => {
      els.modalBody.replaceChildren();
      const box = document.createElement("div");
      box.className = "max-w-md rounded-2xl border border-rose-500/30 bg-slate-900 p-6 text-center space-y-3";
      const p1 = document.createElement("p");
      p1.className = "text-sm font-semibold text-rose-200";
      p1.textContent = reasonText;
      const p2 = document.createElement("p");
      p2.className = "text-xs text-slate-400";
      p2.textContent = "Usa el botón Descargar para guardarlo directamente en tu dispositivo.";
      box.append(p1, p2);
      els.modalBody.appendChild(box);
    };

    if (file.media_type === "video") {
      const video = document.createElement("video");
      video.src = safeStreamUrl;
      video.controls = true;
      video.autoplay = true;
      video.playsInline = true;
      video.preload = "auto";
      video.onerror = () => showModalFallback("No se pudo reproducir este video dentro del navegador.");
      video.className = "max-h-[72dvh] w-full rounded-xl bg-black";
      els.modalBody.appendChild(video);
    } else if (file.media_type === "audio") {
      const box = document.createElement("div");
      box.className = "w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4 text-center";
      const label = document.createElement("p");
      label.className = "text-sm font-medium text-slate-200 break-words";
      label.textContent = file.filename;
      const audio = document.createElement("audio");
      audio.src = safeStreamUrl;
      audio.controls = true;
      audio.autoplay = true;
      audio.onerror = () => showModalFallback("No se pudo reproducir esta pista de audio aquí.");
      audio.className = "w-full";
      box.append(label, audio);
      els.modalBody.appendChild(box);
    } else if (file.media_type === "image") {
      const img = document.createElement("img");
      img.src = safeStreamUrl;
      img.alt = file.filename;
      img.onerror = () => showModalFallback("No se pudo mostrar la imagen en el visor.");
      img.className = "max-h-[74dvh] max-w-full rounded-xl object-contain";
      els.modalBody.appendChild(img);
    } else {
      showModalFallback("Este formato no admite vista previa directa.");
    }

    els.mediaModal.classList.remove("hidden");
  }

  function closeMediaModal() {
    const activeMedia = els.modalBody.querySelector("video, audio");
    if (activeMedia instanceof HTMLMediaElement) {
      activeMedia.pause();
      activeMedia.removeAttribute("src");
    }
    els.modalBody.replaceChildren();
    els.mediaModal.classList.add("hidden");
  }

  function syncCollectionSelects() {
    const prevCreateVal = els.collectionSelect.value;
    const prevFilterVal = els.historyCollectionFilter.value;

    els.collectionSelect.replaceChildren();
    const noneOpt = document.createElement("option");
    noneOpt.value = "";
    noneOpt.textContent = "Sin colección";
    els.collectionSelect.appendChild(noneOpt);

    els.historyCollectionFilter.replaceChildren();
    const allOpt = document.createElement("option");
    allOpt.value = "all";
    allOpt.textContent = "Todas las colecciones";
    const unassignedOpt = document.createElement("option");
    unassignedOpt.value = "none";
    unassignedOpt.textContent = "Sin colección";
    els.historyCollectionFilter.append(allOpt, unassignedOpt);

    state.collections.forEach((col) => {
      const opt1 = document.createElement("option");
      opt1.value = col.collection_id;
      opt1.textContent = col.name;
      els.collectionSelect.appendChild(opt1);

      const opt2 = document.createElement("option");
      opt2.value = col.collection_id;
      opt2.textContent = col.name;
      els.historyCollectionFilter.appendChild(opt2);
    });

    els.collectionSelect.value = prevCreateVal;
    els.historyCollectionFilter.value = prevFilterVal || "all";
  }

  /**
   * @param {any} item
   * @returns {HTMLElement}
   */
  function buildHistoryCard(item) {
    const card = document.createElement("article");
    card.className = "glass-panel rounded-2xl p-4 sm:p-5 space-y-3";

    const headerRow = document.createElement("div");
    headerRow.className = "flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between";

    const leftInfo = document.createElement("div");
    leftInfo.className = "flex items-start gap-3 min-w-0 flex-1";

    // Miniatura en tiempo real de la biblioteca
    const firstFile = Array.isArray(item.files) && item.files.length > 0 ? item.files[0] : null;
    if (firstFile && (firstFile.media_type === "image" || firstFile.media_type === "video") && firstFile.stream_url) {
      const thumbBtn = document.createElement("button");
      thumbBtn.type = "button";
      thumbBtn.title = "Reproducir o ampliar en navegador";
      thumbBtn.className =
        "relative h-16 w-24 shrink-0 overflow-hidden rounded-xl border border-slate-800 bg-slate-950 hover:border-indigo-500/60 transition-colors";
      thumbBtn.addEventListener("click", () => openMediaModal(firstFile));

      if (firstFile.media_type === "image") {
        const img = document.createElement("img");
        img.src = firstFile.stream_url;
        img.alt = firstFile.filename;
        img.loading = "lazy";
        img.className = "h-full w-full object-cover";
        thumbBtn.appendChild(img);
      } else {
        const vid = document.createElement("video");
        vid.src = firstFile.stream_url;
        if (item.thumbnail_url && item.thumbnail_url.startsWith("/api/")) {
          vid.poster = item.thumbnail_url;
        }
        vid.muted = true;
        vid.playsInline = true;
        vid.preload = "metadata";
        vid.className = "h-full w-full object-cover";
        const playOverlay = document.createElement("span");
        playOverlay.className =
          "absolute inset-0 flex items-center justify-center bg-black/35 text-white text-xs font-semibold";
        playOverlay.textContent = "▶";
        thumbBtn.append(vid, playOverlay);
      }
      leftInfo.appendChild(thumbBtn);
    }

    const textMeta = document.createElement("div");
    textMeta.className = "min-w-0 flex-1 space-y-1";

    const titleEl = document.createElement("p");
    titleEl.className = "truncate text-sm font-semibold text-white";
    titleEl.title = item.title || item.url;
    titleEl.textContent = item.title || item.url;

    const urlSub = document.createElement("p");
    urlSub.className = "truncate text-xs text-slate-400";
    urlSub.textContent = item.url;

    const metaRow = document.createElement("div");
    metaRow.className = "flex flex-wrap items-center gap-2 text-xs text-slate-400";

    const statusText = document.createElement("span");
    /** @type {Record<string, { label: string, cls: string }>} */
    const statusMap = {
      completed: { label: "Listo", cls: "text-emerald-400 font-medium" },
      failed: { label: "Con error", cls: "text-rose-400 font-medium" },
      running: { label: "En progreso", cls: "text-indigo-300 font-medium" },
      queued: { label: "En cola", cls: "text-slate-300 font-medium" },
    };
    const st = statusMap[String(item.status)] || statusMap.queued;
    statusText.className = st.cls;
    statusText.textContent = st.label;

    const sep1 = document.createElement("span");
    sep1.setAttribute("aria-hidden", "true");
    sep1.textContent = "·";

    const platformSpan = document.createElement("span");
    platformSpan.textContent = item.platform || "Web";

    const sep2 = document.createElement("span");
    sep2.setAttribute("aria-hidden", "true");
    sep2.textContent = "·";

    const dateSpan = document.createElement("span");
    dateSpan.className = "tabular-nums";
    dateSpan.textContent = formatDate(item.created_at);

    metaRow.append(statusText, sep1, platformSpan, sep2, dateSpan);
    textMeta.append(titleEl, urlSub, metaRow);
    leftInfo.appendChild(textMeta);

    const actionRow = document.createElement("div");
    actionRow.className = "flex flex-wrap items-center gap-2 shrink-0";

    const colSelect = document.createElement("select");
    colSelect.setAttribute("aria-label", "Colección del elemento");
    colSelect.className =
      "min-h-[36px] rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none";
    const optEmpty = document.createElement("option");
    optEmpty.value = "";
    optEmpty.textContent = "Sin colección";
    colSelect.appendChild(optEmpty);
    state.collections.forEach((col) => {
      const opt = document.createElement("option");
      opt.value = col.collection_id;
      opt.textContent = col.name;
      colSelect.appendChild(opt);
    });
    colSelect.value = item.collection_id || "";
    colSelect.addEventListener("change", () => {
      void assignCollection(item.job_id, colSelect.value || null);
    });
    actionRow.appendChild(colSelect);

    if (item.status === "completed") {
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className =
        "min-h-[36px] whitespace-nowrap rounded-lg border border-slate-700/80 bg-slate-900 px-3 text-xs font-medium text-slate-200 hover:bg-slate-800";
      openBtn.textContent = "Carpeta";
      openBtn.addEventListener("click", () => void openFolder(item.job_id));
      actionRow.appendChild(openBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className =
      "min-h-[36px] whitespace-nowrap rounded-lg border border-slate-800 bg-slate-950/60 px-3 text-xs font-medium text-slate-400 hover:border-rose-500/40 hover:text-rose-300";
    delBtn.textContent = "Eliminar";
    delBtn.addEventListener("click", () => void deleteHistoryEntry(item.job_id));
    actionRow.appendChild(delBtn);

    headerRow.append(leftInfo, actionRow);
    card.appendChild(headerRow);

    if (item.status === "queued" || item.status === "running") {
      const progWrap = document.createElement("div");
      progWrap.className = "space-y-1.5 pt-1";
      const progHead = document.createElement("div");
      progHead.className = "flex items-center justify-between gap-2 text-xs";
      const progMsg = document.createElement("span");
      progMsg.className = "truncate text-slate-300";
      progMsg.textContent = item.status_message || "Procesando...";
      const progPct = document.createElement("span");
      progPct.className = "font-mono-tabular font-semibold text-indigo-300 shrink-0";
      const pctVal = Math.min(100, Math.max(0, Number(item.progress_percent || 0)));
      progPct.textContent = `${pctVal.toFixed(1)}%`;
      progHead.append(progMsg, progPct);

      const barTrack = document.createElement("div");
      barTrack.className = "h-1.5 w-full overflow-hidden rounded-full bg-slate-800";
      const barFill = document.createElement("div");
      barFill.className = "h-full rounded-full bg-indigo-500 transition-[width] duration-300";
      barFill.style.width = `${pctVal}%`;
      barTrack.appendChild(barFill);

      progWrap.append(progHead, barTrack);
      card.appendChild(progWrap);
    }

    if (item.error_info) {
      const errBox = document.createElement("div");
      errBox.className = "rounded-xl border border-rose-500/25 bg-rose-500/10 p-3 text-xs space-y-1";
      const sum = document.createElement("p");
      sum.className = "font-semibold text-rose-100";
      sum.textContent = item.error_info.summary;
      const exp = document.createElement("p");
      exp.className = "text-rose-200";
      exp.textContent = item.error_info.explanation;
      const sug = document.createElement("p");
      sug.className = "text-amber-200";
      sug.textContent = `Sugerencia: ${item.error_info.suggestion}`;
      errBox.append(sum, exp, sug);
      if (item.error_info.detail) {
        const det = document.createElement("details");
        det.className = "pt-1";
        const detSum = document.createElement("summary");
        detSum.className = "cursor-pointer text-[11px] font-medium text-rose-300/90 hover:text-rose-200";
        detSum.textContent = "Ver detalle técnico del fallo";
        const pre = document.createElement("pre");
        pre.className =
          "mt-1.5 whitespace-pre-wrap break-words rounded-lg border border-rose-500/20 bg-slate-950/80 p-2 font-mono text-[11px] leading-relaxed text-slate-300";
        pre.textContent = item.error_info.detail;
        det.append(detSum, pre);
        errBox.appendChild(det);
      }
      card.appendChild(errBox);
    }

    if (Array.isArray(item.files) && item.files.length > 0) {
      const filesList = document.createElement("div");
      filesList.className =
        "divide-y divide-slate-800/80 rounded-xl border border-slate-800/80 bg-slate-950/50";

      item.files.forEach((/** @type {any} */ file) => {
        const row = document.createElement("div");
        row.className =
          "flex flex-col gap-2.5 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between";

        const fileMeta = document.createElement("div");
        fileMeta.className = "min-w-0 flex items-center gap-2.5";

        const nameEl = document.createElement("span");
        nameEl.className = "truncate text-xs font-medium text-slate-200";
        nameEl.title = file.filename;
        nameEl.textContent = file.filename;

        const sizeEl = document.createElement("span");
        sizeEl.className = "text-xs font-mono-tabular text-slate-500 shrink-0";
        sizeEl.textContent = formatBytes(file.size_bytes);

        fileMeta.append(nameEl, sizeEl);

        const btnGroup = document.createElement("div");
        btnGroup.className = "grid grid-cols-2 gap-2 sm:flex sm:items-center shrink-0";

        if (file.media_type === "video" || file.media_type === "audio" || file.media_type === "image") {
          const watchBtn = document.createElement("button");
          watchBtn.type = "button";
          watchBtn.className =
            "inline-flex min-h-[36px] items-center justify-center whitespace-nowrap rounded-lg border border-slate-700 bg-slate-900 px-3 text-xs font-semibold text-slate-100 hover:bg-slate-800";
          watchBtn.textContent = file.media_type === "image" ? "Ver imagen" : "Reproducir";
          watchBtn.addEventListener("click", () => openMediaModal(file));
          btnGroup.appendChild(watchBtn);
        }

        const dlLink = document.createElement("a");
        dlLink.className =
          "inline-flex min-h-[36px] items-center justify-center whitespace-nowrap rounded-lg bg-indigo-600/90 px-3 text-xs font-semibold text-white hover:bg-indigo-500";
        dlLink.textContent = "Descargar";
        dlLink.download = file.filename;
        dlLink.href =
          typeof file.download_url === "string" && file.download_url.startsWith("/api/files/")
            ? file.download_url
            : "#";
        btnGroup.appendChild(dlLink);

        row.append(fileMeta, btnGroup);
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
      if (state.collectionFilter === "none" && item.collection_id) return false;
      if (
        state.collectionFilter !== "all" &&
        state.collectionFilter !== "none" &&
        item.collection_id !== state.collectionFilter
      ) {
        return false;
      }
      if (!query) return true;
      const titleMatch = (item.title || "").toLowerCase().includes(query);
      const urlMatch = (item.url || "").toLowerCase().includes(query);
      const fileMatch =
        Array.isArray(item.files) &&
        item.files.some((/** @type {any} */ f) => (f.filename || "").toLowerCase().includes(query));
      return titleMatch || urlMatch || fileMatch;
    });

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "glass-panel rounded-2xl p-8 text-center space-y-1.5";
      const title = document.createElement("p");
      title.className = "text-sm font-semibold text-slate-200";
      title.textContent =
        state.historyItems.length === 0
          ? "Tu biblioteca está vacía"
          : "No hay elementos que coincidan con tu filtro";
      const sub = document.createElement("p");
      sub.className = "text-xs text-slate-400";
      sub.textContent =
        "Pega un enlace arriba para validar su vista previa y guardarlo en tu biblioteca.";
      empty.append(title, sub);
      els.historyContainer.appendChild(empty);
      return;
    }

    filtered.forEach((item) => {
      els.historyContainer.appendChild(buildHistoryCard(item));
    });
  }

  function renderCollectionsView() {
    els.collectionsGrid.replaceChildren();

    if (state.collections.length === 0) {
      const empty = document.createElement("div");
      empty.className = "glass-panel rounded-2xl p-8 text-center sm:col-span-2 lg:col-span-3 space-y-1.5";
      const p1 = document.createElement("p");
      p1.className = "text-sm font-semibold text-slate-200";
      p1.textContent = "Aún no tienes colecciones creadas";
      const p2 = document.createElement("p");
      p2.className = "text-xs text-slate-400";
      p2.textContent = "Crea una colección arriba para organizar tus descargas por tema.";
      empty.append(p1, p2);
      els.collectionsGrid.appendChild(empty);
      return;
    }

    state.collections.forEach((col) => {
      const count = state.historyItems.filter((item) => item.collection_id === col.collection_id).length;

      const card = document.createElement("article");
      card.className = "glass-panel rounded-2xl p-5 flex flex-col justify-between gap-4";

      const info = document.createElement("div");
      info.className = "space-y-1.5";
      const title = document.createElement("h3");
      title.className = "text-base font-semibold text-white truncate";
      title.textContent = col.name;

      const meta = document.createElement("p");
      meta.className = "text-xs text-slate-400 tabular-nums";
      meta.textContent = `${count} elemento${count === 1 ? "" : "s"}`;

      info.append(title, meta);
      if (col.description) {
        const desc = document.createElement("p");
        desc.className = "text-xs text-slate-300 leading-relaxed";
        desc.textContent = col.description;
        info.appendChild(desc);
      }

      const actions = document.createElement("div");
      actions.className = "flex items-center gap-2 pt-2 border-t border-slate-800/80";

      const viewBtn = document.createElement("button");
      viewBtn.type = "button";
      viewBtn.className =
        "flex-1 min-h-[38px] rounded-xl bg-indigo-600/90 px-3 text-xs font-semibold text-white hover:bg-indigo-500";
      viewBtn.textContent = "Ver elementos";
      viewBtn.addEventListener("click", () => {
        state.collectionFilter = col.collection_id;
        els.historyCollectionFilter.value = col.collection_id;
        switchView("library");
        renderHistory();
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className =
        "min-h-[38px] rounded-xl border border-slate-800 bg-slate-950/70 px-3 text-xs font-medium text-slate-400 hover:border-rose-500/40 hover:text-rose-300";
      delBtn.textContent = "Eliminar";
      delBtn.addEventListener("click", () => void deleteCollection(col.collection_id));

      actions.append(viewBtn, delBtn);
      card.append(info, actions);
      els.collectionsGrid.appendChild(card);
    });
  }

  function renderLogs() {
    els.logsContainer.replaceChildren();
    const query = state.logSearch.trim().toLowerCase();

    const filtered = state.logs.filter((entry) => {
      if (state.logFilter !== "all" && entry.level !== state.logFilter) return false;
      if (!query) return true;
      return (
        (entry.action || "").toLowerCase().includes(query) ||
        (entry.message || "").toLowerCase().includes(query) ||
        (entry.url || "").toLowerCase().includes(query)
      );
    });

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "glass-panel rounded-2xl p-8 text-center text-xs text-slate-400";
      empty.textContent = "No hay eventos registrados con los filtros actuales.";
      els.logsContainer.appendChild(empty);
      return;
    }

    /** @type {Record<string, string>} */
    const levelTextCls = {
      info: "text-sky-400",
      success: "text-emerald-400",
      warning: "text-amber-400",
      error: "text-rose-400",
    };

    filtered.forEach((entry) => {
      const row = document.createElement("article");
      row.className = "glass-panel rounded-xl p-3.5 space-y-2";

      const top = document.createElement("div");
      top.className = "flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between";

      const left = document.createElement("div");
      left.className = "min-w-0 flex flex-wrap items-center gap-2 text-xs";

      const actionEl = document.createElement("span");
      actionEl.className = `font-semibold ${levelTextCls[String(entry.level)] || "text-slate-200"}`;
      actionEl.textContent = entry.action;

      const sep = document.createElement("span");
      sep.setAttribute("aria-hidden", "true");
      sep.className = "text-slate-600";
      sep.textContent = "·";

      const msgEl = document.createElement("span");
      msgEl.className = "text-slate-200";
      msgEl.textContent = entry.message;

      left.append(actionEl, sep, msgEl);

      const timeEl = document.createElement("span");
      timeEl.className = "text-[11px] font-mono-tabular text-slate-500 shrink-0";
      timeEl.textContent = formatDate(entry.timestamp);

      top.append(left, timeEl);
      row.appendChild(top);

      if (entry.url) {
        const urlEl = document.createElement("p");
        urlEl.className = "truncate text-[11px] text-slate-400";
        urlEl.textContent = entry.url;
        row.appendChild(urlEl);
      }

      if (entry.error_info) {
        const details = document.createElement("details");
        details.className = "rounded-lg border border-rose-500/20 bg-rose-500/5 px-3 py-2 text-xs";
        const summary = document.createElement("summary");
        summary.className = "cursor-pointer font-medium text-rose-200";
        summary.textContent = "Ver explicación y solución recomendada";
        const body = document.createElement("div");
        body.className = "mt-2 space-y-1 text-slate-300";
        const pExp = document.createElement("p");
        pExp.textContent = entry.error_info.explanation;
        const pSug = document.createElement("p");
        pSug.className = "text-amber-200";
        pSug.textContent = `Cómo resolverlo: ${entry.error_info.suggestion}`;
        body.append(pExp, pSug);
        if (entry.error_info.detail) {
          const pre = document.createElement("pre");
          pre.className =
            "mt-1.5 whitespace-pre-wrap break-words rounded-lg border border-rose-500/20 bg-slate-950/80 p-2 font-mono text-[11px] leading-relaxed text-slate-300";
          pre.textContent = entry.error_info.detail;
          body.appendChild(pre);
        }
        details.append(summary, body);
        row.appendChild(details);
      }

      els.logsContainer.appendChild(row);
    });
  }

  async function loadHistory() {
    try {
      const data = await apiFetch("/api/history");
      state.historyItems = Array.isArray(data.items) ? data.items : [];
      state.collections = Array.isArray(data.collections) ? data.collections : [];
      state.historyItems.forEach((it) => {
        prevJobStatuses.set(it.job_id, it.status);
      });
      syncCollectionSelects();
      renderHistory();
      renderCollectionsView();

      const activeItem = state.historyItems.find(
        (it) => it.status === "queued" || it.status === "running"
      );
      if (activeItem) {
        renderActiveJob(activeItem);
        if (state.pollTimer === null) {
          startPolling(activeItem.job_id);
        }
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo cargar la biblioteca.", "error");
    }
  }

  async function loadLogs() {
    try {
      const data = await apiFetch("/api/logs");
      state.logs = Array.isArray(data.entries) ? data.entries : [];
      renderLogs();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo cargar el registro.", "error");
    }
  }

  /**
   * @param {string} jobId
   * @param {string | null} collectionId
   */
  async function assignCollection(jobId, collectionId) {
    try {
      const updated = await apiFetch(`/api/history/${encodeURIComponent(jobId)}/collection`, {
        method: "PATCH",
        body: JSON.stringify({ collection_id: collectionId }),
      });
      state.historyItems = state.historyItems.map((it) => (it.job_id === jobId ? updated : it));
      renderHistory();
      renderCollectionsView();
      showToast("Colección actualizada.", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo actualizar la colección.", "error");
    }
  }

  /**
   * @param {string} collectionId
   */
  async function deleteCollection(collectionId) {
    try {
      await apiFetch(`/api/collections/${encodeURIComponent(collectionId)}`, { method: "DELETE" });
      await loadHistory();
      showToast("Colección eliminada. Tus archivos siguen en la biblioteca.", "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo eliminar la colección.", "error");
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
      showToast(data.message || "Carpeta abierta.", "info");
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
      prevJobStatuses.delete(jobId);
      state.historyItems = state.historyItems.filter((item) => item.job_id !== jobId);
      if (state.activeJobId === jobId) {
        state.activeJobId = null;
        els.activeJobPanel.classList.add("hidden");
      }
      renderHistory();
      renderCollectionsView();
      showToast("Elemento eliminado.", "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo eliminar el elemento.", "error");
    }
  }

  async function inspectPreview() {
    const rawUrl = extractCleanUrl(els.urlInput.value);
    if (!rawUrl) {
      showToast("Pega primero el enlace que deseas validar.", "warning");
      els.urlInput.focus();
      return;
    }
    if (rawUrl !== els.urlInput.value) {
      els.urlInput.value = rawUrl;
      updateUrlFieldActions();
    }

    els.btnPreview.disabled = true;
    els.previewBtnLabel.textContent = "Analizando...";
    try {
      const preview = await apiFetch("/api/preview", {
        method: "POST",
        body: JSON.stringify({
          url: rawUrl,
          browser: els.browserSelect.value,
        }),
      });
      renderPreviewCard(preview);
      showToast("Vista previa cargada. Verifica el contenido antes de guardar.", "success");
    } catch (err) {
      dismissPreview();
      showToast(err instanceof Error ? err.message : "No se pudo obtener la vista previa.", "error");
    } finally {
      els.btnPreview.disabled = false;
      els.previewBtnLabel.textContent = "Vista previa";
    }
  }

  async function submitDownload() {
    const rawUrl = extractCleanUrl(els.urlInput.value);
    if (!rawUrl) {
      showToast("Introduce una URL válida antes de descargar.", "warning");
      els.urlInput.focus();
      return;
    }
    if (rawUrl !== els.urlInput.value) {
      els.urlInput.value = rawUrl;
      updateUrlFieldActions();
    }

    setSubmitting(true);
    try {
      const payload = {
        url: rawUrl,
        mode: state.mode,
        quality: els.qualitySelect.value,
        browser: els.browserSelect.value,
        collection_id: els.collectionSelect.value || null,
        title_hint: state.previewData?.title || null,
        thumbnail_hint: state.previewData?.thumbnail_url || null,
      };
      const job = await apiFetch("/api/downloads", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      prevJobStatuses.set(job.job_id, job.status);
      state.historyItems = [job, ...state.historyItems.filter((it) => it.job_id !== job.job_id)];
      renderHistory();
      renderActiveJob(job);
      if (job.cookie_warning) {
        showToast(job.cookie_warning, "warning");
      }
      startPolling(job.job_id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo iniciar la descarga.", "error");
    } finally {
      setSubmitting(false);
    }
  }

  // Eventos de navegación y formulario
  els.navViewBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = /** @type {"library" | "collections" | "logs"} */ (
        btn.getAttribute("data-view") || "library"
      );
      switchView(target);
    });
  });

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
    dismissPreview();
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
      }
    } catch {
      showToast("Pega manualmente con Ctrl+V.", "warning");
    }
  });

  els.btnPreview.addEventListener("click", () => void inspectPreview());
  els.btnConfirmPreview.addEventListener("click", () => void submitDownload());
  els.btnDismissPreview.addEventListener("click", dismissPreview);

  els.form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitDownload();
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

  els.historyCollectionFilter.addEventListener("change", () => {
    state.collectionFilter = els.historyCollectionFilter.value;
    renderHistory();
  });

  els.historySearch.addEventListener("input", () => {
    state.search = els.historySearch.value;
    renderHistory();
  });

  els.collectionForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = els.collectionNameInput.value.trim();
    const description = els.collectionDescInput.value.trim();
    if (!name) return;
    try {
      await apiFetch("/api/collections", {
        method: "POST",
        body: JSON.stringify({ name, description: description || null }),
      });
      els.collectionNameInput.value = "";
      els.collectionDescInput.value = "";
      await loadHistory();
      showToast("Colección creada.", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo crear la colección.", "error");
    }
  });

  els.logFilterBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      state.logFilter = btn.getAttribute("data-log-level") || "all";
      els.logFilterBtns.forEach((item) => {
        const active = item.getAttribute("data-log-level") === state.logFilter;
        item.classList.toggle("bg-slate-800", active);
        item.classList.toggle("text-white", active);
        item.classList.toggle("text-slate-400", !active);
      });
      renderLogs();
    });
  });

  els.logsSearch.addEventListener("input", () => {
    state.logSearch = els.logsSearch.value;
    renderLogs();
  });

  els.btnClearLogs.addEventListener("click", async () => {
    try {
      await apiFetch("/api/logs", { method: "DELETE" });
      state.logs = [];
      renderLogs();
      showToast("Registro vaciado.", "info");
    } catch {
      showToast("No se pudo limpiar el registro.", "error");
    }
  });

  els.btnOpenRootFolder.addEventListener("click", () => void openFolder(null));
  els.modalCloseBtn.addEventListener("click", closeMediaModal);
  els.mediaModal.addEventListener("click", (e) => {
    if (e.target === els.mediaModal) closeMediaModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !els.mediaModal.classList.contains("hidden")) {
      closeMediaModal();
    }
  });

  // Inicialización
  switchView("library");
  updateModeControls();
  updateBrowserAdvisory();
  updateUrlFieldActions();
  void loadHistory();
})();
