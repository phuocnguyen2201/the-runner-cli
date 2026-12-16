import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeSamePosting, similarPairs, similarity } from '../lib/tracker-merge.mjs';
import { mergeKeysInto, readStore, setItemEdit, markDistinct } from '../lib/items.mjs';
import { writeJsonAtomic } from '../lib/config.mjs';
import { pairKey } from '../lib/career.mjs';

const actions = [{ id: 'applied', type: 'command' }, { id: 'analyze', type: 'job' }];

const entry = (key, item, extra = {}) => ({
  key,
  item,
  runId: null,
  index: null,
  scannedAt: null,
  states: { applied: null, analyze: null },
  outcome: null,
  revisions: [],
  text: '',
  ...extra,
});

test('the same job from several platforms becomes one row', () => {
  const out = [
    entry('https://www.linkedin.com/jobs/view/1', { title: 'Frontend Developer', company: 'Smartly', url: 'https://www.linkedin.com/jobs/view/1' }, {
      runId: '20261101-080000', index: 2, scannedAt: '2026-11-01T08:00:00Z',
      states: { applied: null, analyze: { state: 'done', runId: 'r1', badge: '4.2', startedAt: '2026-11-01T09:00:00Z' } },
      text: 'evaluated',
    }),
    entry('https://careers.smartly.io/jobs/99', { title: 'Frontend Developer', company: 'Smartly Oy', url: 'https://careers.smartly.io/jobs/99', location: 'Helsinki' }, {
      runId: '20261103-080000', index: 0, scannedAt: '2026-11-03T08:00:00Z',
      states: { applied: { state: 'done', date: '2026-11-04', at: '2026-11-04T10:00:00Z' }, analyze: null },
      outcome: { status: 'ghosted', date: '2026-12-01', note: '' },
      revisions: [{ date: '2026-11-20', note: 'recruiter called' }],
    }),
    entry('https://tyomarkkinatori.fi/x/5', { title: 'Frontend Developer (m/w/d)', company: 'Smartly', url: 'https://tyomarkkinatori.fi/x/5' }, {
      runId: '20261105-080000', index: 1, scannedAt: '2026-11-05T08:00:00Z',
    }),
    entry('other', { title: 'Backend Developer', company: 'Smartly', url: 'https://example.com/b' }, { runId: '20261105-080000', index: 3 }),
  ];

  mergeSamePosting(out, actions);

  assert.equal(out.length, 2);
  const row = out.find((e) => e.item.title.startsWith('Frontend'));
  assert.equal(row.states.applied.state, 'done');
  assert.equal(row.states.analyze.badge, '4.2');
  assert.equal(row.scannedAt, '2026-11-01T08:00:00Z', 'earliest scan wins');
  assert.equal(row.outcome.status, 'ghosted');
  assert.equal(row.revisions.length, 1);
  assert.equal(row.item.location, 'Helsinki', 'missing fields are filled from the other postings');
  assert.equal(row.aliases.length, 2);
  assert.deepEqual(row.sources.map((s) => s.host).sort(), ['careers.smartly.io', 'linkedin.com', 'tyomarkkinatori.fi']);
  assert.ok(row.text.includes('evaluated'));
});

test('rows without a company or a title are never merged', () => {
  const out = [
    entry('a', { title: 'Pasted text', url: 'https://a.example/1' }),
    entry('b', { title: 'Pasted text', url: 'https://b.example/2' }),
  ];
  mergeSamePosting(out, actions);
  assert.equal(out.length, 2);
});

test('a single posting is left as it is', () => {
  const out = [entry('a', { title: 'Dev', company: 'Acme', url: 'https://a.example/1' })];
  mergeSamePosting(out, actions);
  assert.equal(out.length, 1);
  assert.equal(out[0].aliases, undefined);
});

test('gender tags do not split a job title', () => {
  assert.equal(pairKey('Acme GmbH', 'Entwickler (m/w/d)'), pairKey('Acme', 'Entwickler'));
  assert.equal(pairKey('Acme', 'Engineer (all genders)'), pairKey('Acme', 'Engineer'));
});

test('mergeKeysInto moves outcome and revisions onto the main key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-'));
  try {
    const cfg = { runsDir: dir };
    writeJsonAtomic(join(dir, 'items.json'), {
      main: { applied: { state: 'done' } },
      alias: { analyze: { runId: 'r1' }, _status: { status: 'rejected', date: '2026-12-01' }, _revisions: [{ date: '2026-11-20', note: 'x', at: 'a' }] },
    });
    mergeKeysInto(cfg, 'main', ['alias']);
    const store = readStore(cfg);
    assert.equal(store.main._status.status, 'rejected');
    assert.equal(store.main._revisions.length, 1);
    assert.equal(store.alias._status, undefined);
    assert.equal(store.alias._revisions, undefined);
    assert.equal(store.alias.analyze.runId, 'r1', 'action states stay where they are');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a renamed company with the same job is suggested as a pair, other jobs are not', () => {
  assert.equal(similarity('Smartly', 'Smartly.io'), 0.7);
  const out = [
    entry('a', { title: 'Frontend Developer', company: 'Smartly' }),
    entry('b', { title: 'Frontend Developer', company: 'Smartly.io' }),
    entry('c', { title: 'Data Engineer', company: 'Smartly.io' }),
    entry('d', { title: 'Frontend Developer', company: 'Wolt' }),
    entry('e', { title: 'Frontend Developer' }), // no company: never paired
  ];
  assert.deepEqual(similarPairs(out).map(([x, y]) => [x.key, y.key]), [['a', 'b']]);
});

test('setItemEdit and markDistinct keep what was there', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-'));
  try {
    const cfg = { runsDir: dir };
    writeJsonAtomic(join(dir, 'items.json'), { a: { applied: { state: 'done' } } });
    setItemEdit(cfg, ['a', 'b'], { company: 'Smartly.io', title: 'Dev', description: '' });
    markDistinct(cfg, 'a', 'c');
    markDistinct(cfg, 'a', 'c');
    const store = readStore(cfg);
    assert.equal(store.a.applied.state, 'done');
    assert.equal(store.b._edit.company, 'Smartly.io');
    assert.deepEqual(store.a._distinct, ['c']);
    assert.deepEqual(store.c._distinct, ['a']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
