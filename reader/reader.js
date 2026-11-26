/* global JSZip, FloatingUIDOM, chrome */
(function () {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const state = {
    bookKey: null,
    title: "",
    chapters: [], // {index, title, html, el}
    toc: [], // {title, href, level, chapterIndex, anchor}
    total: 0,
    current: 0,
    zoom: 100,
    dark: false,
    file: null,
    settingsOpen: false,
    readAloud: null, // {items, index, speaking, paused}
    follow: false, // auto-follow highlighted sentence
    voiceName: "",
    rate: 1,
    pitch: 1,
    volume: 1,
    readUnit: "sentence", // "sentence" | "paragraph"
  };

  // ---------- storage helpers ----------
  function storageGet(keys) {
    if (typeof chrome === "undefined" || !chrome.storage) return Promise.resolve({});
    return new Promise((res) => chrome.storage.local.get(keys, res));
  }
  function storageSet(obj) {
    if (typeof chrome === "undefined" || !chrome.storage) return Promise.resolve();
    return new Promise((res) => chrome.storage.local.set(obj, res));
  }

  // ---------- init prefs ----------
  async function loadPrefs() {
    const p = await storageGet(["zoom", "dark", "voiceName", "rate", "pitch", "volume", "follow", "readUnit"]);
    if (typeof p.zoom === "number") state.zoom = p.zoom;
    if (typeof p.dark === "boolean") state.dark = p.dark;
    if (typeof p.voiceName === "string") state.voiceName = p.voiceName;
    if (typeof p.rate === "number") state.rate = p.rate;
    if (typeof p.pitch === "number") state.pitch = p.pitch;
    if (typeof p.volume === "number") state.volume = p.volume;
    if (typeof p.follow === "boolean") state.follow = p.follow;
    if (typeof p.readUnit === "string") state.readUnit = p.readUnit;
    applyZoom();
    applyDark();
  }

  function applyZoom() {
    $("#book").style.zoom = (state.zoom / 100);
    $("#zoom-btn").textContent = state.zoom + "%";
    // highlight active in dropdown if open
    $$("#zoom-menu button").forEach((b) => {
      b.classList.toggle("active", parseInt(b.dataset.level, 10) === state.zoom);
    });
  }
  function applyDark() {
    document.documentElement.classList.toggle("dark", state.dark);
    $("#dark-toggle").textContent = state.dark ? "☀️" : "🌙";
  }

  // ---------- zoom dropdown ----------
  function buildZoomMenu() {
    const menu = $("#zoom-menu");
    menu.innerHTML = "";
    for (let l = 50; l <= 200; l += 5) {
      const b = document.createElement("button");
      b.textContent = l + "%";
      b.dataset.level = l;
      if (l === state.zoom) b.classList.add("active");
      b.addEventListener("click", async () => {
        state.zoom = l;
        applyZoom();
        await storageSet({ zoom: state.zoom });
        menu.classList.add("hidden");
      });
      menu.appendChild(b);
    }
  }

  // ---------- sidebar ----------
  function toggleSidebar(force) {
    const sb = $("#sidebar");
    if (force === undefined) sb.classList.toggle("open");
    else sb.classList.toggle("open", force);
  }

  // ---------- dark toggle ----------
  async function toggleDark() {
    state.dark = !state.dark;
    applyDark();
    await storageSet({ dark: state.dark });
  }

  // ---------- EPUB parsing ----------
  function resolvePath(base, rel) {
    // base is directory path like "OEBPS/" (with trailing slash) or ""
    // rel may include # and query
    const hashIdx = rel.indexOf("#");
    const hash = hashIdx >= 0 ? rel.slice(hashIdx) : "";
    let path = hashIdx >= 0 ? rel.slice(0, hashIdx) : rel;
    if (!path) return { path: "", hash };
    // remove query
    path = path.split("?")[0];
    if (path.startsWith("/")) path = path.slice(1);
    else {
      // resolve relative to base
      const baseParts = base.split("/").filter(Boolean);
      const relParts = path.split("/");
      // if base ends with file? ensure base is dir
      for (const part of relParts) {
        if (part === "" || part === ".") continue;
        if (part === "..") baseParts.pop();
        else baseParts.push(part);
      }
      path = baseParts.join("/");
    }
    return { path, hash };
  }

  function dirname(p) {
    const i = p.lastIndexOf("/");
    return i >= 0 ? p.slice(0, i + 1) : "";
  }

  async function sha256(buf) {
    const h = await crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function rewriteCssUrls(css, baseDir, zip) {
    const re = /url\(\s*['"]?([^'")]+)['"]?\s*\)/g;
    const matches = Array.from(css.matchAll(re));
    const unique = new Set(matches.map((m) => m[1]));
    const map = {};
    await Promise.all(Array.from(unique).map(async (u) => {
      if (u.startsWith("data:") || u.startsWith("http") || u.startsWith("blob:") || u.startsWith("#")) { map[u] = u; return; }
      const r = resolvePath(baseDir, u);
      const f = zip.file(r.path);
      if (!f) { map[u] = u; return; }
      try {
        const blob = await f.async("blob");
        map[u] = URL.createObjectURL(blob);
      } catch (e) { map[u] = u; }
    }));
    return css.replace(re, (m, u) => 'url("' + (map[u] || u) + '")');
  }
  function rewriteCssUrlsSync(css, baseDir, zip) {
    // best-effort sync: leave urls as-is (async not possible); return css
    return css;
  }

  async function parseEpub(arrayBuffer) {
    const zip = await JSZip.loadAsync(arrayBuffer);
    // container.xml
    const containerXml = await zip.file("META-INF/container.xml").async("string");
    const cdoc = new DOMParser().parseFromString(containerXml, "application/xml");
    const rootfile = cdoc.querySelector("rootfile");
    const opfPath = rootfile.getAttribute("full-path");
    const opfDir = dirname(opfPath);

    const opfXml = await zip.file(opfPath).async("string");
    const odoc = new DOMParser().parseFromString(opfXml, "application/xml");

    // metadata title
    const titleEl = odoc.querySelector("metadata > *|title, metadata title");
    // try dc:title
    let title = "";
    const titles = odoc.getElementsByTagNameNS("http://purl.org/dc/elements/1.1/", "title");
    if (titles.length) title = titles[0].textContent.trim();
    if (!title) {
      const t2 = odoc.querySelector("title");
      if (t2) title = t2.textContent.trim();
    }

    // manifest
    const manifestItems = {};
    odoc.querySelectorAll("manifest > item").forEach((it) => {
      manifestItems[it.getAttribute("id")] = {
        id: it.getAttribute("id"),
        href: it.getAttribute("href"),
        mediaType: it.getAttribute("media-type"),
        properties: it.getAttribute("properties") || "",
      };
    });

    // spine
    const spineRefs = [];
    odoc.querySelectorAll("spine > itemref").forEach((ir) => {
      spineRefs.push(ir.getAttribute("idref"));
    });

    // toc file detection
    const spineEl = odoc.querySelector("spine");
    const tocId = spineEl ? spineEl.getAttribute("toc") : null; // EPUB2 ncx id

    // map idref -> manifest
    const spinePaths = spineRefs.map((idref) => {
      const m = manifestItems[idref];
      const resolved = resolvePath(opfDir, m.href);
      return { idref, manifest: m, zipPath: resolved.path, base: dirname(resolved.path) };
    });

    // collect CSS files referenced across chapters + inline
    // We'll process per chapter.

    // TOC
    let tocEntries = [];
    // EPUB3 nav
    const navItem = Object.values(manifestItems).find((m) =>
      (m.properties || "").split(/\s+/).includes("nav")
    );
    if (navItem) {
      const navResolved = resolvePath(opfDir, navItem.href);
      const navXml = await zip.file(navResolved.path).async("string");
      const navDoc = new DOMParser().parseFromString(navXml, "application/xhtml+xml");
      const navBase = dirname(navResolved.path);
      const tocNav = navDoc.querySelector('nav[epub\\:type="toc"], nav[type="toc"]');
      const root = tocNav ? tocNav.querySelector("ol") : null;
      if (root) {
        function walkOL(ol, level) {
          ol.querySelectorAll(":scope > li").forEach((li) => {
            const a = li.querySelector(":scope > a, :scope > span");
            if (a && a.tagName.toLowerCase() === "a") {
              const href = a.getAttribute("href");
              const r = resolvePath(navBase, href);
              tocEntries.push({ title: a.textContent.trim(), href, level, zipPath: r.path, anchor: r.hash ? r.hash.slice(1) : "" });
            } else if (a) {
              tocEntries.push({ title: a.textContent.trim(), href: null, level, zipPath: null, anchor: "" });
            }
            const sub = li.querySelector(":scope > ol");
            if (sub) walkOL(sub, level + 1);
          });
        }
        walkOL(root, 1);
      }
    } else if (tocId && manifestItems[tocId]) {
      // EPUB2 ncx
      const ncxItem = manifestItems[tocId];
      const ncxResolved = resolvePath(opfDir, ncxItem.href);
      const ncxXml = await zip.file(ncxResolved.path).async("string");
      const ncxDoc = new DOMParser().parseFromString(ncxXml, "application/xml");
      const navBase = dirname(ncxResolved.path);
      function walkNavPoint(np, level) {
        const label = np.querySelector(":scope > navLabel > text");
        const content = np.querySelector(":scope > content");
        if (label && content) {
          const src = content.getAttribute("src");
          const r = resolvePath(navBase, src);
          tocEntries.push({ title: label.textContent.trim(), href: src, level, zipPath: r.path, anchor: r.hash ? r.hash.slice(1) : "" });
        }
        np.querySelectorAll(":scope > navPoint").forEach((c) => walkNavPoint(c, level + 1));
      }
      ncxDoc.querySelectorAll("navMap > navPoint").forEach((np) => walkNavPoint(np, 1));
    }

    // If no TOC, generate from spine titles
    if (tocEntries.length === 0) {
      tocEntries = spinePaths.map((sp, i) => ({ title: "Section " + (i + 1), href: null, level: 1, zipPath: sp.zipPath, anchor: "" }));
    }

    // Map zipPath -> chapter index
    const pathToChapter = {};
    spinePaths.forEach((sp, i) => {
      pathToChapter[sp.zipPath] = i;
    });

    // Process each spine chapter: fetch html, extract body, collect css, fix images
    const chapters = [];
    const cssPromises = [];
    const seenCss = new Set();

    for (let i = 0; i < spinePaths.length; i++) {
      const sp = spinePaths[i];
      let htmlText = "";
      try {
        htmlText = await zip.file(sp.zipPath).async("string");
      } catch (e) {
        htmlText = "";
      }
      const doc = new DOMParser().parseFromString(htmlText, "application/xhtml+xml");
      // collect linked css
      doc.querySelectorAll('link[rel="stylesheet"]').forEach((link) => {
        const href = link.getAttribute("href");
        if (!href) return;
        const r = resolvePath(sp.base, href);
        if (seenCss.has(r.path)) return;
        seenCss.add(r.path);
        const f = zip.file(r.path);
        if (f) {
          cssPromises.push(f.async("string").then((css) => rewriteCssUrls(css, dirname(r.path), zip)).catch(() => ""));
        }
      });
      // inline styles
      doc.querySelectorAll("style").forEach((st) => {
        cssPromises.push(rewriteCssUrls(st.textContent, sp.base, zip));
      });

      // process images: convert src / xlink:href to blob urls
      const imgEls = Array.from(doc.querySelectorAll("img, image"));
      await Promise.all(imgEls.map(async (img) => {
        const isSvg = img.tagName.toLowerCase() === "image";
        const attr = isSvg ? (img.getAttribute("xlink:href") || img.getAttribute("href")) : img.getAttribute("src");
        if (!attr || attr.startsWith("data:") || attr.startsWith("http") || attr.startsWith("blob:")) return;
        const r = resolvePath(sp.base, attr);
        const f = zip.file(r.path);
        if (!f) return;
        try {
          const blob = await f.async("blob");
          const url = URL.createObjectURL(blob);
          if (isSvg) {
            img.setAttribute("xlink:href", url);
            img.setAttribute("href", url);
          } else {
            img.setAttribute("src", url);
          }
        } catch (e) {}
      }));

      // remove scripts
      doc.querySelectorAll("script").forEach((s) => s.remove());

      const body = doc.querySelector("body");
      const bodyHtml = body ? body.innerHTML : doc.documentElement.innerHTML;
      const bodyClass = body ? (body.getAttribute("class") || "") : "";

      // chapter title from toc or h1/h2
      let chTitle = "";
      const tocForCh = tocEntries.find((t) => t.zipPath === sp.zipPath);
      if (tocForCh) chTitle = tocForCh.title;
      if (!chTitle) {
        const h = doc.querySelector("h1,h2,h3");
        if (h) chTitle = h.textContent.trim();
      }
      if (!chTitle) chTitle = "Section " + (i + 1);

      chapters.push({ index: i, title: chTitle, html: bodyHtml, bodyClass: bodyClass, el: null });
    }

    // Map toc entries to chapter indices + resolve zipPath matching
    tocEntries.forEach((t) => {
      if (t.zipPath && pathToChapter.hasOwnProperty(t.zipPath)) {
        t.chapterIndex = pathToChapter[t.zipPath];
      } else {
        // find by path similarity
        t.chapterIndex = -1;
      }
    });

    // Filter toc entries that map to a chapter (keep all but mark)
    // Remove entries with no chapter mapping? Keep as non-clickable maybe. We'll keep all.

    const cssText = (await Promise.all(cssPromises)).join("\n");
    return { title, chapters, tocEntries, css: cssText, zip };
  }

  // ---------- render ----------
  function renderBook(parsed) {
    state.title = parsed.title || "Untitled";
    state.chapters = parsed.chapters;
    state.toc = parsed.tocEntries;
    state.total = parsed.chapters.length;
    $("#book-title").textContent = state.title;
    $("#book-title").title = state.title;

    // inject css
    let styleEl = document.getElementById("epub-css");
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "epub-css";
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = parsed.css || "";

    // build content
    const book = $("#book");
    book.innerHTML = "";
    state.chapters.forEach((ch, i) => {
      const sec = document.createElement("section");
      sec.className = "chapter " + (ch.bodyClass || "");
      sec.dataset.index = i;
      sec.id = "ch-" + i;
      sec.innerHTML = ch.html;
      book.appendChild(sec);
      ch.el = sec;
    });

    // build toc
    const toc = $("#toc");
    toc.innerHTML = "";
    state.toc.forEach((t, idx) => {
      const item = document.createElement("div");
      item.className = "toc-item level-" + Math.min(t.level || 1, 3);
      item.textContent = t.title || ("Section " + (idx + 1));
      item.dataset.tocIndex = idx;
      item.addEventListener("click", () => {
        navigateToToc(t);
        toggleSidebar(false);
      });
      toc.appendChild(item);
      t.el = item;
    });

    $("#content").classList.remove("hidden");
    $("#dropzone").classList.add("hidden");

    updateCurrentByScroll();
    setupObserver();
    restorePosition();
  }

  function navigateToToc(t) {
    if (t.chapterIndex >= 0 && state.chapters[t.chapterIndex]) {
      const sec = state.chapters[t.chapterIndex].el;
      if (t.anchor) {
        const target = sec.querySelector("#" + CSS.escape(t.anchor)) || sec.querySelector("[id='" + t.anchor + "']");
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "start" });
          return;
        }
      }
      sec.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  // ---------- progress / current chapter ----------
  let observer = null;
  function setupObserver() {
    if (observer) observer.disconnect();
    const content = $("#content");
    observer = new IntersectionObserver(
      (entries) => {
        // find topmost visible chapter
        let best = null;
        let bestTop = Infinity;
        state.chapters.forEach((ch) => {
          if (!ch.el) return;
          const r = ch.el.getBoundingClientRect();
          const containerRect = content.getBoundingClientRect();
          const relTop = r.top - containerRect.top;
          if (r.bottom > containerRect.top + 10 && r.top < containerRect.bottom) {
            if (relTop < bestTop && relTop > -r.height) {
              // prefer the one whose top is closest above viewport top
            }
          }
        });
        // simpler: chapter with largest intersection? Instead compute by scroll position.
        updateCurrentByScroll();
      },
      { root: content, threshold: [0, 0.25, 0.5] }
    );
    state.chapters.forEach((ch) => {
      if (ch.el) observer.observe(ch.el);
    });
  }

  function updateCurrentByScroll() {
    const content = $("#content");
    const cRect = content.getBoundingClientRect();
    let current = 0;
    state.chapters.forEach((ch, i) => {
      if (!ch.el) return;
      const r = ch.el.getBoundingClientRect();
      // chapter is "current" if its top is at or above viewport top (with margin)
      if (r.top - cRect.top <= 40) {
        current = i;
      }
    });
    if (current !== state.current) {
      state.current = current;
      $("#progress-pill").textContent = (current + 1) + "|" + state.total;
      // highlight toc
      // find toc entries pointing to current chapter
      const currentCh = current;
      $$("#toc .toc-item").forEach((el) => el.classList.remove("active"));
      state.toc.forEach((t) => {
        if (t.chapterIndex === currentCh && t.el) {
          t.el.classList.add("active");
        }
      });
      const firstActive = state.toc.find((t) => t.chapterIndex === currentCh && t.el);
      if (firstActive && firstActive.el) firstActive.el.scrollIntoView({ block: "nearest" });
    } else {
      $("#progress-pill").textContent = (current + 1) + "|" + state.total;
    }
  }

  // ---------- position memory ----------
  async function savePosition() {
    if (!state.bookKey) return;
    const content = $("#content");
    const ratio = content.scrollHeight > 0 ? content.scrollTop / content.scrollHeight : 0;
    await storageSet({ ["pos_" + state.bookKey]: { scrollTop: content.scrollTop, ratio } });
  }

  async function restorePosition() {
    if (!state.bookKey) return;
    const key = "pos_" + state.bookKey;
    const data = await storageGet([key]);
    const pos = data[key];
    const content = $("#content");
    if (pos) {
      // restore after render
      setTimeout(() => {
        if (typeof pos.scrollTop === "number") {
          content.scrollTop = pos.scrollTop;
        } else if (typeof pos.ratio === "number") {
          content.scrollTop = pos.ratio * content.scrollHeight;
        }
        updateCurrentByScroll();
      }, 300);
    }
  }

  // throttle save
  let saveTimer = null;
  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(savePosition, 500);
  }

  // ---------- file handling ----------
  async function handleFile(file) {
    if (!file) return;
    state.file = file;
    const buf = await file.arrayBuffer();
    state.bookKey = await sha256(buf);
    const parsed = await parseEpub(buf);
    renderBook(parsed);
    // save last book? not storing file. just position later.
  }

  function setupDropzone() {
    const dz = $("#dropzone");
    const input = $("#file-input");
    $("#open-file-btn").addEventListener("click", () => input.click());
    input.addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) handleFile(f);
    });
    dz.addEventListener("dragover", (e) => {
      e.preventDefault();
      dz.classList.add("dragover");
    });
    dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
    dz.addEventListener("drop", (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
      const f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleFile(f);
    });
    // click anywhere on dropzone opens picker
    dz.addEventListener("click", (e) => {
      if (e.target === dz) input.click();
    });
  }

  // ---------- copy popup with Floating UI ----------
  let copyPopupEl = null;
  let currentSelectionText = "";
  function setupCopyPopup() {
    const popup = $("#copy-popup");
    const copyBtn = $("#copy-btn");
    const readAloudBtn = $("#read-aloud-btn");
    readAloudBtn.addEventListener("click", () => {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        startReadAloudFromSelection(sel);
      }
      popup.classList.add("hidden");
    });
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(currentSelectionText);
      } catch (e) {
        // fallback
        const ta = document.createElement("textarea");
        ta.value = currentSelectionText;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      popup.classList.add("hidden");
      window.getSelection().removeAllRanges();
    });

    document.addEventListener("mouseup", (e) => {
      // ignore clicks inside popup
      if (popup.contains(e.target)) return;
      setTimeout(() => {
        const sel = window.getSelection();
        const text = sel ? sel.toString().trim() : "";
        if (text && $("#content").contains(sel.anchorNode)) {
          currentSelectionText = text;
          const range = sel.getRangeAt(0);
          const rect = range.getBoundingClientRect();
          const virtualEl = {
            getBoundingClientRect() { return rect; },
          };
          const FloatingUIDOMLib = window.FloatingUIDOM;
          if (FloatingUIDOMLib && FloatingUIDOMLib.computePosition) {
            FloatingUIDOMLib.computePosition(virtualEl, popup, {
              placement: "top",
              middleware: [
                FloatingUIDOMLib.offset(8),
                FloatingUIDOMLib.flip(),
                FloatingUIDOMLib.shift({ padding: 8 }),
              ],
            }).then(({ x, y }) => {
              popup.style.left = x + "px";
              popup.style.top = y + "px";
              popup.classList.remove("hidden");
            });
          } else {
            popup.style.left = rect.left + "px";
            popup.style.top = (rect.top - 36) + "px";
            popup.classList.remove("hidden");
          }
        } else {
          popup.classList.add("hidden");
        }
      }, 10);
    });

    document.addEventListener("mousedown", (e) => {
      if (!popup.contains(e.target)) {
        // hide if clicking outside; but selection handling will reopen if needed
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") popup.classList.add("hidden");
    });
  }

  // ---------- event wiring ----------
  function wireEvents() {
    $("#hamburger").addEventListener("click", () => toggleSidebar());
    $("#sidebar-close").addEventListener("click", () => toggleSidebar(false));
    $("#dark-toggle").addEventListener("click", toggleDark);
    $("#zoom-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      $("#zoom-menu").classList.toggle("hidden");
    });
    document.addEventListener("click", (e) => {
      const menu = $("#zoom-menu");
      if (!menu.contains(e.target) && e.target !== $("#zoom-btn")) {
        menu.classList.add("hidden");
      }
      // close sidebar on outside click
      const sb = $("#sidebar");
      if (sb.classList.contains("open") && !sb.contains(e.target) && e.target !== $("#hamburger")) {
        toggleSidebar(false);
      }
      const sp = $("#settings-pane");
      if (sp.classList.contains("open") && !sp.contains(e.target) && e.target !== $("#settings-btn")) {
        toggleSettings(false);
      }
    });

    const content = $("#content");
    content.addEventListener("scroll", () => {
      updateCurrentByScroll();
      scheduleSave();
    });

    // settings
    $("#settings-btn").addEventListener("click", () => toggleSettings());
    $("#settings-close").addEventListener("click", () => toggleSettings(false));
    $("#voice-select").addEventListener("change", async (e) => {
      state.voiceName = e.target.value;
      await saveSpeechPrefs();
    });
    function bindSlider(id, valId, stateKey) {
      const r = $(id); const v = $(valId);
      r.addEventListener("input", async () => {
        const num = parseFloat(r.value);
        state[stateKey] = num;
        v.textContent = num.toFixed(1);
        await saveSpeechPrefs();
      });
    }
    bindSlider("#rate-range", "#rate-val", "rate");
    bindSlider("#pitch-range", "#pitch-val", "pitch");
    bindSlider("#volume-range", "#volume-val", "volume");
    const ruSel = $("#read-unit-select");
    if (ruSel) {
      ruSel.value = state.readUnit;
      ruSel.addEventListener("change", async (e) => {
        state.readUnit = e.target.value;
        await saveSpeechPrefs();
      });
    }

    // read controls
    $("#rc-play").addEventListener("click", () => { ttsLog("button: play/pause"); togglePlayPause(); });
    $("#rc-prev").addEventListener("click", () => { ttsLog("button: prev"); prevSentence(); });
    $("#rc-next").addEventListener("click", () => { ttsLog("button: next"); nextSentence(); });
    $("#rc-stop").addEventListener("click", () => { ttsLog("button: stop"); stopReadAloud(); });
    $("#rc-recenter").addEventListener("click", () => { ttsLog("button: follow toggle"); toggleFollowRead(); });

    // voices
    if (window.speechSynthesis) {
      window.speechSynthesis.onvoiceschanged = populateVoices;
      populateVoices();
    }
  }


  // ---------- settings pane ----------
  function toggleSettings(force) {
    const pane = $("#settings-pane");
    if (force === undefined) pane.classList.toggle("open");
    else pane.classList.toggle("open", force);
    state.settingsOpen = pane.classList.contains("open");
  }

  // Default TTS voice: English (US) first, preferring a female-sounding voice.
  // speechSynthesisVoice exposes no gender, so we match common female names.
  function defaultVoice() {
    if (!window.speechSynthesis) return null;
    const voices = window.speechSynthesis.getVoices();
    if (!voices.length) return null;
    const lang = (v) => (v.lang || "").toLowerCase();
    const enUs = voices.filter((v) => lang(v).startsWith("en-us"));
    const en = voices.filter((v) => lang(v).startsWith("en"));
    const female = /zira|samantha|karen|victoria|susan|moira|tessa|emily|olivia|emma|ava|isabella|mia|charlotte|amelia|harper|sofia|eva|ella|lily|chloe|zoe|maya|ruby|leah|lucy|grace|anna|kate|julie|rachel|nicole|amy|heather|michelle|sarah|jennifer|jessica|ashley|brittany|stephanie|megan|allison|hannah|abigail|elizabeth|mary|patricia|linda|barbara|carol|ruth|sharon|laura|kimberly|deborah|melissa|rebecca|cynthia|kathleen|shirley|angela|helen|brenda|paula|doris|diana|marie|theresa|evelyn|jean|christine|diane|joyce|kelly|christina|joan|cathy|mandy/i;
    const pick = (list) => list.find((v) => female.test(v.name)) || list[0];
    return pick(enUs) || pick(en) || voices[0];
  }

  function getSelectedVoice() {
    const voices = window.speechSynthesis ? window.speechSynthesis.getVoices() : [];
    if (state.voiceName) {
      const v = voices.find((x) => x.name === state.voiceName);
      if (v) return v;
    }
    return null;
  }

  async function populateVoices() {
    const sel = $("#voice-select");
    if (!sel || !window.speechSynthesis) return;
    const voices = window.speechSynthesis.getVoices();
    const prev = sel.value;
    sel.innerHTML = "";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "— select a voice —";
    sel.appendChild(placeholder);
    // no saved voice (or saved voice unavailable on this device): apply the
    // default (English US female) so TTS works out of the box and the choice
    // persists across sessions
    let appliedDefault = false;
    if (!state.voiceName) {
      const dv = defaultVoice();
      if (dv) {
        state.voiceName = dv.name;
        appliedDefault = true;
      }
    }
    if (state.voiceName && !voices.find((v) => v.name === state.voiceName)) {
      const dv = defaultVoice();
      if (dv) {
        state.voiceName = dv.name;
        appliedDefault = true;
      } else {
        state.voiceName = "";
      }
    }
    voices.forEach((v) => {
      const opt = document.createElement("option");
      opt.value = v.name;
      opt.textContent = v.name + " (" + v.lang + ")";
      if (v.name === state.voiceName) opt.selected = true;
      sel.appendChild(opt);
    });
    if (appliedDefault) await saveSpeechPrefs();
    // set sliders
    $("#rate-range").value = state.rate;
    $("#pitch-range").value = state.pitch;
    $("#volume-range").value = state.volume;
    $("#rate-val").textContent = Number(state.rate).toFixed(1);
    $("#pitch-val").textContent = Number(state.pitch).toFixed(1);
    $("#volume-val").textContent = Number(state.volume).toFixed(1);
    const ruSel2 = $("#read-unit-select");
    if (ruSel2) ruSel2.value = state.readUnit;
  }

  async function saveSpeechPrefs() {
    await storageSet({ voiceName: state.voiceName, rate: state.rate, pitch: state.pitch, volume: state.volume, follow: state.follow, readUnit: state.readUnit });
  }

  // ---------- read aloud ----------
  function collectItemsFromSelection(sel) {
    if (state.readUnit === "paragraph") return collectParagraphsFromSelection(sel);
    return collectSentencesFromSelection(sel);
  }

  const PARAGRAPH_SELECTOR = "p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, td, th, figcaption, dt, dd";

  function leafParagraphContainers() {
    const all = Array.from($("#book").querySelectorAll(PARAGRAPH_SELECTOR));
    return all.filter((el) => {
      // must contain text
      if (!el.textContent || !el.textContent.trim()) return false;
      // no descendant that is also a container
      if (el.querySelector(PARAGRAPH_SELECTOR)) return false;
      // no ancestor (within book) that is a container
      let parent = el.parentElement;
      while (parent && parent !== $("#book")) {
        if (parent.matches && parent.matches(PARAGRAPH_SELECTOR)) return false;
        parent = parent.parentElement;
      }
      return true;
    });
  }

  function collectParagraphsFromSelection(sel) {
    const items = [];
    if (!sel || !sel.rangeCount) return items;
    const range = sel.getRangeAt(0);
    const containers = leafParagraphContainers();
    if (containers.length === 0) return items;

    // find the container that holds the selection start
    const startNode = range.startContainer;
    let startBlock = (startNode.nodeType === 3) ? startNode.parentElement : startNode;
    while (startBlock && startBlock !== $("#book") && containers.indexOf(startBlock) < 0) {
      startBlock = startBlock.parentElement;
    }
    if (containers.indexOf(startBlock) < 0) {
      // find first container following startNode
      startBlock = containers.find((c) => {
        try { return !!(startNode.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING); }
        catch (e) { return false; }
      }) || containers[0];
    }
    const startIndex = Math.max(0, containers.indexOf(startBlock));

    for (let i = startIndex; i < containers.length; i++) {
      const container = containers[i];
      let r, text;
      if (i === startIndex) {
        r = document.createRange();
        r.setStart(range.startContainer, range.startOffset);
        r.setEndAfter(container);
        text = r.toString().trim();
      } else {
        r = document.createRange();
        r.selectNodeContents(container);
        text = r.toString().trim();
        if (!text) text = (container.textContent || "").trim();
      }
      if (text) items.push({ text, range: r });
    }
    return items.filter((it) => it.text && it.text.trim().length > 0);
  }

  function collectSentencesFromSelection(sel) {
    const items = [];
    if (!sel || !sel.rangeCount) return items;
    const range = sel.getRangeAt(0);
    const startContainer = range.startContainer;
    const startOffset = range.startOffset;

    // Walk all text nodes in #book in document order
    const walker = document.createTreeWalker($("#book"), NodeFilter.SHOW_TEXT, null);
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) nodes.push(n);

    // find index of startContainer's text node (or nearest)
    let startIndex = nodes.indexOf(startContainer);
    if (startIndex < 0) {
      // find the node that contains startContainer
      startIndex = nodes.findIndex((nd) => nd.contains ? nd.contains(startContainer) : false);
      if (startIndex < 0) startIndex = 0;
    }

    const seg = (typeof Intl !== "undefined" && Intl.Segmenter) ? new Intl.Segmenter("en", { granularity: "sentence" }) : null;

    function addSegments(textNode, text, offsetBase) {
      if (!text || !text.trim()) return;
      if (seg) {
        for (const s of seg.segment(text)) {
          const segText = s.segment;
          const start = offsetBase + s.index;
          const end = offsetBase + s.index + segText.length;
          const trimmed = segText.trim();
          if (!trimmed) continue;
          // adjust start/end to trimmed? keep raw range
          items.push({ text: trimmed, node: textNode, start, end });
        }
      } else {
        // fallback: split on sentence punctuation
        const parts = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [text];
        let cursor = offsetBase;
        parts.forEach((p) => {
          const t = p.trim();
          if (t) items.push({ text: t, node: textNode, start: cursor, end: cursor + p.length });
          cursor += p.length;
        });
      }
    }

    for (let i = startIndex; i < nodes.length; i++) {
      const tn = nodes[i];
      const fullText = tn.nodeValue || "";
      if (i === startIndex) {
        // only from startOffset onward
        const sliceStart = Math.min(startOffset, fullText.length);
        const sliced = fullText.slice(sliceStart);
        // segment the sliced text but record offsets relative to node
        if (seg) {
          for (const s of seg.segment(sliced)) {
            const segText = s.segment;
            const start = sliceStart + s.index;
            const end = sliceStart + s.index + segText.length;
            const trimmed = segText.trim();
            if (!trimmed) continue;
            items.push({ text: trimmed, node: tn, start, end });
          }
        } else {
          const parts = sliced.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [sliced];
          let cursor = sliceStart;
          parts.forEach((p) => {
            const t = p.trim();
            if (t) items.push({ text: t, node: tn, start: cursor, end: cursor + p.length });
            cursor += p.length;
          });
        }
      } else {
        addSegments(tn, fullText, 0);
      }
    }
    // remove empty
    return items.filter((it) => it.text && it.text.trim().length > 0);
  }

  function setReadHighlight(item) {
    if (!("highlights" in CSS)) return;
    let hl = CSS.highlights.get("read-aloud");
    if (!hl) {
      hl = new Highlight();
      CSS.highlights.set("read-aloud", hl);
    }
    hl.clear();
    if (item) {
      try {
        let r;
        if (item.range) {
          r = item.range.cloneRange ? item.range.cloneRange() : item.range;
        } else {
          r = new Range();
          r.setStart(item.node, Math.max(0, Math.min(item.start, item.node.nodeValue.length)));
          r.setEnd(item.node, Math.max(0, Math.min(item.end, item.node.nodeValue.length)));
        }
        hl.add(r);
      } catch (e) {}
    }
  }

  function showReadControls() {
    $("#read-controls").classList.remove("hidden");
  }
  function hideReadControls() {
    $("#read-controls").classList.add("hidden");
  }

  // ---------- read aloud debug logging ----------
  const TTS_DEBUG = true; // set false to silence these logs
  function ttsLog(msg, data) {
    if (!TTS_DEBUG) return;
    const base = {
      spk: window.speechSynthesis ? window.speechSynthesis.speaking : null,
      pausd: window.speechSynthesis ? window.speechSynthesis.paused : null,
      idx: state.readAloud ? state.readAloud.index : null,
      len: state.readAloud ? state.readAloud.items.length : null,
      vis: document.visibilityState,
    };
    if (data) Object.assign(base, data);
    console.log("[readAloud] " + msg, base);
  }

  // ---------- Media Session API integration ----------
  function setMediaPlaybackState(s) {
    if (!("mediaSession" in navigator)) return;
    try { navigator.mediaSession.playbackState = s; } catch (e) {}
  }
  function updateMediaSessionMetadata() {
    if (!("mediaSession" in navigator)) return;
    try {
      // artwork omitted: chrome-extension:// URLs aren't allowed as MediaImage src
      navigator.mediaSession.metadata = new MediaMetadata({
        title: state.title || "EPUB Reader",
        artist: "Read aloud",
        album: state.title || "",
        artwork: [],
      });
    } catch (e) {}
  }
  function setupMediaSession() {
    if (!("mediaSession" in navigator)) return;
    const handlers = [
      ["play", () => { ttsLog("mediaSession: play"); const ra = state.readAloud; if (!ra) return; if (ra.paused) resumeReadAloud(); else if (!window.speechSynthesis.speaking) speakIndex(ra.index); }],
      ["pause", () => { ttsLog("mediaSession: pause"); pauseReadAloud(); }],
      ["nexttrack", () => { ttsLog("mediaSession: nexttrack"); nextSentence(); }],
      ["previoustrack", () => { ttsLog("mediaSession: previoustrack"); prevSentence(); }],
      ["stop", () => { ttsLog("mediaSession: stop"); stopReadAloud(); }],
    ];
    for (const [action, handler] of handlers) {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch (e) {}
    }
  }

  async function startReadAloudFromSelection(sel) {
    // validate voice; auto-pick the default (English US female) if none chosen
    let voice = getSelectedVoice();
    if (!voice && window.speechSynthesis) {
      const dv = defaultVoice();
      if (dv) {
        voice = dv;
        state.voiceName = dv.name;
        await saveSpeechPrefs();
      }
    }
    const items = collectItemsFromSelection(sel);
    if (items.length === 0) { ttsLog("start: no items"); return; }
    ttsLog("start", { items: items.length, voice: voice ? voice.name : "(none)" });
    // cancel any existing
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    state.readAloud = { items, index: 0, speaking: false, paused: false };
    updateMediaSessionMetadata();
    showReadControls();
    syncFollowButton();
    updateReadStatus();
    if (!voice) {
      // no voices available at all; nudge settings and keep paused
      toggleSettings(true);
      state.readAloud.paused = true;
      $("#rc-play").textContent = "▶";
      setMediaPlaybackState("paused");
      return;
    }
    speakIndex(0);
  }

  function speakIndex(i) {
    const ra = state.readAloud;
    if (!ra) return;
    if (i < 0) i = 0;
    if (i >= ra.items.length) {
      ttsLog("speakIndex: end reached -> stopReadAloud", { i, len: ra.items.length });
      stopReadAloud();
      return;
    }
    ttsLog("speakIndex", { i, len: ra.items.length });
    ra.index = i;
    ra.paused = false;
    ra.speaking = true;
    const item = ra.items[i];
    setReadHighlight(item);
    updateReadStatus();
    followReadHighlight();
    const u = new SpeechSynthesisUtterance(item.text);
    u.itemIndex = i; // tag utterance so stale end events can be ignored
    const voice = getSelectedVoice();
    if (voice) u.voice = voice;
    u.rate = state.rate;
    u.pitch = state.pitch;
    u.volume = state.volume;
    u.onend = () => {
      const cur = state.readAloud;
      ttsLog("onend", { utteranceIdx: u.itemIndex });
      // ignore end events from utterances that were replaced or stopped
      if (!cur || cur.paused || cur.index !== u.itemIndex) {
        ttsLog("onend: ignored (stale/paused)", { curIdx: cur ? cur.index : null, curPaused: cur ? cur.paused : null });
        return;
      }
      speakIndex(cur.index + 1);
    };
    u.onerror = () => {
      const cur = state.readAloud;
      ttsLog("onerror", { utteranceIdx: u.itemIndex });
      if (!cur) return;
      cur.paused = true;
      $("#rc-play").textContent = "▶";
      updateReadStatus();
    };
    window.speechSynthesis.speak(u);
    $("#rc-play").textContent = "⏸";
    setMediaPlaybackState("playing");
  }

  function pauseReadAloud() {
    const ra = state.readAloud;
    if (!ra || ra.paused) return;
    // Chrome's speechSynthesis.pause() is unreliable; cancel stops audio
    // immediately and the onend guard (cur.paused) prevents advancing.
    ra.paused = true;
    $("#rc-play").textContent = "▶";
    setMediaPlaybackState("paused");
    if (window.speechSynthesis) window.speechSynthesis.cancel();
  }
  function resumeReadAloud() {
    const ra = state.readAloud;
    if (!ra) return;
    ra.paused = false;
    $("#rc-play").textContent = "⏸";
    // restart current sentence (pause used cancel)
    speakIndex(ra.index);
    setMediaPlaybackState("playing");
  }
  function togglePlayPause() {
    const ra = state.readAloud;
    if (!ra) return;
    const voice = getSelectedVoice();
    if (!voice) {
      toggleSettings(true);
      return;
    }
    if (ra.paused) resumeReadAloud();
    else if (window.speechSynthesis.speaking) pauseReadAloud();
    else speakIndex(ra.index);
  }
  function nextSentence() {
    const ra = state.readAloud;
    if (!ra) return;
    ra.paused = false;
    ttsLog("nextSentence", { from: ra.index });
    speakIndex(ra.index + 1);
  }
  function prevSentence() {
    const ra = state.readAloud;
    if (!ra) return;
    ra.paused = false;
    ttsLog("prevSentence", { from: ra.index });
    speakIndex(Math.max(0, ra.index - 1));
  }
  function stopReadAloud() {
    ttsLog("stopReadAloud");
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    setReadHighlight(null);
    state.readAloud = null;
    hideReadControls();
    setMediaPlaybackState("none");
  }
  function syncFollowButton() {
    const btn = $("#rc-recenter");
    if (!btn) return;
    btn.classList.toggle("active", !!state.follow);
    btn.title = state.follow ? "Follow: on (auto-scroll)" : "Follow: off";
    btn.textContent = state.follow ? "📌" : "⊙";
  }
  function toggleFollowRead() {
    state.follow = !state.follow;
    saveSpeechPrefs();
    syncFollowButton();
    ttsLog("follow toggle", { follow: state.follow });
    if (state.follow) followReadHighlight(true);
  }
  function followReadHighlight(force) {
    if (!state.follow && !force) return;
    const ra = state.readAloud;
    if (!ra) return;
    const item = ra.items[ra.index];
    if (!item) return;
    const content = $("#content");
    if (!content) return;
    let rect = null;
    try {
      let r;
      if (item.range) {
        r = item.range.cloneRange ? item.range.cloneRange() : item.range;
      } else {
        r = new Range();
        r.setStart(item.node, Math.max(0, Math.min(item.start, item.node.nodeValue.length)));
        r.setEnd(item.node, Math.max(0, Math.min(item.end, item.node.nodeValue.length)));
      }
      rect = r.getBoundingClientRect();
    } catch (e) {}
    if (!rect) {
      if (item.node && item.node.parentElement) rect = item.node.parentElement.getBoundingClientRect();
    }
    if (!rect) return;
    const cRect = content.getBoundingClientRect();
    // only scroll if the highlighted sentence is out of view
    const outOfView = rect.bottom < cRect.top || rect.top > cRect.bottom;
    if (!outOfView && !force) return;
    const target = rect.top - cRect.top + content.scrollTop - (cRect.height * 0.25);
    content.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
  }
  function updateReadStatus() {
    const ra = state.readAloud;
    const el = $("#rc-status");
    if (!ra || !el) return;
    el.textContent = (ra.index + 1) + " / " + ra.items.length;
  }

  // ---------- wire events additions ----------
  // (will be called in wireEvents)


  // ---------- boot ----------
  async function boot() {
    await loadPrefs();
    buildZoomMenu();
    applyZoom();
    applyDark();
    setupDropzone();
    setupCopyPopup();
    wireEvents();          // attach onvoiceschanged before populating voices
    setupMediaSession();
    if (window.speechSynthesis) populateVoices();  // initial fill; handler refills on async load
  }

  window.addEventListener("pagehide", savePosition);
  window.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") savePosition(); });
  boot();

  // Chrome can pause or silently stop synthesis when a tab is backgrounded;
  // resume or restart if read-aloud is still active.
  window.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    const ra = state.readAloud;
    ttsLog("visibilitychange: visible", { ra: !!ra });
    if (!ra) return;
    if (ra.paused) {
      ttsLog("visibilitychange: resuming paused");
      resumeReadAloud();
    } else if (!window.speechSynthesis.speaking && ra.index + 1 < ra.items.length) {
      ttsLog("visibilitychange: nothing playing, restarting sentence", { idx: ra.index });
      speakIndex(ra.index);
    }
  });
})();
