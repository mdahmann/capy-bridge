import test from 'node:test';
import assert from 'node:assert/strict';
import { environment } from './d1.mjs';
import { fakeCapy, rpc, SECRET, CALLBACK, tokens } from './helpers.mjs';
import { tick } from '../src/events.mjs';

for (const source of ['issues', 'threads']) {
  test(`a ${source} scan that runs out of time between records is incomplete and resumes`, async t => {
    const env = environment(), access = (await tokens(env)).body.access_token;
    const { capy } = fakeCapy(t);
    const event = source === 'issues' ? 'capy.issue.activity' : 'capy.thread.mention';
    const scope = source === 'issues' ? 'capy:accessible-projects' : 'capy:managed-threads';
    const subscribed = await rpc(env, access, 'events/subscribe', { name: event, arguments: { target: env.TARGET, scope: [scope] },
      delivery: { mode: 'webhook', url: CALLBACK, secret: SECRET } });
    assert.ok(subscribed.body.result.id);
    if (source === 'issues') {
      capy.issues = [1, 2].map(n => ({ id: 'issue_' + n, code: 'TST-' + n, number: n, projectId: 'project_test',
        title: 'Synthetic issue', assignees: [{ kind: 'user', id: env.ACTOR_ID }], createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z', closedAt: null }));
    } else {
      for (const id of ['jam_one', 'jam_two']) {
        capy.threads[id] = { projectId: 'project_test', messages: [] };
        assert.notEqual((await rpc(env, access, 'tools/call', { name: 'bridge_thread_watch_add', arguments: { thread_id: id } })).body.result.isError, true);
      }
    }
    const start = Date.now();
    let clock = start, stalled = false;
    t.mock.method(Date, 'now', () => clock);
    capy.fail = url => {
      if (!stalled && url.pathname.endsWith(source === 'issues' ? '/comments' : '/messages')) {
        stalled = true;
        clock += 41_000;
      }
      return null;
    };
    await tick(env, start);
    const state = key => env.DB.raw.prepare('SELECT value FROM state WHERE key = ?').get(key)?.value;
    const partial = JSON.parse(state('last_scan'));
    assert.equal(partial.result, 'scan_incomplete');
    assert.equal(partial.checked, 1);
    assert.equal(state('last_ok_scan'), undefined, 'an unfinished scan cannot refresh successful-scan health');
    clock = start + 60_000;
    await tick(env, clock);
    assert.equal(JSON.parse(state('last_scan')).result, 'ok');
    assert.equal(Number(state('last_ok_scan')), clock);
  });
}
