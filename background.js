// Authenticated image fetcher for direct filesystem exports.
'use strict';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const CHUNK = 0x8000; // String.fromCharCode arg-count limit
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

const toHex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function fetchImage({ url }) {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const mime = (res.headers.get('content-type') || '').split(';')[0].trim();
  const buffer = await res.arrayBuffer();
  if (buffer.byteLength > MAX_IMAGE_BYTES) throw new Error(`image too large (${buffer.byteLength} bytes)`);
  return {
    mime,
    bytes: buffer.byteLength,
    base64: toBase64(buffer),
    sha256: toHex(await crypto.subtle.digest('SHA-256', buffer)),
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handler = msg.type === 'ttc-fetch-image' ? fetchImage : null;
  if (!handler) return false;
  handler(msg).then(sendResponse, () => sendResponse(null));
  return true; // async response
});
