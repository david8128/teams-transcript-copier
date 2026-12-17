'use strict';
(() => {
  if (globalThis.__ttcLoaded) return;
  const TTC = globalThis.TTC;
  const { collapse } = TTC.util;

  const DB_NAME = 'teams-transcript-copier';
  const STORE_NAME = 'directory-handles';
  const ROOT_KEY = 'transcripts-root';
  const MANIFEST_NAME = '.sha256.json';
  const MAX_BASENAME = 80;
  const CHAT_ITEM_SEL = [
    '[data-tid*="chat-list-item" i]',
    '[data-tid*="channel-list-item" i]',
    '[data-tid*="conversation-list-item" i]',
    '[role="treeitem"]',
    'a[href*="/chat/"]',
    'a[href*="/channel/"]',
  ].join(',');

  const bytesToHex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const sha256Bytes = async (bytes) => bytesToHex(await crypto.subtle.digest('SHA-256', bytes));
  const sha256Text = (text) => sha256Bytes(new TextEncoder().encode(text));

  function normalizeBasename(value) {
    let name = collapse(String(value || ''))
      .normalize('NFKC')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
      .replace(/-+/g, '-')
      .replace(/[. ]+$/g, '')
      .slice(0, MAX_BASENAME)
      .replace(/[. ]+$/g, '');
    if (!name) name = 'teams-conversation';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
    return name;
  }

  function twoKeywordName(value) {
    const words = normalizeBasename(value)
      .toLocaleLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .slice(0, 2);
    while (words.length < 2) words.push(words.length ? 'chat' : 'teams');
    return words.join('-');
  }

  function uuidFromSha256(hash) {
    const bytes = [];
    for (let i = 0; i < 32; i += 2) bytes.push(parseInt(hash.slice(i, i + 2), 16));
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  function labelFor(item) {
    const labelled = item.getAttribute('aria-label') || item.getAttribute('title');
    if (labelled) return collapse(labelled);
    const named = item.querySelector('[aria-label], [title]');
    return collapse((named && (named.getAttribute('aria-label') || named.getAttribute('title'))) || item.textContent || '');
  }

  function conversationFromItem(item) {
    const link = item.matches('a[href]') ? item : item.querySelector('a[href]');
    const href = link && link.href ? link.href : '';
    const title = labelFor(item) || 'Teams conversation';
    return { title, key: href || `${location.origin}${location.pathname}#${title}` };
  }

  function currentConversation() {
    const titleNode = document.querySelector(
      '[data-tid="chat-title"], [data-tid="channel-header-title"], [data-tid="chat-header"] [title], main h1'
    );
    const rawTitle =
      (titleNode && (titleNode.getAttribute('title') || titleNode.getAttribute('aria-label') || titleNode.textContent)) ||
      document.title.replace(/\s*[|–-]\s*Microsoft Teams.*$/i, '');
    return {
      title: collapse(rawTitle || '') || 'Teams conversation',
      key: location.href,
    };
  }

  const findConversationItem = (target) => {
    const item = target && target.closest ? target.closest(CHAT_ITEM_SEL) : null;
    return item && !item.closest(TTC.config.MSG_SEL) ? item : null;
  };

  const request = (req) =>
    new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

  async function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function storedRoot() {
    const db = await openDb();
    try {
      return await request(db.transaction(STORE_NAME).objectStore(STORE_NAME).get(ROOT_KEY));
    } finally {
      db.close();
    }
  }

  async function storeRoot(handle) {
    const db = await openDb();
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      await request(tx.objectStore(STORE_NAME).put(handle, ROOT_KEY));
    } finally {
      db.close();
    }
  }

  async function writableRoot() {
    if (!globalThis.showDirectoryPicker) {
      throw new Error('This browser does not support direct folder access');
    }
    let handle = await storedRoot();
    if (handle) {
      const permission = await handle.queryPermission({ mode: 'readwrite' });
      if (permission !== 'granted' && (await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') {
        handle = null;
      }
    }
    if (!handle) {
      handle = await showDirectoryPicker({ id: ROOT_KEY, mode: 'readwrite', startIn: 'documents' });
      await storeRoot(handle);
    }
    return handle;
  }

  async function readJson(dir, name) {
    try {
      const handle = await dir.getFileHandle(name);
      return JSON.parse(await (await handle.getFile()).text());
    } catch {
      return null;
    }
  }

  async function fileHash(dir, name) {
    try {
      const handle = await dir.getFileHandle(name);
      return sha256Bytes(await (await handle.getFile()).arrayBuffer());
    } catch {
      return null;
    }
  }

  async function writeFile(dir, name, data) {
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(data);
    await writable.close();
  }

  const fromBase64 = (value) => {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };

  const fetchImage = (url) =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'ttc-fetch-image', url }, (result) =>
          resolve(chrome.runtime.lastError ? null : result)
        );
      } catch {
        resolve(null);
      }
    });

  const MIME_EXT = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
  };

  async function exportToRoot(root, recs, conversation = currentConversation()) {
    const folderHash = await sha256Text(conversation.key || conversation.title);
    const folderName = `${uuidFromSha256(folderHash)}--${twoKeywordName(conversation.title)}`;
    const dir = await root.getDirectoryHandle(folderName, { create: true });
    const previous = (await readJson(dir, MANIFEST_NAME)) || {};
    const previousByUrl = new Map((previous.images || []).map((image) => [image.url, image]));
    const urls = [...new Set(recs.flatMap((r) => r.images.map((image) => image.url).filter(Boolean)))];
    const saved = new Map();
    const images = [];
    let repaired = 0;
    let failed = 0;

    for (const url of urls) {
      const old = previousByUrl.get(url);
      if (old && old.filename && old.sha256 && (await fileHash(dir, old.filename)) === old.sha256) {
        saved.set(url, old.filename);
        images.push(old);
      }
    }

    let transcriptHash;
    const originalTranscriptHash = await fileHash(dir, 'transcript.md');
    let writtenTranscriptHash = originalTranscriptHash;
    async function updateTranscript() {
      const transcript = TTC.output.buildMarkdown(recs, TTC.output.fileImageRef(saved));
      transcriptHash = await sha256Text(transcript);
      if (writtenTranscriptHash !== transcriptHash) {
        await writeFile(dir, 'transcript.md', transcript);
        writtenTranscriptHash = transcriptHash;
      }
    }
    await updateTranscript();

    for (const url of urls) {
      if (saved.has(url)) continue;
      const fetched = await fetchImage(url);
      if (!fetched || !fetched.base64 || !fetched.sha256) {
        failed++;
        continue;
      }
      const ext = MIME_EXT[fetched.mime] || 'png';
      const filename = `img-${fetched.sha256}.${ext}`;
      if ((await fileHash(dir, filename)) !== fetched.sha256) {
        await writeFile(dir, filename, fromBase64(fetched.base64));
        repaired++;
      }
      const image = { url, filename, sha256: fetched.sha256, bytes: fetched.bytes };
      images.push(image);
      saved.set(url, filename);
      await updateTranscript();
    }

    images.sort((a, b) => a.filename.localeCompare(b.filename) || a.url.localeCompare(b.url));
    const transcriptChanged = originalTranscriptHash !== transcriptHash;

    const aggregate = [transcriptHash, ...images.map((image) => `${image.filename}:${image.sha256}`)].join('\n');
    const archiveHash = await sha256Text(aggregate);
    const manifestChanged =
      previous.sha256 !== archiveHash ||
      previous.chatKey !== conversation.key ||
      previous.chatTitle !== conversation.title ||
      repaired > 0;
    if (manifestChanged) {
      await writeFile(
        dir,
        MANIFEST_NAME,
        JSON.stringify(
          {
            version: 1,
            chatTitle: conversation.title,
            chatKey: conversation.key,
            sha256: archiveHash,
            transcript: { filename: 'transcript.md', sha256: transcriptHash },
            images,
          },
          null,
          2
        ) + '\n'
      );
    }

    return {
      root: root.name,
      folder: folderName,
      transcriptChanged,
      repaired,
      reused: images.length - repaired,
      failed,
    };
  }

  async function exportConversation(recs, conversation = currentConversation()) {
    return exportToRoot(await writableRoot(), recs, conversation);
  }

  TTC.archive = {
    CHAT_ITEM_SEL,
    normalizeBasename,
    twoKeywordName,
    uuidFromSha256,
    findConversationItem,
    conversationFromItem,
    currentConversation,
    exportToRoot,
    exportConversation,
  };
})();
