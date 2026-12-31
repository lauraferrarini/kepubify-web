"use strict";

const dropzone = document.getElementById("dropzone");
const fileInput = document.getElementById("file-input");
const fileList = document.getElementById("file-list");
const queueSection = document.querySelector(".queue-section");
const prepareAllBtn = document.getElementById("prepare-all");
const downloadAllBtn = document.getElementById("download-all");
const sendAllBtn = document.getElementById("send-all");
const scanQrBtn = document.getElementById("scan-qr");
const clearAllBtn = document.getElementById("clear-all");
const wasmStatus = document.getElementById("wasm-status");

const sessionPanel = document.getElementById("session-panel");
const sessionKeyEl = document.getElementById("session-key");
const sessionHostUrlEl = document.getElementById("session-host-url");
const sessionQrEl = document.getElementById("session-qr");
let sessionQr = null;
const sessionCountdownEl = document.getElementById("session-countdown");
const sessionFilesEl = document.getElementById("session-files");
const deleteSessionBtn = document.getElementById("delete-session");

// Present when this page was opened by scanning the QR shown on the Kobo's
// own screen (see send/functions/_lib/pairing.ts) — ties the session we're
// about to create back to that specific Kobo, so it can pick it up on its
// own without anyone typing the key.
// Pareamento vindo da URL: a câmera comum do celular leu o QR do e-reader e
// abriu "/p/<id>", que redireciona pra cá com ?pair=<id>. Só vale depois que
// o servidor confirmar que ele ainda existe (ver initPairing).
const urlPairId = new URLSearchParams(location.search).get("pair");
let activePairId = null;

const pairBannerEl = document.getElementById("pair-banner");

function showPairBanner(which) {
  // which: "ok" | "expired" | "used" | null
  pairBannerEl.hidden = !which;
  pairBannerEl.classList.toggle("warn", which === "expired");
  for (const k of ["ok", "expired", "used"]) {
    document.getElementById(`pair-banner-${k}`).hidden = k !== which;
  }
}

// Com pareamento ativo, "Gerar chave de envio" vira "Enviar pro e-reader" e o
// "Ler QR code" some — o e-reader já está vinculado.
function applyPairedUi(paired) {
  sendAllBtn.setAttribute("data-i18n", paired ? "send.sendToEreader" : "send.generateKey");
  sendAllBtn.textContent = t(sendAllBtn.getAttribute("data-i18n"));
  scanQrBtn.hidden = paired;
}

async function initPairing() {
  if (!urlPairId) return;
  let valid = true; // sem rede pra conferir: deixa o servidor decidir no envio
  try {
    const resp = await fetch(`/pair-status?id=${encodeURIComponent(urlPairId)}`, { cache: "no-store" });
    const body = resp.ok ? await resp.text() : null;
    valid = resp.ok && !body; // 410 = expirou; corpo preenchido = já recebeu arquivos
  } catch (e) {
    /* mantém valid = true */
  }
  if (valid) {
    activePairId = urlPairId;
    applyPairedUi(true);
    showPairBanner("ok");
  } else {
    showPairBanner("expired");
  }
}

// Depois de um envio vinculado o pareamento está "gasto": o e-reader já abriu
// a lista e não está mais esperando. Volta ao modo normal, sem fingir que dá
// pra mandar mais pro mesmo e-reader.
function markPairUsed() {
  activePairId = null;
  applyPairedUi(false);
  showPairBanner("used");
}

/**
 * @typedef {{
 *   id: number,
 *   file: File,
 *   isEpub: boolean,
 *   convertToKobo: boolean,
 *   status: "pending"|"preparing"|"ready"|"error",
 *   error?: string,
 *   outBlob?: Blob,
 *   outName?: string,
 *   _url?: string,
 * }} QueueItem
 */

/** @type {QueueItem[]} */
const queue = [];
let nextId = 1;
let wasmReady = false;
let currentSessionKey = null;
let countdownTimer = null;

// ---- WASM bootstrap (conversão EPUB -> KEPUB, local, igual ao kepubify-web) ----

let wasmState = "loading"; // "loading" | "ready" | "failed"
let wasmErrorMsg = "";

function refreshWasmStatus() {
  if (wasmState === "ready") {
    wasmStatus.textContent = t("send.wasmReady");
    wasmStatus.classList.remove("failed");
    wasmStatus.classList.add("ready");
  } else if (wasmState === "failed") {
    wasmStatus.textContent = t("send.wasmFailedPrefix") + wasmErrorMsg + t("send.wasmFailedSuffix");
    wasmStatus.classList.remove("ready");
    wasmStatus.classList.add("failed");
  } else {
    wasmStatus.textContent = t("send.wasmLoading");
    wasmStatus.classList.remove("ready", "failed");
  }
}

async function loadWasm() {
  try {
    const go = new Go();
    const resp = await fetch("kepubify.wasm");
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const { instance } = await WebAssembly.instantiateStreaming(resp, go.importObject);
    go.run(instance);
    await waitFor(() => window.kepubifyReady === true, 5000);
    wasmReady = true;
    wasmState = "ready";
    refreshWasmStatus();
    updateButtons();
  } catch (err) {
    console.error(err);
    wasmState = "failed";
    wasmErrorMsg = err.message;
    refreshWasmStatus();
  }
}

function waitFor(cond, timeoutMs) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    (function poll() {
      if (cond()) return resolve();
      if (performance.now() - start > timeoutMs) return reject(new Error("timeout"));
      setTimeout(poll, 25);
    })();
  });
}

loadWasm();

// ---- File intake ----------------------------------------------------------

function addFiles(fileListLike) {
  const all = Array.from(fileListLike);
  for (const file of all) {
    const isEpub = file.name.toLowerCase().endsWith(".epub") && !file.name.toLowerCase().endsWith(".kepub.epub");
    const isPdf = /\.pdf$/i.test(file.name) || file.type === "application/pdf";
    const isHtml = /\.x?html?$/i.test(file.name) || file.type === "text/html";
    queue.push({ id: nextId++, file, isEpub, isPdf, isHtml, pdfTarget: isPdf || isHtml ? "kepub" : null, convertToKobo: isEpub, status: "pending" });
  }
  renderQueue();
}

dropzone.addEventListener("click", () => fileInput.click());
dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fileInput.click();
  }
});
fileInput.addEventListener("change", (e) => {
  addFiles(e.target.files);
  fileInput.value = "";
});

["dragenter", "dragover"].forEach((evt) =>
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.add("drag-over");
  })
);
["dragleave", "drop"].forEach((evt) =>
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.remove("drag-over");
  })
);
dropzone.addEventListener("drop", (e) => {
  if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
});

// ---- Rendering --------------------------------------------------------

function renderQueue() {
  fileList.innerHTML = "";
  queueSection.classList.toggle("has-files", queue.length > 0);

  for (const item of queue) {
    const li = document.createElement("li");
    li.className = "file-row";
    li.dataset.status = item.status;
    li.dataset.id = String(item.id);

    const statusText = {
      pending: t("status.pending"),
      preparing: t("status.preparing"),
      ready: t("status.ready"),
      error: item.error || t("status.error"),
    }[item.status];

    let toggleHtml;
    if (item.status === "ready") {
      const converted = item.fromEdit ? !!item.wasConverted : ((item.isEpub && item.convertToKobo) || ((item.isPdf || item.isHtml) && item.pdfTarget !== "none"));
      toggleHtml = converted
        ? `<span class="device-toggle disabled convertido">${t("badge.converted")}</span>`
        : `<span class="device-toggle disabled">${t("badge.notConverted")}</span>`;
    } else if (item.isPdf || item.isHtml) {
      const kind = item.isHtml ? "html" : "pdf";
      const dis = item.status !== "pending" ? "disabled" : "";
      toggleHtml = `<select class="pdf-select" data-id="${item.id}" aria-label="${escapeHtml(t("pdf.aria"))}" ${dis}>
           <option value="kepub" ${item.pdfTarget === "kepub" ? "selected" : ""}>${t(kind + ".toKepub")}</option>
           <option value="epub" ${item.pdfTarget === "epub" ? "selected" : ""}>${t(kind + ".toEpub")}</option>
           <option value="none" ${item.pdfTarget === "none" ? "selected" : ""}>${t(kind + ".keep")}</option>
         </select>`;
    } else if (item.isEpub) {
      toggleHtml = `<label class="device-toggle ${item.status !== "pending" ? "disabled" : ""}">
           <input type="checkbox" data-id="${item.id}" class="kobo-toggle" ${item.convertToKobo ? "checked" : ""} ${item.status !== "pending" ? "disabled" : ""}>
           ${t("badge.convertToKobo")}
         </label>`;
    } else {
      toggleHtml = `<span class="device-toggle disabled">${t("badge.noConversion")}</span>`;
    }

    li.innerHTML = `
      <div class="spine" aria-hidden="true"></div>
      <div class="file-meta">
        <div class="file-name" title="${escapeHtml(item.file.name)}">${escapeHtml(item.file.name)}</div>
        <div class="file-status ${item.status === "error" ? "error" : item.status === "ready" ? "done" : ""}">${escapeHtml(statusText)}</div>
      </div>
      <div class="page-flip" aria-hidden="true"></div>
      ${toggleHtml}
      <button type="button" class="row-remove" data-id="${item.id}" aria-label="${escapeHtml(t("send.rowRemoveAria", { name: item.file.name }))}" title="${escapeHtml(t("send.rowRemoveTitle"))}">×</button>
    `;
    fileList.appendChild(li);
  }

  fileList.querySelectorAll(".kobo-toggle").forEach((el) => {
    el.addEventListener("change", (e) => {
      const id = Number(e.target.dataset.id);
      const item = queue.find((q) => q.id === id);
      if (item) item.convertToKobo = e.target.checked;
    });
  });

  fileList.querySelectorAll(".pdf-select").forEach((el) => {
    el.addEventListener("change", (e) => {
      const item = queue.find((q) => q.id === Number(e.target.dataset.id));
      if (item) item.pdfTarget = e.target.value;
    });
  });

  fileList.querySelectorAll(".row-remove").forEach((el) => {
    el.addEventListener("click", (e) => {
      const id = Number(e.currentTarget.dataset.id);
      const idx = queue.findIndex((q) => q.id === id);
      if (idx === -1) return;
      if (queue[idx]._url) URL.revokeObjectURL(queue[idx]._url);
      queue.splice(idx, 1);
      renderQueue();
    });
  });

  updateButtons();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function updateButtons() {
  const hasPending = queue.some((q) => q.status === "pending" || q.status === "error");
  const hasReady = queue.some((q) => q.status === "ready");
  prepareAllBtn.disabled = !hasPending;
  downloadAllBtn.disabled = !hasReady;
  sendAllBtn.disabled = !hasReady;
  // "Ler QR code" also prepares anything still pending, so it only needs
  // something in the queue that isn't mid-preparation.
  scanQrBtn.disabled = queue.length === 0 || queue.some((q) => q.status === "preparing");
  clearAllBtn.disabled = queue.length === 0;
}

// ---- Preparação (conversão local quando marcado, senão passa direto) ------

async function prepareOne(item) {
  item.status = "preparing";
  item.error = undefined;
  renderQueue();
  await nextFrame();

  try {
    if ((item.isPdf || item.isHtml) && item.pdfTarget !== "none") {
      // PDF -> EPUB reflowable (texto de verdade, capítulos, sumário) e, se
      // pedido, EPUB -> KEPUB pelo mesmo kepubify local.
      if (item.pdfTarget === "kepub" && !wasmReady) throw new Error("converter not loaded yet");
      if (item.isPdf) await loadPdfLib();
      let res;
      try {
        res = item.isHtml
          ? await window.HtmlConvert.convert(await item.file.arrayBuffer(), { fileName: item.file.name })
          : await window.PdfConvert.convert(await item.file.arrayBuffer(), { fileName: item.file.name });
      } catch (err) {
        if (err && err.message === "NO_TEXT") throw new Error(t(item.isHtml ? "html.noText" : "pdf.noText"));
        throw new Error(t(item.isHtml ? "html.failed" : "pdf.failed") + ((err && err.message) || err));
      }
      let bytes = res.data;
      if (item.pdfTarget === "kepub") {
        const r = window.kepubifyConvert(bytes);
        if (!r.ok) throw new Error(r.error);
        bytes = new Uint8Array(r.data.length);
        bytes.set(r.data);
      }
      item.outBlob = new Blob([bytes], { type: "application/epub+zip" });
      item.outName = baseName(item.file.name) + (item.pdfTarget === "kepub" ? ".kepub.epub" : ".epub");
      applyAuthorTitleName(item, { title: res.title, author: res.author === "Unknown" ? "" : res.author });
    } else if (item.isEpub && item.convertToKobo) {
      if (!wasmReady) throw new Error("converter not loaded yet");
      let buf = new Uint8Array(await item.file.arrayBuffer());
      buf = await tidyAndEnrich(buf);
      const result = window.kepubifyConvert(buf);
      if (!result.ok) throw new Error(result.error);
      const bytes = new Uint8Array(result.data.length);
      bytes.set(result.data);
      item.outBlob = new Blob([bytes], { type: "application/epub+zip" });
      item.outName = baseName(item.file.name) + ".kepub.epub";
      applyAuthorTitleName(item, await window.BookMeta.readTitleAuthor(buf, window.JSZip));
    } else if (item.isEpub) {
      const orig = new Uint8Array(await item.file.arrayBuffer());
      const enriched = await tidyAndEnrich(orig);
      item.outBlob = enriched !== orig ? new Blob([enriched], { type: "application/epub+zip" }) : item.file;
      item.outName = item.file.name;
      applyAuthorTitleName(item, await window.BookMeta.readTitleAuthor(enriched, window.JSZip));
    } else {
      item.outBlob = item.file;
      item.outName = item.file.name;
    }
    item.status = "ready";
  } catch (err) {
    item.status = "error";
    item.error = err.message || String(err);
  }
  renderQueue();
}

// Com a caixa "nomear arquivos como Autor - Título" marcada, troca o nome de saída
// (mantém a terminação: .kepub.epub, .epub…). Sem título ou autor, deixa como está.
function applyAuthorTitleName(item, meta) {
  const box = document.getElementById("rename-author-title");
  if (!box || !box.checked || !meta || !meta.title || !meta.author) return;
  const name = window.BookMeta.authorTitleName(meta.author, meta.title);
  const suffix = (/(\.kepub\.epub|\.[a-z0-9]+)$/i.exec(item.outName) || [""])[1];
  if (name) item.outName = name + suffix;
}

// Ajustes que não mudam o texto do livro: tira parágrafos vazios que dobram o
// espaçamento (tidy-epub.js) e põe pairings/tags/palavras na descrição (ao3-meta.js).
async function tidyAndEnrich(bytes) {
  let out = bytes;
  const tidy = await window.TidyEpub.tidyEpub(out, window.JSZip);
  if (tidy) out = tidy.data;
  const enriched = await window.Ao3Meta.enrichEpub(out, window.JSZip);
  return enriched || out;
}

function baseName(name) {
  return name.replace(/\.(epub|pdf|x?html?)$/i, "");
}

// pdf.js (vendorizado em /vendor) só é baixado quando aparece um PDF a converter.
let pdfLibPromise = null;
function loadPdfLib() {
  if (window.pdfjsLib) return Promise.resolve();
  if (!pdfLibPromise) {
    pdfLibPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "vendor/pdf.min.js";
      s.onload = () => {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";
        resolve();
      };
      s.onerror = () => { pdfLibPromise = null; reject(new Error("could not load pdf.js")); };
      document.head.appendChild(s);
    });
  }
  return pdfLibPromise;
}

function nextFrame() {
  return new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
}

prepareAllBtn.addEventListener("click", async () => {
  prepareAllBtn.disabled = true;
  const pending = queue.filter((q) => q.status === "pending" || q.status === "error");
  for (const item of pending) {
    await prepareOne(item);
  }
  updateButtons();
});

downloadAllBtn.addEventListener("click", async () => {
  const ready = queue.filter((q) => q.status === "ready" && q.outBlob);
  if (!ready.length) return;

  downloadAllBtn.disabled = true;
  downloadAllBtn.textContent = t("send.downloadZipping");
  try {
    if (ready.length === 1) {
      const item = ready[0];
      const url = URL.createObjectURL(item.outBlob);
      const a = document.createElement("a");
      a.href = url;
      a.download = item.outName || item.file.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } else {
      const zip = new JSZip();
      for (const item of ready) zip.file(item.outName || item.file.name, item.outBlob);
      const zipBlob = await zip.generateAsync({ type: "blob", compression: "DEFLATE" });
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement("a");
      a.href = url;
      a.download = t("send.zipName");
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  } finally {
    downloadAllBtn.textContent = t("send.download");
    updateButtons();
  }
});

clearAllBtn.addEventListener("click", () => {
  for (const item of queue) {
    if (item._url) URL.revokeObjectURL(item._url);
  }
  queue.length = 0;
  renderQueue();
  hideSessionPanel();
});

// ---- Envio: sobe tudo de uma vez e gera a chave ---------------------------

// Sobe os arquivos prontos e mostra o painel da chave. Se vier um pairId (da
// leitura do QR do e-reader, ou da URL quando a câmera comum abriu o site),
// o servidor já vincula a sessão àquele e-reader.
async function sendReady(pairId) {
  const ready = queue.filter((q) => q.status === "ready" && q.outBlob);
  if (!ready.length) return false;

  sendAllBtn.disabled = true;
  sendAllBtn.textContent = t("send.sending");
  try {
    const form = new FormData();
    for (const item of ready) {
      form.append("files", item.outBlob, item.outName);
    }
    if (pairId) form.append("pair", pairId);
    const resp = await fetch("/api/create-session", { method: "POST", body: form });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    showSessionPanel(data, ready, !!pairId);
    if (data.linked && pairId && pairId === activePairId) markPairUsed();
    return true;
  } catch (err) {
    console.error(err);
    wasmStatus.textContent = t("send.sendErrorPrefix") + (err.message || String(err));
    wasmStatus.classList.add("failed");
    return false;
  } finally {
    sendAllBtn.textContent = t(sendAllBtn.getAttribute("data-i18n"));
    updateButtons();
  }
}

sendAllBtn.addEventListener("click", () => sendReady(activePairId));

function showSessionPanel(data, sentItems, pairAttempted) {
  currentSessionKey = data.key;
  sessionPanel.hidden = false;
  sessionKeyEl.textContent = data.key;
  sessionHostUrlEl.textContent = location.origin;

  // Linked automatically: the e-reader opens the file list on its own, so
  // the "type this key" instructions would only confuse. Not linked (or no
  // pairing at all): show everything as before.
  document.getElementById("session-linked-notice").hidden = !data.linked;
  document.getElementById("session-unlinked-notice").hidden = !(pairAttempted && !data.linked);
  for (const id of ["session-hint", "session-or", "session-qr-block"]) {
    document.getElementById(id).hidden = !!data.linked;
  }

  sessionFilesEl.innerHTML = sentItems.map((i) => `<li>${escapeHtml(i.outName)}</li>`).join("");

  const receiveUrl = `${location.origin}/s/${data.key}`;
  if (window.QRCode) {
    if (sessionQr) {
      sessionQr.clear();
      sessionQr.makeCode(receiveUrl);
    } else {
      sessionQr = new QRCode(sessionQrEl, {
        text: receiveUrl,
        width: 160,
        height: 160,
        colorDark: "#1b1e1c",
        colorLight: "#ffffff",
        correctLevel: QRCode.CorrectLevel.M,
      });
    }
  }

  startCountdown(data.expiresAt);
  sessionPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function hideSessionPanel() {
  sessionPanel.hidden = true;
  currentSessionKey = null;
  if (countdownTimer) clearInterval(countdownTimer);
}

function startCountdown(expiresAt) {
  if (countdownTimer) clearInterval(countdownTimer);
  function tick() {
    const secondsLeft = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
    const m = Math.floor(secondsLeft / 60);
    const s = secondsLeft % 60;
    sessionCountdownEl.textContent = `${m}:${String(s).padStart(2, "0")}`;
    if (secondsLeft <= 0) {
      clearInterval(countdownTimer);
      sessionCountdownEl.textContent = t("session.expired");
    }
  }
  tick();
  countdownTimer = setInterval(tick, 1000);
}

deleteSessionBtn.addEventListener("click", async () => {
  if (!currentSessionKey) return;
  deleteSessionBtn.disabled = true;
  try {
    await fetch(`/api/session/${currentSessionKey}`, { method: "DELETE" });
  } catch (err) {
    console.error(err);
  } finally {
    hideSessionPanel();
    deleteSessionBtn.disabled = false;
  }
});

initPairing();
