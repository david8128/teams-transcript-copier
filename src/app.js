'use strict';
(() => {
  if (globalThis.__ttcLoaded) return;
  globalThis.__ttcLoaded = true;
  const TTC = globalThis.TTC;
  const { MSG_SEL, IS_MAC, VERSION } = TTC.config;
  const { plural, clampPos, isEditable } = TTC.util;
  const { state, view, output, extract, archive, prefs } = TTC;

  // ----- scanner: drains the virtualized DOM into the store on every paint -----
  function scan() {
    const all = document.querySelectorAll(MSG_SEL);
    if (all.length) {
      // candidates can match nested wrappers of one message; keep outermost only
      const top = [...all].filter((n) => !n.parentElement || !n.parentElement.closest(MSG_SEL));
      const nodeById = new Map();
      for (const n of top) {
        const rec = extract.extractMessage(n);
        if (!rec) continue;
        if (!nodeById.has(rec.id)) nodeById.set(rec.id, n);
        state.upsert(rec);
      }
      // 13-digit ids sort lexicographically == chronologically
      state.recordAdjacency([...nodeById.keys()].sort());
      view.setNodes(nodeById);
      if (state.store.size) view.showPanel();
    }
    view.render();
  }

  let scanTimer = null;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, 350);
  }

  // ----- actions (thin orchestrators: mutate state, then render) -----
  const act = (fn) => (...args) => {
    fn(...args);
    view.render();
  };
  const clearSelection = act(() => {
    state.clearSelection();
    view.clearPageArtifacts();
  });
  const resetAll = act(() => {
    state.fullReset();
    view.clearPageArtifacts();
    scheduleScan();
  });

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      } catch {}
    }
    view.toast(label);
  }

  async function copySelection(kind) {
    if (!state.has()) return;
    const recs = state.selectionRecords();
    const text = kind === 'json' ? output.buildJson(recs) : output.buildMarkdown(recs);
    await copyText(text, `${plural(recs.length)} copied${kind === 'json' ? ' as JSON' : ''}`);
    if (prefs.get('clearAfterCopy')) clearSelection();
    if (prefs.get('collapseAfterCopy')) view.collapse();
    view.render();
  }

  let activeConversation = null;

  // ----- export -----
  async function exportBundle() {
    if (!(globalThis.chrome && chrome.runtime && chrome.runtime.sendMessage && globalThis.showDirectoryPicker)) {
      view.toast('Export needs the extension runtime');
      return;
    }
    const recs = state.selectionRecords();
    view.setExporting(true);
    try {
      const result = await archive.exportConversation(recs, activeConversation || archive.currentConversation());
      const action = result.transcriptChanged || result.repaired ? 'Updated' : 'Already current';
      const failed = result.failed ? ` · ${result.failed} images failed` : '';
      view.toast(`${action} ${result.folder}${failed}`);
    } catch (error) {
      if (error && error.name !== 'AbortError') view.toast(error.message || 'Export failed');
    } finally {
      view.setExporting(false);
    }
  }

  view.ui.copy.addEventListener('click', () => copySelection('md'));
  view.ui.json.addEventListener('click', () => copySelection('json'));
  view.ui.export.addEventListener('click', exportBundle);
  view.ui.reset.addEventListener('click', () => {
    captureToken++;
    pendingConversation = null;
    view.setCapturing(false);
    resetAll();
    view.toast('Selection cleared');
  });

  // ----- page listeners -----
  // macOS ctrl+click is the system right-click, so the select-modifier is platform-gated
  const isSelectKey = (e) => (IS_MAC ? e.metaKey : e.ctrlKey);
  const messageAt = (e) => (e.target.closest ? e.target.closest(MSG_SEL) : null);
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function findMessageScroller() {
    const message = document.querySelector(MSG_SEL);
    for (let node = message && message.parentElement, depth = 0; node && depth < 12; node = node.parentElement, depth++) {
      const overflow = getComputedStyle(node).overflowY;
      if (/(auto|scroll)/.test(overflow) && node.scrollHeight > node.clientHeight + 20) return node;
    }
    return document.querySelector(
      '[data-tid="message-pane-list"], [data-tid="chat-pane-list"], [data-tid="channel-pane-list"]'
    );
  }

  let captureToken = 0;
  async function captureConversation(conversation) {
    const token = ++captureToken;
    activeConversation = conversation;
    view.showPanel();
    view.setCapturing(true);
    view.toast(`Capturing ${conversation.title}`);
    await delay(350);
    scan();
    const scroller = findMessageScroller();
    let stableAtTop = 0;
    let lastOldest = '';
    let complete = !scroller;

    if (scroller) {
      for (let pass = 0; pass < 500 && token === captureToken; pass++) {
        scan();
        const oldest = [...state.store.keys()].sort()[0] || '';
        const before = scroller.scrollTop;
        const step = Math.max(400, Math.floor(scroller.clientHeight * 0.8));
        scroller.scrollTop = Math.max(0, before - step);
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
        await delay(450);
        scan();
        const afterOldest = [...state.store.keys()].sort()[0] || '';
        const atTop = scroller.scrollTop <= 1;
        stableAtTop = atTop && afterOldest === lastOldest && afterOldest === oldest ? stableAtTop + 1 : 0;
        lastOldest = afterOldest;
        if (stableAtTop >= 4) {
          complete = true;
          break;
        }
      }
    }

    if (token !== captureToken) return;
    state.setSelection([...state.store.keys()]);
    view.clearPageArtifacts();
    view.setCapturing(false);
    view.render();
    view.toast(
      complete
        ? `${plural(state.store.size)} selected from ${conversation.title}`
        : `Capture limit reached · ${plural(state.store.size)} selected`
    );
  }

  let replayingConversationClick = false;
  let pendingConversation = null;
  document.addEventListener(
    'click',
    (e) => {
      if (replayingConversationClick || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const item = archive.findConversationItem(e.target);
      if (!item) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const request = { ...archive.conversationFromItem(item), fromUrl: location.href };
      pendingConversation = request;
      replayingConversationClick = true;
      item.click();
      replayingConversationClick = false;
      setTimeout(() => {
        if (pendingConversation === request && location.href === request.fromUrl) {
          pendingConversation = null;
          captureConversation({ title: request.title, key: request.key });
        }
      }, 1200);
    },
    true
  );

  // text selection starts on mousedown; stop it before it paints over the chat
  document.addEventListener(
    'mousedown',
    (e) => {
      if (e.shiftKey && messageAt(e)) e.preventDefault();
    },
    true
  );

  document.addEventListener(
    'click',
    (e) => {
      if (!e.shiftKey && !isSelectKey(e)) return;
      const node = messageAt(e);
      if (!node) return;
      const id = extract.findMessageId(node);
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      getSelection().removeAllRanges();
      scan(); // ensure the clicked message and its neighbours are captured
      // ctrl+shift adds on macOS too: bare ctrl+click belongs to the system
      // context menu there, but with shift held the click comes through
      if (e.shiftKey && (isSelectKey(e) || e.ctrlKey)) state.addRange(id);
      else if (e.shiftKey) state.replaceRange(id);
      else state.toggle(id);
      view.clearPageArtifacts();
      view.render();
    },
    true
  );

  document.addEventListener(
    'mousemove',
    (e) => {
      const node = e.shiftKey || isSelectKey(e) ? messageAt(e) : null;
      view.setHover(node);
      const id = e.shiftKey && state.getAnchor() && node ? extract.findMessageId(node) : null;
      view.setPreview(id ? state.rangeBetween(state.getAnchor(), id) : []);
    },
    true
  );

  document.addEventListener('keyup', (e) => {
    if (!e.shiftKey) view.setPreview([]);
    if (!e.shiftKey && !isSelectKey(e)) view.setHover(null);
  });

  document.addEventListener(
    'keydown',
    (e) => {
      if (isEditable(document.activeElement)) return;
      // match the physical key: on macOS option+c reports key "ç"
      if (e.code === 'KeyC' && e.altKey && !e.metaKey && !e.ctrlKey && state.has()) {
        e.preventDefault();
        e.stopPropagation();
        copySelection('md');
        return;
      }
      if (e.key === 'Escape' && state.has()) clearSelection();
    },
    true
  );

  new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true });
  setInterval(scheduleScan, 2000);
  scheduleScan();

  // mixing chats would corrupt the store and adjacency edges: reset on switch
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    captureToken++;
    view.setCapturing(false);
    if (state.store.size || state.has()) {
      resetAll();
      view.toast('Chat changed, capture reset');
    }
    if (pendingConversation) {
      const conversation = pendingConversation;
      pendingConversation = null;
      setTimeout(() => captureConversation({ title: conversation.title, key: conversation.key || location.href }), 700);
    } else {
      activeConversation = null;
    }
  }, 1000);

  // console diagnosis + tests: __ttc.scan(); __ttc.toggle(id); __ttc.markdown()
  globalThis.__ttc = {
    version: VERSION,
    store: state.store,
    scan,
    toggle: act(state.toggle),
    range: act(state.replaceRange),
    addRange: act(state.addRange),
    clear: clearSelection,
    select: act(state.setSelection),
    copySelection,
    clampPos,
    prefs,
    archive,
    captureConversation,
    isExpanded: view.isExpanded,
    markdown: () => output.buildMarkdown(state.selectionRecords()),
    json: () => output.buildJson(state.selectionRecords()),
    exportMarkdown: (savedPairs) => output.buildMarkdown(state.selectionRecords(), output.fileImageRef(new Map(savedPairs))),
  };
})();
