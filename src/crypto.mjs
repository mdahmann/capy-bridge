const text = new TextEncoder();

export const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
export const unb64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
export const b64url = bytes => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const randomToken = (bytes = 32) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));
export const sha256 = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(value)));
export const sha256hex = async value => [...await sha256(value)].map(b => b.toString(16).padStart(2, '0')).join('');

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}

async function sealingKey(encoded) {
  const bytes = unb64(encoded);
  if (bytes.length !== 32) throw new Error('invalid_encryption_key');
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// The row id is bound in as associated data, so a sealed value cannot be moved to another row.
export async function seal(plain, encodedKey, id) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: text.encode(id) }, await sealingKey(encodedKey), text.encode(plain));
  return 'v1.' + b64(iv) + '.' + b64(sealed);
}

export async function open(value, encodedKey, id) {
  const [version, iv, sealed] = value.split('.');
  if (version !== 'v1') throw new Error('invalid_ciphertext');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: text.encode(id) }, await sealingKey(encodedKey), unb64(sealed));
  return new TextDecoder().decode(plain);
}

export function signingKey(secret) {
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) throw new Error('invalid_signing_secret');
  let key;
  try { key = unb64(secret.slice(6)); } catch { throw new Error('invalid_signing_secret'); }
  if (key.length < 24 || key.length > 64) throw new Error('invalid_signing_secret');
  return key;
}

// Standard Webhooks signature: HMAC-SHA256 over "id.seconds.body".
export async function signWebhook(secret, id, seconds, body) {
  const key = await crypto.subtle.importKey('raw', signingKey(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return 'v1,' + b64(await crypto.subtle.sign('HMAC', key, text.encode(id + '.' + seconds + '.' + body)));
}

// Reads a request body as text and refuses to hold more than `max` bytes; returns null when it is larger.
export async function boundedText(request, max, { fatal = false } = {}) {
  if (Number(request.headers.get('Content-Length') ?? 0) > max) return null;
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > max) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder('utf-8', { fatal }).decode(bytes);
}
