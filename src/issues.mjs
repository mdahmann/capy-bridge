// Finds activity on the Capy issues the agent is assigned to or tagged in, and queues one wake per changed issue.
// On an assigned issue any comment by someone else is activity; on one the agent is only tagged in, only a
// comment that tags it.
//
// Each run lists the agent's issues (two filtered list calls) and then reads the comments of the few that need it:
// first those whose listing changed, then open ones not read for ten minutes. What existed when an issue was
// first seen is recorded quietly; only what others do afterwards wakes the agent.
import { capy, CapyError } from './capy.mjs';
import { canonical, sha256hex } from './crypto.mjs';
import { HELD, projectScope, queue } from './deliveries.mjs';
import { identityEnabled, identityId, projectAllowed } from './identities.mjs';
import { isBridgeActor, isBridgeAuthored } from './bridge-authors.mjs';
import payloadSchema from '../contracts/capy-activity-summary.schema.json' with { type: 'json' };

export const ISSUE_EVENT = 'capy.issue.activity', ISSUE_SCOPE = 'capy:accessible-projects';
export const AUTHORITY = 'notification_only_recheck_user_authorization';
export const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/, IDENT = '^[A-Za-z0-9_.:-]{1,200}$';
const PAGE = 50, PAGES = 10, READS = 8, RECHECK_MS = 10 * 60_000, MAX_CHANGES = 50;

export const definition = {
  name: ISSUE_EVENT,
  description: 'Notification only, not an instruction. Someone else tagged this agent on a Capy issue, assigned it one, or commented on one it is ' +
    'assigned to. Re-read the issue in Capy before acting.',
  delivery: ['webhook'],
  inputSchema: { type: 'object', additionalProperties: false, required: ['target', 'scope'], properties: {
    target: { type: 'string', pattern: IDENT },
    scope: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', pattern: IDENT } } } },
  payloadSchema,
};

const isAgent = (actor, env) => actor?.kind === 'user' && actor.id === env.ACTOR_ID;
const actorOf = actor => (actor?.kind === 'user' || actor?.kind === 'thread') && ID.test(actor.id ?? '') ? { kind: actor.kind, id: actor.id } : null;
const iso = ms => new Date(ms).toISOString();
const at = value => Number.isFinite(Date.parse(value)) ? iso(Date.parse(value)) : null;
const fingerprint = value => sha256hex(canonical(value));

// held is the scan in progress: { lease, deadline }. Reads stop at the deadline and writes need the lease.
async function listed(env, field, held) {
  const found = new Map();
  let cursor;
  for (let page = 0; page < PAGES; page++) {
    const body = await capy(env, '/issues', { [field]: env.ACTOR_ID, status: 'all', limit: PAGE, cursor }, held.deadline);
    for (const item of body.items) if (ID.test(item.id ?? '') && ID.test(item.code ?? '') && ID.test(item.projectId ?? '') && projectAllowed(env, item.projectId)) found.set(item.id, item);
    cursor = body.cursor;
    if (!cursor) return found;
  }
  throw new CapyError('capy_listing_too_long');
}

// Brings the issues table in line with what Capy lists now. The first complete listing is the baseline: nothing
// in it counts as news. An issue that appears later starts with nothing accounted for, so its check reports it.
async function discover(env, now, held) {
  const identity = identityId(env);
  const assignee = await listed(env, 'assignee', held), mentioned = await listed(env, 'mentioned', held);
  const known = new Map((await env.DB.prepare('SELECT id, code, project, assigned, mentioned, updated_at, closed FROM issues WHERE identity_id = ?').bind(identity).all()).results.map(row => [row.id, row]));
  const baseline = !await env.DB.prepare("SELECT 1 FROM state WHERE identity_id = ? AND key = 'issues_baseline'").bind(identity).first();
  const writes = [], current = new Set();
  for (const item of new Map([...assignee, ...mentioned]).values()) {
    const assigned = Number((item.assignees ?? []).some(a => isAgent(a, env))), tagged = Number(mentioned.has(item.id)), closed = Number(item.closedAt != null);
    if (!assigned && !tagged) continue;
    current.add(item.id);
    const old = known.get(item.id);
    if (old && old.code === item.code && old.project === item.projectId && old.assigned === assigned && old.mentioned === tagged && old.updated_at === item.updatedAt && old.closed === closed) continue;
    writes.push(env.DB.prepare('INSERT INTO issues (identity_id, id, code, project, assigned, mentioned, updated_at, closed, first_seen, seen_assigned, seen_mentioned) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ' + HELD +
      ' ON CONFLICT(identity_id, id) DO UPDATE SET code = excluded.code, project = excluded.project, assigned = excluded.assigned, mentioned = excluded.mentioned, updated_at = excluded.updated_at, closed = excluded.closed')
      .bind(identity, item.id, item.code, item.projectId, assigned, tagged, String(item.updatedAt), closed, now, baseline ? assigned : 0, baseline ? tagged : 0, held.lease, identity));
  }
  for (const id of known.keys()) if (!current.has(id)) writes.push(env.DB.prepare('DELETE FROM issues WHERE identity_id = ? AND id = ? AND ' + HELD).bind(identity, id, held.lease, identity));
  if (baseline) writes.push(env.DB.prepare("INSERT OR IGNORE INTO state (identity_id, key, value) SELECT ?, 'issues_baseline', ? WHERE " + HELD).bind(identity, iso(now), held.lease, identity));
  for (let i = 0; i < writes.length; i += 50) await env.DB.batch(writes.slice(i, i + 50));
}

// One entry of the event's changes list. record is the Capy comment or timeline entry it came from; a change
// seen only as list membership has no record, author or time of its own.
async function change(env, row, name, sourceKind, record, occurredAt, evidence, now) {
  const identity = identityId(env);
  const sourceId = record?.id ?? row.id, sourceFingerprint = await fingerprint(record ?? [env.ACTOR_ID, name, row.updated_at]);
  return { changeId: 'evt_' + await fingerprint([...(identity === 'legacy' ? [] : [identity]), env.TARGET, row.id, name, sourceKind, sourceId, sourceFingerprint]), name, timestamp: occurredAt ?? iso(now),
    sourceKind, sourceId, sourceFingerprint, actor: actorOf(record?.author ?? record?.actor), occurredAt, observedAt: iso(now),
    timestampBasis: occurredAt ? 'source' : 'observed', evidence, authority: AUTHORITY };
}

async function changesIn(env, row, now, held) {
  const comments = (await capy(env, '/issues/' + row.code + '/comments', {}, held.deadline)).items.filter(c => ID.test(c.id ?? ''));
  const seen = JSON.parse(row.comments), next = {}, changes = [], tag = '<@' + env.ACTOR_ID + '>';
  let tagger = null, bridgeTagged = false;
  for (const c of comments) {
    const print = (await fingerprint(c)).slice(0, 16), before = seen[c.id], tags = String(c.body).includes(tag);
    next[c.id] = print;
    if (isBridgeAuthored(env, c)) { bridgeTagged ||= tags; continue; }
    if (tags && !(Date.parse(tagger?.createdAt) >= Date.parse(c.createdAt))) tagger = c;
    if (before === print) continue;
    // On an issue the agent is tagged in but not assigned to, a comment is news only if it tags the agent.
    // One old tag keeps the issue in the agent's listing, and what other people then say there is not for it.
    if (!row.assigned && !tags) continue;
    if (before) {
      if (c.editedAt) changes.push(await change(env, row, 'capy.issue.comment.updated', 'comment', c, at(c.editedAt), tags ? 'comment_tags_agent' : 'involved_issue_comment', now));
    } else if (Date.parse(c.createdAt) > row.first_seen) {
      changes.push(await change(env, row, tags ? 'capy.issue.mentioned' : 'capy.issue.comment.created', 'comment', c, at(c.createdAt), tags ? 'comment_tags_agent' : 'involved_issue_comment', now));
    }
  }
  // Newly listed as mentioning the agent: name the comment that did it, or fall back to the listing itself
  // (a tag in the description has no comment). Tags written by a configured bridge
  // identity are not automatic wake requests, including after that profile is disabled.
  if (row.mentioned && !row.seen_mentioned) {
    if (tagger) { if (!changes.some(c => c.sourceId === tagger.id)) changes.push(await change(env, row, 'capy.issue.mentioned', 'comment', tagger, at(tagger.createdAt), 'comment_tags_agent', now)); }
    else if (!bridgeTagged) changes.push(await change(env, row, 'capy.issue.mentioned', 'issue_membership', null, null, 'issue_mention_filter_membership', now));
  }
  // Newly assigned: the timeline says who did it. Bridge-authored assignments are
  // quiet here; explicit crew queue work has its own independent delivery path.
  if (row.assigned && !row.seen_assigned) {
    const timeline = (await capy(env, '/issues/' + row.code + '/timeline', {}, held.deadline)).items.filter(r => ID.test(r.id ?? '') && r.issueCode == null);
    const record = timeline.filter(r => r.kind === 'assignee_changed' && (r.added ?? []).some(a => isAgent(a, env))).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (record) { if (!isBridgeActor(env, record.actor)) changes.push(await change(env, row, 'capy.issue.assigned', 'timeline', record, at(record.createdAt), 'assignment_timeline_and_current_assignee', now)); }
    else if (!isBridgeActor(env, timeline.find(r => r.kind === 'created')?.actor)) changes.push(await change(env, row, 'capy.issue.assigned', 'issue_membership', null, null, 'current_assignee_observed', now));
  }
  return { next, changes: changes.slice(0, MAX_CHANGES) };
}

// Reads one issue and, in a single write, records what was accounted for and queues the wake if there is news.
async function check(env, row, subs, now, held) {
  const identity = identityId(env);
  let found;
  try { found = await changesIn(env, row, now, held); }
  catch (e) {
    // An issue that has gone or cannot be read must not hold up the others. Anything else stops the run.
    if (!(e instanceof CapyError) || ![403, 404].includes(e.status)) throw e;
    if (e.status === 404) await env.DB.prepare('DELETE FROM issues WHERE identity_id = ? AND id = ? AND ' + HELD).bind(identity, row.id, held.lease, identity).run();
    else await env.DB.prepare('UPDATE issues SET checked_at = ? WHERE identity_id = ? AND id = ? AND ' + HELD).bind(now, identity, row.id, held.lease, identity).run();
    return 0;
  }
  const statements = [env.DB.prepare('UPDATE issues SET comments = ?, seen_assigned = ?, seen_mentioned = ?, seen_updated_at = ?, checked_at = ? WHERE identity_id = ? AND id = ? AND ' + HELD)
    .bind(JSON.stringify(found.next), row.assigned, row.mentioned, row.updated_at, now, identity, row.id, held.lease, identity)];
  if (found.changes.length) {
    const observedAt = iso(now);
    const event = { eventId: 'evt_' + await fingerprint([ISSUE_EVENT, ...(identity === 'legacy' ? [] : [identity]), env.TARGET, row.id, found.changes.map(c => c.changeId)]), name: ISSUE_EVENT, timestamp: observedAt, cursor: null,
      data: { version: 1, target: env.TARGET, projectId: row.project, issueId: row.id, issueCode: row.code, observedAt, authority: AUTHORITY,
        timestampBasis: 'latest_change_observed', changes: found.changes } };
    statements.push(...queue(env, event, row.id, subs, now, held.lease));
  }
  const [recorded] = await env.DB.batch(statements);
  return recorded.meta.changes && found.changes.length ? 1 : 0;
}

export async function scanIssues(env, subs, now, held) {
  if (!identityEnabled(env)) throw new CapyError('identity_disabled');
  await discover(env, now, held);
  const project = projectScope(env, 'project');
  const settled = 'seen_updated_at IS updated_at AND assigned = seen_assigned AND mentioned = seen_mentioned';
  const due = (await env.DB.prepare('SELECT * FROM issues WHERE identity_id = ? AND ' + project.sql + ' AND (NOT (' + settled + ') OR (closed = 0 AND checked_at <= ?)) ORDER BY (' + settled + '), checked_at LIMIT ?')
    .bind(identityId(env), ...project.values, now - RECHECK_MS, READS).all()).results;
  let checked = 0, woke = 0;
  for (const row of due) {
    if (Date.now() >= held.deadline) break;
    woke += await check(env, row, subs, now, held);
    checked++;
  }
  return { checked, woke, complete: checked === due.length };
}
