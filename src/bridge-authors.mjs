import { configuredBridgeActorIds } from './identities.mjs';

// Automatic wake suppression is based on Capy's structured author identity and the
// server-owned bridge registry. Display names, message prefixes, client keys and
// thread senders are not proof that a user message came from this bridge.
export const isBridgeActor = (env, actor) => actor?.kind === 'user'
  && configuredBridgeActorIds(env).includes(actor.id);

export function isBridgeAuthored(env, item) {
  const ids = [];
  if (item?.author != null) {
    if (item.author.kind !== 'user' || typeof item.author.id !== 'string' || !item.author.id) return false;
    ids.push(item.author.id);
  }
  // Older message responses can expose a top-level user/author ID. Accept those
  // only on user messages; user metadata on a native assistant reply is not its author.
  if (!ids.length && item?.source !== 'user') return false;
  for (const field of ['authorId', 'userId']) {
    if (item[field] == null) continue;
    if (typeof item[field] !== 'string' || !item[field]) return false;
    ids.push(item[field]);
  }
  // Missing or contradictory provenance remains eligible feedback. In particular,
  // a forged display prefix must never hide a human or native Capy response.
  return ids.length > 0 && ids.every(id => id === ids[0])
    && isBridgeActor(env, { kind: 'user', id: ids[0] });
}
