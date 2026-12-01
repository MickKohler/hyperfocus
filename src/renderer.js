(() => {
  'use strict';

  const api = window.hf;
  const $ = (id) => document.getElementById(id);

  pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/build/pdf.worker.min.js';

  const views = { setup: $('setup'), reader: $('reader'), done: $('done') };
  function show(name) {
    for (const [key, el] of Object.entries(views)) el.hidden = key !== name;
  }

  // ---------- Setup ----------

  let chosen = null; // { path, name }
  let minutes = 50;
  let maxMinutes = 480;
  let armed = false;
  let armTimer = null;
  let busy = false;

  const drop = $('drop');
  const startBtn = $('startBtn');
  const customMin = $('customMin');
  const customWrap = customMin.closest('.custom');
  const chipButtons = [...document.querySelectorAll('#chips button')];

  function setError(msg) {
    $('setupError').textContent = msg || '';
    $('setupError').hidden = !msg;
  }

  function disarm() {
    armed = false;
    clearTimeout(armTimer);
    startBtn.classList.remove('armed');
    renderSetup();
  }

  function renderSetup() {
    drop.classList.toggle('chosen', Boolean(chosen));
    $('dropTitle').textContent = chosen ? chosen.name : 'Choose a PDF';
    $('dropHint').textContent = chosen ? 'Click to choose a different PDF' : 'Click or drop a file here';

    let preset = false;
    for (const b of chipButtons) {
      const on = Number(b.dataset.min) === minutes;
      b.classList.toggle('on', on);
      preset = preset || on;
    }
    customWrap.classList.toggle('on', !preset && minutes > 0);
    if (preset && document.activeElement !== customMin) customMin.value = '';

    const valid = Boolean(chosen) && minutes >= 1 && minutes <= maxMinutes;
    startBtn.disabled = !valid || busy;
    if (busy) startBtn.textContent = 'Loading PDF…';
    else if (armed) startBtn.textContent = `Lock for ${fmtDuration(minutes)}? Click again`;
    else startBtn.textContent = 'Start session';
  }

  function fmtDuration(min) {
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
  }

  function renderStats(st) {
    if (!st.minutes) {
      $('stats').textContent = '';
      return;
    }
    const s = st.sessions === 1 ? '1 finished session' : `${st.sessions} finished sessions`;
    $('stats').textContent = `So far: ${fmtDuration(st.minutes)} of focus · ${s}`;
  }

  async function initSetup() {
    const st = await api.getState();
    maxMinutes = st.maxMinutes;
    customMin.max = String(maxMinutes);
    if (!chosen && st.lastPdf) chosen = st.lastPdf;
    minutes = st.lastMinutes;
    if (!chipButtons.some((b) => Number(b.dataset.min) === minutes)) customMin.value = String(minutes);
    renderStats(st);
    busy = false;
    disarm();
    setError('');
    show('setup');
  }

  drop.addEventListener('click', async () => {
    const picked = await api.pickPdf();
    if (picked) {
      chosen = picked;
      setError('');
      disarm();
    }
  });

  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!views.setup.hidden) drop.classList.add('over');
  });
  window.addEventListener('dragleave', () => drop.classList.remove('over'));
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    if (views.setup.hidden || busy) return;
    const file = e.dataTransfer && e.dataTransfer.files[0];
    if (!file) return;
    const p = api.pathForFile(file);
    if (!p || !/\.pdf$/i.test(p)) {
      setError('Please drop a PDF file.');
      return;
    }
    chosen = { path: p, name: file.name };
    setError('');
    disarm();
  });

  for (const b of chipButtons) {
    b.addEventListener('click', () => {
      minutes = Number(b.dataset.min);
      customMin.value = '';
      disarm();
    });
  }
  customMin.addEventListener('input', () => {
    const v = Math.round(Number(customMin.value));
    minutes = v >= 1 ? v : 0;
    disarm();
  });

  startBtn.addEventListener('click', async () => {
    if (busy || !chosen) return;
    if (!armed) {
      armed = true;
      startBtn.classList.add('armed');
      renderSetup();
      armTimer = setTimeout(disarm, 5000);
      return;
    }
    clearTimeout(armTimer);
    armed = false;
    startBtn.classList.remove('armed');
    busy = true;
    setError('');
    renderSetup();
    try {
      // Load and check first, then lock, so a broken PDF never locks you in.
      const res = await api.openPdf(chosen.path);
      if (!res.ok) throw new Error(res.error);
      let doc;
      try {
        doc = await pdfjsLib.getDocument({
          data: res.data,
          cMapUrl: 'vendor/pdfjs/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: 'vendor/pdfjs/standard_fonts/',
          isEvalSupported: false,
        }).promise;
      } catch (err) {
        if (err && err.name === 'PasswordException') throw new Error('Password-protected PDFs are not supported.');
        throw new Error("The PDF couldn't be opened.");
      }
      const started = await api.startSession({ pdfPath: chosen.path, minutes });
      if (!started.ok) {
        doc.destroy();
        throw new Error(started.error);
      }
      openReader(doc, res.name, res.page, started.totalMs);
    } catch (err) {
      setError(err.message || 'Unbekannter Fehler.');
    } finally {
      busy = false;
      renderSetup();
    }
  });

  // ---------- Session ----------

  const container = $('viewerContainer');
  const pageInput = $('pageInput');
  const searchInput = $('searchInput');
  const searchCount = $('searchCount');

  let eventBus = null;
  let linkService = null;
  let viewer = null;
  let pdfDoc = null;
  let startPage = 1;
  let statusTimer = null;
  let saveTimer = null;
  let lastRemaining = 0;

  function ensureViewer() {
    if (viewer) return;
    eventBus = new pdfjsViewer.EventBus();
    linkService = new pdfjsViewer.PDFLinkService({ eventBus });
    linkService.externalLinkEnabled = false; // Links ins Web bleiben tot
    const findController = new pdfjsViewer.PDFFindController({ eventBus, linkService });
    viewer = new pdfjsViewer.PDFViewer({
      container,
      viewer: $('viewer'),
      eventBus,
      linkService,
      findController,
      annotationEditorMode: pdfjsLib.AnnotationEditorType.DISABLE,
    });
    linkService.setViewer(viewer);

    eventBus.on('pagesinit', () => {
      viewer.currentScaleValue = 'auto';
      if (startPage > 1 && startPage <= viewer.pagesCount) viewer.currentPageNumber = startPage;
    });
    eventBus.on('pagechanging', (e) => {
      if (document.activeElement !== pageInput) pageInput.value = String(e.pageNumber);
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => api.savePage(e.pageNumber), 600);
    });
    eventBus.on('scalechanging', (e) => {
      $('zoomLabel').textContent = `${Math.round(e.scale * 100)}%`;
    });
    eventBus.on('updatefindmatchescount', (e) => renderMatches(e.matchesCount));
    eventBus.on('updatefindcontrolstate', (e) => renderMatches(e.matchesCount, e.state === 1));
  }

  function renderMatches(count, notFound) {
    const total = (count && count.total) || 0;
    searchCount.classList.toggle('none', Boolean(searchInput.value) && (notFound || total === 0));
    if (!searchInput.value) searchCount.textContent = '';
    else if (total === 0) searchCount.textContent = notFound ? '0' : '';
    else searchCount.textContent = `${count.current}/${total}`;
  }

  function openReader(doc, name, page, totalMs) {
    ensureViewer();
    pdfDoc = doc;
    startPage = page || 1;
    $('docName').textContent = name;
    $('pageCount').textContent = String(doc.numPages);
    pageInput.max = String(doc.numPages);
    pageInput.value = String(Math.min(startPage, doc.numPages));
    searchInput.value = '';
    searchCount.textContent = '';
    lastRemaining = totalMs;
    renderClock(totalMs, totalMs);
    show('reader');
    viewer.setDocument(doc);
    linkService.setDocument(doc, null);
    container.focus();

    clearInterval(statusTimer);
    statusTimer = setInterval(pollStatus, 500);
    pollStatus();
  }

  function closeReader() {
    clearInterval(statusTimer);
    statusTimer = null;
    closeExit();
    // Cleanup must never keep the end screen from showing.
    try {
      if (viewer) {
        viewer.setDocument(null);
        linkService.setDocument(null, null);
      }
    } catch (err) {
      console.error(err);
    }
    const doc = pdfDoc;
    pdfDoc = null;
    if (doc) doc.destroy().catch(() => {});
  }

  function fmtClock(ms) {
    const total = Math.ceil(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function renderClock(remaining, total) {
    $('remaining').textContent = fmtClock(remaining);
    $('exitRemaining').textContent = fmtClock(remaining);
    $('progressFill').style.width = `${Math.min(100, (1 - remaining / total) * 100)}%`;
  }

  async function pollStatus() {
    const st = await api.status();
    if (!st.active) return;
    lastRemaining = st.remainingMs;
    renderClock(st.remainingMs, st.totalMs);
    $('kbDot').classList.toggle('on', st.keyblock);
    $('kbDot').title = st.keyblock ? 'Key lock active' : 'Key lock not active';
  }

  // Page
  pageInput.addEventListener('change', () => {
    if (!viewer || !pdfDoc) return;
    const n = Math.min(pdfDoc.numPages, Math.max(1, Math.round(Number(pageInput.value)) || 1));
    viewer.currentPageNumber = n;
    pageInput.value = String(n);
    container.focus();
  });
  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') pageInput.blur();
  });

  // Zoom
  function zoomBy(factor) {
    if (!viewer || !pdfDoc) return;
    viewer.currentScale = Math.min(5, Math.max(0.25, viewer.currentScale * factor));
  }
  // Toggles between page width and the default view.
  function zoomFit() {
    if (!viewer || !pdfDoc) return;
    viewer.currentScaleValue = viewer.currentScaleValue === 'page-width' ? 'auto' : 'page-width';
  }
  $('zoomIn').addEventListener('click', () => zoomBy(1.15));
  $('zoomOut').addEventListener('click', () => zoomBy(1 / 1.15));
  $('zoomFit').addEventListener('click', zoomFit);
  container.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
    },
    { passive: false }
  );

  // Dark pages
  $('nightBtn').addEventListener('click', () => {
    const on = container.classList.toggle('night');
    $('nightBtn').classList.toggle('active', on);
  });

  // Search
  function find(type, previous) {
    if (!eventBus) return;
    eventBus.dispatch('find', {
      source: window,
      type,
      query: searchInput.value,
      phraseSearch: true,
      caseSensitive: false,
      entireWord: false,
      highlightAll: true,
      findPrevious: Boolean(previous),
      matchDiacritics: false,
    });
  }
  searchInput.addEventListener('input', () => {
    if (!searchInput.value) searchCount.textContent = '';
    find('');
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      find('again', e.shiftKey);
    } else if (e.key === 'Escape') {
      searchInput.value = '';
      searchCount.textContent = '';
      find('');
      container.focus();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (views.reader.hidden || !$('exitModal').hidden) return;
    if (!e.ctrlKey || e.altKey) return;
    if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomBy(1.15);
    } else if (e.key === '-') {
      e.preventDefault();
      zoomBy(1 / 1.15);
    } else if (e.key === '0') {
      e.preventDefault();
      zoomFit();
    }
  });

  // ---------- AI browser ----------

  const reader = views.reader;
  const chatPanel = $('chatPanel');
  const chatSlot = $('chatSlot');
  const chatGrip = $('chatGrip');
  const chatBtn = $('chatBtn');
  const CHAT_MIN = 340;
  let chatOpen = false;
  let chatLoaded = null; // id of the loaded AI site
  let chatSites = [];
  let chatWidth = 0;
  let toastTimer = null;

  function loadWidth() {
    try {
      return Number(localStorage.getItem('chatWidth')) || 0;
    } catch {
      return 0;
    }
  }
  function storeWidth(w) {
    try {
      localStorage.setItem('chatWidth', String(Math.round(w)));
    } catch {
      /* egal */
    }
  }

  function clampWidth(w) {
    const max = Math.max(CHAT_MIN, window.innerWidth - 420);
    return Math.min(max, Math.max(CHAT_MIN, w));
  }

  function setChatWidth(w) {
    chatWidth = clampWidth(w);
    reader.style.setProperty('--chat-w', chatOpen ? `${chatWidth}px` : '0px');
  }

  function sendChatBounds() {
    if (!chatOpen) return;
    const r = chatSlot.getBoundingClientRect();
    api.chatBounds({ x: r.left, y: r.top, width: r.width, height: r.height });
  }

  function renderChatSites() {
    const box = $('chatSites');
    box.textContent = '';
    for (const s of chatSites) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = s.label;
      b.className = s.id === chatLoaded ? 'on' : '';
      b.addEventListener('click', () => openSite(s.id));
      box.appendChild(b);
    }
  }

  async function openSite(id) {
    sendChatBounds();
    const ok = await api.chatOpen(id);
    if (!ok) return;
    chatLoaded = id;
    $('chatHint').hidden = true;
    renderChatSites();
  }

  async function setChatOpen(on) {
    chatOpen = on;
    chatPanel.hidden = !on;
    reader.classList.toggle('chat-open', on);
    chatBtn.classList.toggle('active', on);
    setChatWidth(chatWidth || loadWidth() || Math.round(window.innerWidth * 0.4));
    if (!on) {
      api.chatShow(false);
      container.focus();
      return;
    }
    sendChatBounds();
    if (chatLoaded) {
      api.chatShow(true);
    } else {
      const res = await api.chatSites();
      chatSites = res.sites;
      renderChatSites();
      // Open the last used AI right away.
      if (res.last && chatSites.some((s) => s.id === res.last)) openSite(res.last);
    }
  }

  chatBtn.addEventListener('click', () => setChatOpen(!chatOpen));
  $('chatBack').addEventListener('click', () => api.chatNav('back'));
  $('chatReload').addEventListener('click', () => api.chatNav('reload'));

  // The browser view always follows the placeholder's position and size.
  new ResizeObserver(sendChatBounds).observe(chatSlot);
  window.addEventListener('resize', () => {
    if (!chatOpen) return;
    setChatWidth(chatWidth);
    sendChatBounds();
  });

  // Drag to resize. The browser view is hidden meanwhile, otherwise it swallows the mouse.
  chatGrip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    chatGrip.setPointerCapture(e.pointerId);
    chatGrip.classList.add('dragging');
    document.body.classList.add('resizing');
    api.chatShow(false);
  });
  chatGrip.addEventListener('pointermove', (e) => {
    if (!chatGrip.hasPointerCapture(e.pointerId)) return;
    setChatWidth(window.innerWidth - e.clientX);
  });
  const endDrag = (e) => {
    if (!chatGrip.hasPointerCapture(e.pointerId)) return;
    chatGrip.releasePointerCapture(e.pointerId);
    chatGrip.classList.remove('dragging');
    document.body.classList.remove('resizing');
    storeWidth(chatWidth);
    sendChatBounds();
    if (chatLoaded) api.chatShow(true);
  };
  chatGrip.addEventListener('pointerup', endDrag);
  chatGrip.addEventListener('pointercancel', endDrag);

  // Re-fit the PDF to the new width.
  new ResizeObserver(() => {
    if (!viewer || !pdfDoc) return;
    const v = viewer.currentScaleValue;
    if (v === 'page-width' || v === 'page-fit' || v === 'auto') viewer.currentScaleValue = v;
    viewer.update();
  }).observe(container);

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      t.hidden = true;
    }, 3500);
  }

  // Copy the current page to the clipboard as an image.
  $('copySlide').addEventListener('click', async () => {
    if (!viewer || !pdfDoc) return;
    const n = viewer.currentPageNumber;
    try {
      const page = await pdfDoc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(3, 1800 / Math.max(base.width, base.height));
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const ok = await api.copyImage(canvas.toDataURL('image/png'));
      toast(ok ? `Page ${n} copied. Paste it into the chat with Ctrl+V.` : "Copying didn't work.");
    } catch {
      toast("Copying didn't work.");
    }
  });

  function resetChat() {
    chatOpen = false;
    chatLoaded = null;
    chatPanel.hidden = true;
    reader.classList.remove('chat-open');
    chatBtn.classList.remove('active');
    reader.style.setProperty('--chat-w', '0px');
    $('chatHint').hidden = false;
    $('toast').hidden = true;
  }

  // ---------- Emergency exit ----------

  const exitModal = $('exitModal');
  const exitInput = $('exitInput');
  let exitCode = '';

  const cleanCode = (s) => s.replace(/\s+/g, '').toUpperCase();

  function renderExit() {
    const typed = cleanCode(exitInput.value);
    const box = $('exitCode');
    box.textContent = '';
    for (let i = 0; i < exitCode.length; i += 5) {
      const part = exitCode.slice(i, i + 5);
      const got = typed.slice(i, i + 5);
      const span = document.createElement('span');
      span.textContent = part;
      if (got && !part.startsWith(got)) span.className = 'bad';
      else if (got.length === part.length) span.className = 'ok';
      box.appendChild(span);
    }
    $('exitProgress').textContent = `${Math.min(typed.length, exitCode.length)} / ${exitCode.length}`;
    $('exitConfirm').disabled = typed !== exitCode;
  }

  async function openExit() {
    const code = await api.exitCode();
    if (!code) return;
    exitCode = code;
    exitInput.value = '';
    $('exitRemaining').textContent = fmtClock(lastRemaining);
    renderExit();
    api.chatShow(false); // otherwise the AI panel would cover the dialog
    exitModal.hidden = false;
    exitInput.focus();
  }

  function closeExit() {
    if (!exitModal.hidden && chatOpen && chatLoaded) api.chatShow(true);
    exitModal.hidden = true;
    exitInput.value = '';
    exitCode = '';
  }

  $('exitBtn').addEventListener('click', openExit);
  $('exitCancel').addEventListener('click', () => {
    closeExit();
    container.focus();
  });
  exitInput.addEventListener('input', renderExit);
  exitInput.addEventListener('paste', (e) => e.preventDefault());
  exitInput.addEventListener('drop', (e) => e.preventDefault());
  exitInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault();
    if (e.key === 'Escape') {
      closeExit();
      container.focus();
    }
  });
  $('exitConfirm').addEventListener('click', async () => {
    const ok = await api.exitConfirm(exitInput.value);
    if (!ok) renderExit();
  });

  // ---------- End ----------

  api.onEnded((d) => {
    closeReader();
    resetChat();
    if (d.reason === 'done') {
      $('doneTitle').textContent = 'Done.';
      $('doneText').textContent = `${fmtDuration(d.minutes)} of focus on "${d.name}".`;
    } else if (d.reason === 'abort') {
      $('doneTitle').textContent = 'Stopped early.';
      $('doneText').textContent = `${fmtDuration(d.minutes)} of ${fmtDuration(d.planned)} on "${d.name}".`;
    } else {
      $('doneTitle').textContent = 'Session ended.';
      $('doneText').textContent = 'Something went wrong, so the lock was released.';
    }
    show('done');
    $('againBtn').focus();
  });

  $('againBtn').addEventListener('click', initSetup);
  $('quitBtn').addEventListener('click', () => api.quit());

  initSetup();
})();
