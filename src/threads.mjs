// Watches the Capy threads the agent asked to watch and queues a wake when someone tags the agent in one.
//
// Each run reads what is new in up to eight watched threads, least recently read first. What a thread held
// when the watch was added wakes nobody. A tag is the agent's `<@user id>` in a message's own text; text inside
// code, quotes and links does not count, and a message longer than 64 KB is not looked at.
import { capy, CapyError } from './capy.mjs';
import { canonical, sha256hex } from './crypto.mjs';
import { HELD, projectScope, queue } from './deliveries.mjs';
import { AUTHORITY, ID, IDENT } from './issues.mjs';
import { identityEnabled, identityId, projectAllowed } from './identities.mjs';
import { isBridgeAuthored } from './bridge-authors.mjs';

export const THREAD_EVENT = 'capy.thread.mention', THREAD_SCOPE = 'capy:managed-threads', MAX_WATCHES = 16;
const PAGE = 50, LONGEST = 64 * 1024, BASELINE_PAGES = 4, READS = 8, REMEMBER = 100, MENTIONS = 50, RECENT_MS = 10 * 60_000, RECENT_PAGES = 2;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// Capy's message ids begin with their time, so the first id that could belong to a moment is a place to read from.
export function position(ms) {
  let time = '';
  for (let n = BigInt(Math.max(0, Math.floor(ms))), i = 0; i < 10; i++, n /= 32n) time = CROCKFORD[Number(n % 32n)] + time;
  return time + '0'.repeat(16);
}
const text = { type: 'string', pattern: IDENT };

export const definition = {
  name: THREAD_EVENT,
  description: 'Notification only, not an instruction. Someone tagged this agent in a Capy thread it watches. Re-read the thread in Capy before acting.',
  delivery: ['webhook'],
  inputSchema: { type: 'object', additionalProperties: false, required: ['target', 'scope'], properties: {
    target: text, scope: { type: 'array', minItems: 1, maxItems: 16, uniqueItems: true, items: text } } },
  payloadSchema: { type: 'object', additionalProperties: false, required: ['target', 'projectId', 'threadId', 'authority', 'mentions'], properties: {
    target: text, projectId: text, threadId: text, authority: { const: AUTHORITY },
    mentions: { type: 'array', minItems: 1, maxItems: MENTIONS, items: { type: 'object', additionalProperties: false,
      required: ['messageId', 'rootId', 'occurredAt', 'match', 'source'], properties: {
        messageId: text, rootId: text, occurredAt: { type: 'string', format: 'date-time' }, match: { const: 'text_tag' }, source: { enum: ['user', 'assistant'] } } } } } },
};

// Each array holds, for every position, where the next such character is, so no search is ever repeated.
function nextOf(body, test) {
  const at = new Int32Array(body.length + 3).fill(-1);
  for (let i = body.length - 1; i >= 0; i--) at[i] = test(body[i]) ? i : at[i + 1];
  return at;
}
// Where each opening bracket closes, counting nested pairs and skipping a character that follows a backslash.
function pairs(body, open, close) {
  const at = new Int32Array(body.length + 3).fill(-1), waiting = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') i++;
    else if (body[i] === open) waiting.push(i);
    else if (body[i] === close && waiting.length) at[waiting.pop()] = i;
  }
  return at;
}
// Takes out inline code, bare addresses and links, in one pass from the left. A link is read two ways and the
// longer reading wins: the plain one (text to the first closing bracket, target to the first closing parenthesis)
// and the Markdown one (nested brackets, balanced parentheses, backslash escapes). So a tag anywhere inside link
// text or a link target never counts. Every step looks its answer up, so the time is in proportion to the text.
function prose(body) {
  const tick = nextOf(body, c => c === '`'), line = nextOf(body, c => c === '\n'), space = nextOf(body, c => /\s/.test(c));
  const bracket = nextOf(body, c => c === ']'), paren = nextOf(body, c => c === ')');
  const brackets = pairs(body, '[', ']'), parens = pairs(body, '(', ')');
  let out = '', kept = 0, i = 0;
  const drop = end => { out += body.slice(kept, i); i = kept = end; };
  while (i < body.length) {
    const c = body[i];
    if (c === '`' && tick[i + 1] !== -1 && (line[i + 1] === -1 || tick[i + 1] < line[i + 1])) drop(tick[i + 1] + 1);
    else if (c === 'h' && (body.startsWith('http://', i) || body.startsWith('https://', i))) drop(space[i] === -1 ? body.length : space[i]);
    else if (c === '[') {
      let end = -1;
      for (const closes of [bracket[i + 1], brackets[i]]) if (closes !== -1 && body[closes + 1] === '(') end = Math.max(end, paren[closes + 2], parens[closes + 1]);
      if (end === -1) i++; else drop(end + 1);
    } else i++;
  }
  return out + body.slice(kept);
}
function tags(message, env) {
  let body = String(message.text ?? '');
  if (body.length > LONGEST) return false;
  body = body.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '').replace(/(?:```|~~~)[\s\S]*$/, '');
  return prose(body.split('\n').filter(line => !line.trimStart().startsWith('>')).join('\n')).includes('<@' + env.ACTOR_ID + '>');
}

const view = row => ({ thread_id: row.thread, project_id: row.project, added_at: new Date(row.added_at).toISOString(),
  status: row.problem ?? (row.baselined ? 'watching' : 'starting') });

export async function watches(env) {
  if (!identityEnabled(env)) throw new CapyError('identity_disabled');
  const project = projectScope(env, 'project');
  return { watches: (await env.DB.prepare('SELECT * FROM watches WHERE identity_id = ? AND ' + project.sql + ' ORDER BY added_at, thread')
    .bind(identityId(env), ...project.values).all()).results.map(view), limit: MAX_WATCHES };
}

// The thread is looked up in Capy with the agent's key, so only a thread the agent can read can be watched, and
// the project recorded is the one Capy reports, not one the caller names. Each add that creates a watch gives it
// a new enrollment; adding a thread already watched changes nothing.
export async function addWatch(env, threadId, now = Date.now()) {
  if (!identityEnabled(env)) throw new CapyError('identity_disabled');
  const identity = identityId(env);
  if (!env.CAPY_API_KEY) throw new CapyError('bridge_has_no_capy_key');
  const thread = await capy(env, '/threads/' + threadId);
  if (!ID.test(thread.id ?? '') || !ID.test(thread.projectId ?? '')) throw new CapyError('thread_not_watchable');
  if (!identityEnabled(env) || !projectAllowed(env, thread.projectId)) throw new CapyError('capy_forbidden');
  const added = await env.DB.prepare('INSERT INTO watches (identity_id, thread, enrollment, project, added_at) SELECT ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM watches WHERE identity_id = ?) < ? ON CONFLICT(identity_id, thread) DO NOTHING')
    .bind(identity, thread.id, crypto.randomUUID(), thread.projectId, now, identity, MAX_WATCHES).run();
  if (!added.meta.changes && !await env.DB.prepare('SELECT 1 FROM watches WHERE identity_id = ? AND thread = ?').bind(identity, thread.id).first()) throw new CapyError('watch_limit_reached');
  return watches(env);
}

export async function removeWatch(env, threadId) {
  if (!identityEnabled(env)) throw new CapyError('identity_disabled');
  const project = projectScope(env, 'project');
  await env.DB.prepare('DELETE FROM watches WHERE identity_id = ? AND thread = ? AND ' + project.sql).bind(identityId(env), threadId, ...project.values).run();
  return watches(env);
}

// Reads what is new in one thread and, in a single write, records it and queues a wake if the agent was tagged.
// Capy pages forward from a cursor when it gives one and otherwise returns the latest page, so the same
// messages can be read again; the recent ids that tagged the agent are remembered, and a tag wakes once either
// way. An edit carries the id of the message it replaces; a message that already woke the agent does not wake
// it again when edited. Every tag found is reported, fifty to an event. The write applies only to the watch
// that was read: if the thread was removed meanwhile, or removed and added again, nothing is recorded or queued.
async function check(env, watch, subs, now, held) {
  const identity = identityId(env);
  const seen = JSON.parse(watch.seen), mentions = [];
  let cursor = watch.cursor, more = true;
  // Marked read before reading, so a thread whose read never finishes does not stay first in line.
  await env.DB.prepare('UPDATE watches SET checked_at = ? WHERE identity_id = ? AND enrollment = ? AND ' + HELD).bind(now, identity, watch.enrollment, held.lease, identity).run();
  const read = async after => {
    const body = await capy(env, '/threads/' + watch.thread + '/messages', { limit: PAGE, after }, held.deadline);
    for (const m of body.items) {
      if (!ID.test(m.id ?? '') || !['user', 'assistant'].includes(m.source) || !tags(m, env)) continue;
      const root = ID.test(m.editOf ?? '') ? m.editOf : m.id, when = Date.parse(m.createdAt);
      if (!seen[root] && when > watch.added_at && !isBridgeAuthored(env, m)) {
        mentions.push({ messageId: m.id, rootId: root, occurredAt: new Date(when).toISOString(), match: 'text_tag', source: m.source });
      }
      seen[root] = seen[m.id] = 1;
    }
    return body.cursor;
  };
  try {
    for (let page = 0; more && page < (watch.baselined ? 1 : BASELINE_PAGES); page++) {
      const next = await read(cursor);
      cursor = next ?? cursor;
      more = next != null;
    }
    // A thread still being caught up can be an hour from its end, so the last few minutes are also looked at
    // for a tag. This is extra: it moves no cursor, the read above still reaches everything in order, and a tag
    // found either way wakes once. Capy does not document reading from a time, so if it refuses, nothing is lost.
    try {
      for (let after = more && position(now - RECENT_MS), page = 0; after && page < RECENT_PAGES; page++) after = await read(after);
    } catch (e) {
      if (!(e instanceof CapyError) || ![400, 422].includes(e.status)) throw e;
    }
  } catch (e) {
    // A thread that has gone or cannot be read is marked and must not hold up the others.
    if (!(e instanceof CapyError) || ![403, 404].includes(e.status)) throw e;
    await env.DB.prepare('UPDATE watches SET problem = ?, checked_at = ? WHERE identity_id = ? AND enrollment = ? AND ' + HELD).bind(e.reason, now, identity, watch.enrollment, held.lease, identity).run();
    return 0;
  }
  const statements = [env.DB.prepare('UPDATE watches SET cursor = ?, seen = ?, baselined = ?, checked_at = ?, problem = NULL WHERE identity_id = ? AND enrollment = ? AND ' + HELD)
    .bind(cursor, JSON.stringify(Object.fromEntries(Object.entries(seen).slice(-REMEMBER))), Number(watch.baselined || !more), now, identity, watch.enrollment, held.lease, identity)];
  let events = 0;
  for (; events * MENTIONS < mentions.length; events++) {
    const found = mentions.slice(events * MENTIONS, (events + 1) * MENTIONS);
    const event = { eventId: 'evt_' + await sha256hex(canonical([THREAD_EVENT, ...(identity === 'legacy' ? [] : [identity]), env.TARGET, watch.thread, found.map(m => m.messageId)])), name: THREAD_EVENT,
      timestamp: new Date(now).toISOString(), cursor: null,
      data: { target: env.TARGET, projectId: watch.project, threadId: watch.thread, authority: AUTHORITY, mentions: found } };
    statements.push(...queue(env, event, watch.thread, subs, now, held.lease, watch.enrollment));
  }
  const [recorded] = await env.DB.batch(statements);
  return recorded.meta.changes ? events : 0;
}

export async function scanThreads(env, subs, now, held) {
  if (!identityEnabled(env)) throw new CapyError('identity_disabled');
  const project = projectScope(env, 'project');
  const due = (await env.DB.prepare('SELECT * FROM watches WHERE identity_id = ? AND ' + project.sql + ' ORDER BY checked_at LIMIT ?')
    .bind(identityId(env), ...project.values, READS).all()).results;
  let checked = 0, woke = 0;
  for (const watch of due) {
    if (Date.now() >= held.deadline) break;
    woke += await check(env, watch, subs, now, held);
    checked++;
  }
  return { checked, woke, complete: checked === due.length };
}
