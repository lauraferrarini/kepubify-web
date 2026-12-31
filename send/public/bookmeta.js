"use strict";
/*
 * Utilidades de metadados do livro, compartilhadas pelas abas:
 *  - nome do arquivo no formato "Autor - Título"
 *  - descrição (sinopse) como texto simples <-> campo dc:description do EPUB
 *  - busca automática de sinopse (Google Books, com Open Library de reserva)
 */
(function (root) {
  const DC_NS = "http://purl.org/dc/elements/1.1/";
  const OPF_NS = "http://www.idpf.org/2007/opf";

  // Tira caracteres que o Kobo/Windows não aceitam no nome do arquivo.
  function safeFileName(s) {
    return String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");
  }

  // "Autor - Título"
  function authorTitleName(author, title) {
    const clean = safeFileName;
    const a = clean(author), t = clean(title);
    if (!a || !t) return clean(t || a);
    let name = a + " - " + t;
    if (name.length > 140) name = name.slice(0, 140).trim();
    return name;
  }

  // Descrição do EPUB (às vezes HTML escapado) -> texto com parágrafos em linhas.
  // O bloco de pairings/tags que o site acrescenta é descartado: ele é refeito na hora de preparar.
  function descToText(raw) {
    let s = String(raw || "");
    const cut = s.indexOf('<p class="s2k-meta"');
    if (cut >= 0) s = s.slice(0, cut);
    if (/<\/?(p|br|div|b|i|em|strong|a)\b/i.test(s)) {
      s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div)>/gi, "\n\n").replace(/<[^>]+>/g, "");
      const ta = (typeof document !== "undefined") ? document.createElement("textarea") : null;
      if (ta) { ta.innerHTML = s; s = ta.value; }
      else s = s.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
    }
    return s.replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  // Grava o texto no dc:description (como parágrafos). Vazio apaga a descrição.
  function setDescription(opfDoc, text) {
    const existing = opfDoc.getElementsByTagNameNS(DC_NS, "description")[0];
    const clean = String(text || "").trim();
    if (!clean) { if (existing) existing.remove(); return; }
    const html = clean.split(/\n+/).map((p) => p.trim()).filter(Boolean)
      .map((p) => "<p>" + p.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") + "</p>").join("");
    let el = existing;
    if (!el) {
      el = opfDoc.createElementNS(DC_NS, "dc:description");
      opfDoc.getElementsByTagNameNS(OPF_NS, "metadata")[0].appendChild(el);
    }
    el.textContent = html;
  }

  // Lê título e autor de um EPUB (bytes) — para nomear arquivos que não passaram pela aba Editar.
  async function readTitleAuthor(bytes, JSZip) {
    try {
      const zip = await JSZip.loadAsync(bytes);
      const container = await zip.file("META-INF/container.xml").async("string");
      const opfPath = /full-path="([^"]+)"/.exec(container)[1];
      const doc = new DOMParser().parseFromString(await zip.file(opfPath).async("string"), "application/xml");
      const title = (doc.getElementsByTagNameNS(DC_NS, "title")[0] || {}).textContent || "";
      const author = Array.from(doc.getElementsByTagNameNS(DC_NS, "creator")).map((e) => e.textContent.trim()).filter(Boolean).join(", ");
      return { title: title.trim(), author };
    } catch (e) { return { title: "", author: "" }; }
  }

  // ------------------------------------------------------------- sinopse

  const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

  // Tira sufixos que atrapalham a busca: "(Book 2)", "- Series #3", "[OceanofPDF]"...
  function cleanTitle(t) {
    return String(t || "").replace(/\s*[\(\[][^\)\]]*[\)\]]\s*/g, " ").replace(/\s*[:\-–]\s*(a novel|book \d+|vol(ume)?\.? \d+).*$/i, "").replace(/\s+/g, " ").trim();
  }

  function similar(a, b) {
    a = norm(a); b = norm(b);
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.includes(b) || b.includes(a)) return 0.85;
    const A = new Set(a.split(" ")), B = new Set(b.split(" "));
    let hit = 0; for (const w of A) if (B.has(w)) hit++;
    return hit / Math.max(A.size, B.size);
  }

  // Escolhe, entre os resultados do Google Books, o que mais combina com título+autor e tem descrição.
  function pickGoogleBooks(json, title, author) {
    const items = (json && json.items) || [];
    let best = null, bestScore = 0;
    for (const it of items) {
      const v = it.volumeInfo || {};
      if (!v.description) continue;
      const ts = similar(v.title, title);
      const as = author ? Math.max(0, ...(v.authors || []).map((x) => similar(x, author))) : 0.5;
      const score = ts * 0.7 + as * 0.3;
      if (ts >= 0.6 && score > bestScore) { best = v; bestScore = score; }
    }
    return best ? { text: descToText(best.description), source: "Google Books", title: best.title, authors: best.authors || [] } : null;
  }

  function pickOpenLibrarySearch(json, title, author) {
    const docs = (json && json.docs) || [];
    let best = null, bestScore = 0;
    for (const d of docs) {
      const ts = similar(d.title, title);
      const as = author ? Math.max(0, ...(d.author_name || []).map((x) => similar(x, author))) : 0.5;
      const score = ts * 0.7 + as * 0.3;
      if (d.key && ts >= 0.6 && score > bestScore) { best = d; bestScore = score; }
    }
    return best;
  }

  function openLibraryDescription(work) {
    const d = work && work.description;
    if (!d) return "";
    return descToText(typeof d === "string" ? d : d.value || "");
  }

  async function getJson(url, signal) {
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  }

  // -> { text, source, title, authors } ou null. Lança erro só se as duas fontes falharem por rede.
  async function searchSynopsis(title, author, opts) {
    opts = opts || {};
    const get = opts.getJson || getJson;
    const t = cleanTitle(title), a = String(author || "").split(/,|&| and /)[0].trim();
    if (!t) return null;
    let failures = 0;
    try {
      const q = 'intitle:"' + t + '"' + (a ? '+inauthor:"' + a + '"' : "");
      const json = await get("https://www.googleapis.com/books/v1/volumes?q=" + encodeURIComponent(q).replace(/%2B/g, "+") + "&maxResults=8&printType=books", opts.signal);
      const hit = pickGoogleBooks(json, t, a);
      if (hit && hit.text) return hit;
    } catch (e) { failures++; }
    try {
      const url = "https://openlibrary.org/search.json?title=" + encodeURIComponent(t) + (a ? "&author=" + encodeURIComponent(a) : "") + "&limit=8&fields=key,title,author_name";
      const doc = pickOpenLibrarySearch(await get(url, opts.signal), t, a);
      if (doc) {
        const work = await get("https://openlibrary.org" + doc.key + ".json", opts.signal);
        const text = openLibraryDescription(work);
        if (text) return { text, source: "Open Library", title: doc.title, authors: doc.author_name || [] };
      }
    } catch (e) { failures++; }
    if (failures === 2) throw new Error("network");
    return null;
  }

  const api = { safeFileName, authorTitleName, descToText, setDescription, readTitleAuthor, searchSynopsis, cleanTitle, _pick: { pickGoogleBooks, pickOpenLibrarySearch, openLibraryDescription } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.BookMeta = api;
})(typeof window !== "undefined" ? window : globalThis);
