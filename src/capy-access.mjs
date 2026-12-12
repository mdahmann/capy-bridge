// Project policy is selected by the owner-approved connection, never by a tool argument.
// These checks supplement the upstream principal's project permissions. Unknown resource
// shapes and organization-wide surfaces fail closed for a project-limited identity.
import { capy } from './capy.mjs';
import { projectAllowed } from './identities.mjs';

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,190}$/;
export class ProjectAccessError extends Error {
  constructor(reason = 'project_not_permitted') { super(reason); this.reason = reason; }
}
const refuse = reason => { throw new ProjectAccessError(reason); };
const validId = id => typeof id === 'string' && ID.test(id);
export const restrictedIdentity = env => Array.isArray(env.CAPY_PROJECT_IDS);
export function requireProject(env, project) {
  if (!validId(project) || !projectAllowed(env, project)) refuse();
  return project;
}

export async function resolveWorkResource(env, value) {
  if (!value || !['thread', 'issue'].includes(value.kind) || !validId(value.id)) refuse('invalid_work_resource');
  const row = await capy(env, `/${value.kind === 'thread' ? 'threads' : 'issues'}/${value.id}`);
  if (!row || !validId(row.id)) refuse('unverifiable_work_resource');
  const project = requireProject(env, row.projectId);
  if (value.kind === 'thread' && row.id !== value.id) refuse('unverifiable_work_resource');
  if (value.kind === 'issue' && (!validId(row.code) || (value.id !== row.code && value.id !== row.id))) refuse('unverifiable_work_resource');
  return { kind: value.kind, id: row.id, ref: value.kind === 'issue' ? row.code : row.id, project_id: project };
}

// There is no trustworthy project boundary on these public operations, including the
// untyped thread/PR refs used by issues.link/unlink. They remain available to an all-project
// principal; a restricted identity gets only surfaces that can be checked.
const UNSCOPED = new Set(['docks.list', 'folders.list', 'folders.threads', 'folders.file', 'folders.unfile',
  'users.list', 'reviews.round', 'reviews.pull', 'reviews.updateFindingStatuses',
  'tasks.get', 'tasks.messages', 'subagents.get', 'subagents.messages', 'captains.digest',
  'issues.labels', 'issues.states', 'issues.prefix', 'issues.createLabel', 'issues.updateLabel', 'issues.deleteLabel',
  'issues.link', 'issues.unlink']);
export const projectOperationOffered = (env, operation) => !restrictedIdentity(env) || !UNSCOPED.has(operation);

// Returns only server-resolved resources. For writes these become the ownership fence keys.
export async function authorizeCapyOperation(env, operation, input) {
  const args = structuredClone(input), resources = [];
  if (!projectOperationOffered(env, operation)) refuse('operation_not_project_scoped');
  const restricted = restrictedIdentity(env);
  if (args.projectId != null) requireProject(env, args.projectId);
  if (restricted && operation === 'issues.list') {
    if (args.projectIds != null && (!Array.isArray(args.projectIds) || args.projectIds.some(id => !projectAllowed(env, id)))) refuse();
    if (!args.projectId && !args.projectIds?.length) args.projectIds = [...env.CAPY_PROJECT_IDS];
  }
  const threadIds = args.threadId ? [args.threadId] : Array.isArray(args.threadIds) ? args.threadIds : [];
  // A thread assignee is a reference to work in some project. It is checked but is not a fence key.
  const assignedThreads = restricted ? threadAssignees(args.assignees) : [];
  if (threadIds.length + assignedThreads.length > 20) refuse('work_resource_limit');
  for (const id of new Set(threadIds)) resources.push(await resolveWorkResource(env, { kind: 'thread', id }));
  for (const id of new Set(assignedThreads)) await resolveWorkResource(env, { kind: 'thread', id });
  // A file id names no project, so a restricted identity cannot prove an attachment is its own.
  if (restricted && args.files != null && (!Array.isArray(args.files) || args.files.length)) refuse('files_not_project_scoped');
  for (const id of new Set([args.code, args.parent, args.issue].filter(value => value != null))) {
    resources.push(await resolveWorkResource(env, { kind: 'issue', id }));
  }
  const creatingCrew = operation === 'threads.create' && Object.hasOwn(args, 'captainId');
  if (creatingCrew || (args.captainId && restricted)) {
    if (!validId(args.captainId)) refuse('invalid_resource_id');
    const captain = await capy(env, '/captains/' + args.captainId).catch(() => refuse('unverifiable_work_resource'));
    // A new crew thread inherits the Captain's visibility. The key might be allowed in
    // both projects, so an allowlist check alone cannot establish the intended destination.
    if (creatingCrew && captain?.id !== args.captainId) refuse('unverifiable_work_resource');
    const project = requireProject(env, captain?.projectId);
    if (creatingCrew && project !== args.projectId) refuse();
  }
  if (args.automationId && restricted) {
    if (!validId(args.automationId)) refuse('invalid_resource_id');
    const automation = await capy(env, '/automations/' + args.automationId);
    requireProject(env, automation.projectId);
  }
  return { args, resources: [...new Map(resources.map(r => [r.kind + ':' + r.id, r])).values()] };
}

function threadAssignees(assignees) {
  if (assignees == null) return [];
  if (!Array.isArray(assignees) || !assignees.every(record)) refuse('invalid_work_resource');
  return assignees.filter(value => value.kind !== 'user').map(value => value.kind === 'thread' ? value.id : refuse('invalid_work_resource'));
}

export async function filterCapyResult(env, operation, result) {
  if (!restrictedIdentity(env) || result.isError) return result;
  const data = result.structuredContent, verified = verifier(env), withheld = new Set();
  const named = value => withheld.size ? { ...value, bridge_withheld: [...withheld] } : value;
  if (['projects.list', 'threads.list', 'issues.list', 'captains.list', 'captains.crew'].includes(operation)) {
    if (!data || !Array.isArray(data.items)) refuse('unverifiable_project_response');
    let items = data.items.filter(row => row && projectAllowed(env, operation === 'projects.list' ? row.id : row.projectId));
    if (operation === 'issues.list') items = await issueRows(items, verified, withheld);
    // Preserve upstream pagination. A filtered page may be empty before the last page.
    return shaped(named({ ...data, items }));
  }
  if (operation === 'issues.relations') {
    if (!data || !Array.isArray(data.items)) refuse('unverifiable_project_response');
    // The upstream total counts relations this profile may not see, so it is not forwarded.
    const items = [];
    for (const row of data.items.filter(row => visibleIssue(env, row?.issue))) items.push({ ...row, issue: await issueRow(row.issue, verified, withheld) });
    return shaped(named({ items }));
  }
  if (operation === 'issues.timeline') {
    if (!data || !Array.isArray(data.items)) refuse('unverifiable_project_response');
    const items = [];
    let hidden = 0;
    for (const event of data.items) {
      const kept = await timelineEvent(event, verified);
      if (kept) items.push(kept); else hidden += 1;
    }
    return shaped(hidden ? { ...data, items, bridge_withheld_events: hidden } : { ...data, items });
  }
  if (operation === 'issues.comments') {
    if (!data || !Array.isArray(data.items)) refuse('unverifiable_project_response');
    const items = [];
    for (const item of data.items) items.push(await comment(item, verified, withheld));
    return shaped(named({ ...data, items }));
  }
  if (operation === 'issues.comment') return record(data) ? shaped(named(await comment(data, verified, withheld))) : result;
  if (ISSUE_DETAIL.has(operation)) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) refuse('unverifiable_project_response');
    requireProject(env, data.projectId);
    return shaped(named(await issueDetail(env, data, verified, withheld)));
  }
  if (data && Object.hasOwn(data, 'projectId')) requireProject(env, data.projectId);
  return result;
}

const ISSUE_DETAIL = new Set(['issues.get', 'issues.create', 'issues.update', 'issues.relate', 'issues.unrelate', 'issues.link', 'issues.unlink']);
const LOOKUPS = 20, LOOKUP_MS = 5000;
const shaped = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const visibleIssue = (env, issue) => record(issue) && validId(issue.projectId) && projectAllowed(env, issue.projectId);

// A reference to another issue or thread names no project. It is kept only after this profile's
// own key reads that resource and its project is permitted. Each answer may spend a fixed number
// of such reads within a fixed total time; a reference past either, or one that cannot be read,
// is withheld. Reads run one at a time and none starts after or runs past the deadline.
function verifier(env) {
  const known = new Map(), deadline = Date.now() + LOOKUP_MS;
  let left = LOOKUPS;
  return async (kind, id) => {
    if (!validId(id)) return false;
    const key = kind + ':' + id;
    if (known.has(key)) return known.get(key);
    if (left <= 0 || Date.now() >= deadline) return false;
    left -= 1;
    let allowed = false;
    try {
      const row = await capy(env, `/${kind === 'thread' ? 'threads' : 'issues'}/${id}`, {}, deadline);
      allowed = record(row) && validId(row.projectId) && projectAllowed(env, row.projectId) &&
        (kind === 'thread' ? row.id === id : row.id === id || row.code === id);
    } catch { /* unreadable is unverified */ }
    known.set(key, allowed);
    return allowed;
  };
}

// Counts on an issue row are totals over sub-issues and blockers that may sit in other projects.
const AGGREGATES = ['subIssueCount', 'closedSubIssueCount', 'openBlockerCount'];
// A user actor is the issue's own provenance and is kept. A thread actor is a reference to a
// work resource: its id and code are kept only when that thread is verified in a permitted project.
async function actor(value, verified, mark) {
  if (!record(value) || value.kind === 'user') return value;
  if (value.kind === 'thread' && await verified('thread', value.id)) return value;
  mark();
  return { ...value, id: null, code: null };
}
async function actors(values, verified, mark) {
  if (!Array.isArray(values)) return values;
  const kept = [];
  for (const value of values) kept.push(await actor(value, verified, mark));
  return kept;
}
async function issueActors(row, verified, withheld) {
  if ('assignees' in row) row.assignees = await actors(row.assignees, verified, () => withheld.add('assignees'));
  if ('creator' in row) row.creator = await actor(row.creator, verified, () => withheld.add('creator'));
}
async function comment(value, verified, withheld) {
  return record(value) && 'author' in value ? { ...value, author: await actor(value.author, verified, () => withheld.add('author')) } : value;
}

async function issueRow(issue, verified, withheld) {
  const row = { ...issue };
  await issueActors(row, verified, withheld);
  for (const field of AGGREGATES) if (field in row) { delete row[field]; withheld.add(field); }
  if (row.parentId != null && !await verified('issue', row.parentId)) { row.parentId = null; withheld.add('parentId'); }
  return row;
}
async function issueRows(issues, verified, withheld) {
  const rows = [];
  for (const issue of issues) rows.push(await issueRow(issue, verified, withheld));
  return rows;
}

// An issue in a permitted project can embed a parent, sub-issues, threads and pull requests from
// anywhere the upstream key can see. Nested issues carry their own project; threads are read
// back. A pull request belongs to no project, so it is withheld. What was withheld is named.
async function issueDetail(env, data, verified, withheld) {
  const detail = { ...data };
  await issueActors(detail, verified, withheld);
  if ('openBlockerCount' in detail) { delete detail.openBlockerCount; withheld.add('openBlockerCount'); }
  if (data.parent != null) {
    if (visibleIssue(env, data.parent)) detail.parent = await issueRow(data.parent, verified, withheld);
    else { detail.parent = null; detail.parentId = null; withheld.add('parent'); }
  } else if (data.parentId != null && !await verified('issue', data.parentId)) { detail.parentId = null; withheld.add('parentId'); }
  if (data.subIssues != null) {
    if (!Array.isArray(data.subIssues)) refuse('unverifiable_project_response');
    const visible = data.subIssues.filter(issue => visibleIssue(env, issue));
    if (visible.length !== data.subIssues.length) withheld.add('subIssues');
    detail.subIssueCount = visible.length;
    detail.closedSubIssueCount = visible.filter(issue => issue.closedAt != null).length;
    detail.subIssues = await issueRows(visible, verified, withheld);
  } else for (const field of ['subIssueCount', 'closedSubIssueCount']) if (field in detail) { delete detail[field]; withheld.add(field); }
  if (data.threads != null) {
    if (!Array.isArray(data.threads)) refuse('unverifiable_project_response');
    detail.threads = [];
    for (const thread of data.threads) if (record(thread) && await verified('thread', thread.id)) detail.threads.push(thread);
    if (detail.threads.length !== data.threads.length) withheld.add('threads');
  }
  if (data.pullRequests != null) {
    if (!Array.isArray(data.pullRequests)) refuse('unverifiable_project_response');
    if (data.pullRequests.length) withheld.add('pullRequests');
    detail.pullRequests = [];
  }
  return detail;
}

// Timeline text about the permitted issue itself (titles, state names, actors) is its own and
// is kept. Structured references to another issue, thread or pull request are kept only when
// verified. An event that happened on a sub-issue outside the permitted projects is dropped.
const OWN_VALUE = new Set(['status_changed', 'priority_changed', 'title_changed', 'visibility_changed', 'state_changed']);
async function timelineEvent(event, verified) {
  if (!record(event)) return null;
  if (event.issueCode != null && !await verified('issue', event.issueCode)) return null;
  const kept = { ...event }, withheld = [];
  const drop = field => { if (field in kept) { delete kept[field]; withheld.push(field); } };
  const mark = field => () => { if (!withheld.includes(field)) withheld.push(field); };
  if ('actor' in kept) kept.actor = await actor(kept.actor, verified, mark('actor'));
  for (const field of ['added', 'removed']) if (field in kept) kept[field] = await actors(kept[field], verified, mark(field));
  if (kept.issue != null && !await verified('issue', kept.issue)) drop('issue');
  if (kept.thread != null && !(record(kept.thread) && await verified('thread', kept.thread.id))) drop('thread');
  if (kept.pullRequest != null) drop('pullRequest');
  if (!OWN_VALUE.has(kept.kind)) for (const field of ['from', 'to']) {
    if (kept[field] != null && !(kept.kind === 'parent_set' && await verified('issue', kept[field]))) drop(field);
  }
  return withheld.length ? { ...kept, bridge_withheld: withheld } : kept;
}
