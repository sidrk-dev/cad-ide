import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_RENDERED_ROWS,
  fuzzyMatch,
  parsePaletteQuery,
  searchPaletteItems,
} from '../public/command-palette.js';

function assertIndicesValid(query, text, match) {
  assert.ok(match, `expected match for "${query}" in "${text}"`);
  const q = query.trim().toLowerCase();
  assert.equal(match.indices.length, q.length);
  for (let k = 0; k < q.length; k++) {
    const idx = match.indices[k];
    assert.ok(idx >= 0 && idx < text.length, `index ${idx} out of bounds for "${text}"`);
    assert.equal(text[idx].toLowerCase(), q[k], `char mismatch at ${idx} for "${text}"`);
    if (k > 0) {
      assert.ok(idx > match.indices[k - 1], 'indices must be strictly increasing');
    }
  }
}

test('fuzzyMatch enforces strict ranking: prefix > word-start > subsequence', () => {
  // Query "bolt" against prefix, camelCase word-start, space word-start, mid-word substring, scattered subsequence
  const exact = fuzzyMatch('bolt', 'bolt');
  const prefix = fuzzyMatch('bolt', 'bolt1');
  const camelWordStart = fuzzyMatch('bolt', 'WheelBolt0');
  const spaceWordStart = fuzzyMatch('bolt', 'Show Bolt');
  const midSubstring = fuzzyMatch('bolt', 'Ebolt1');
  const scattered = fuzzyMatch('bolt', 'BaseOutlet');

  for (const [label, m, txt] of [
    ['exact', exact, 'bolt'],
    ['prefix', prefix, 'bolt1'],
    ['camelWordStart', camelWordStart, 'WheelBolt0'],
    ['spaceWordStart', spaceWordStart, 'Show Bolt'],
    ['midSubstring', midSubstring, 'Ebolt1'],
    ['scattered', scattered, 'BaseOutlet'],
  ]) {
    assertIndicesValid('bolt', txt, m);
    assert.ok(m.score > 0, `${label} score > 0`);
  }

  assert.deepEqual(exact.indices, [0, 1, 2, 3]);
  assert.deepEqual(prefix.indices, [0, 1, 2, 3]);
  assert.deepEqual(camelWordStart.indices, [5, 6, 7, 8]);
  assert.deepEqual(spaceWordStart.indices, [5, 6, 7, 8]);
  assert.deepEqual(midSubstring.indices, [1, 2, 3, 4]);

  assert.ok(exact.score > prefix.score, 'exact > prefix');
  assert.ok(prefix.score > camelWordStart.score, 'prefix > camelCase word-start');
  assert.ok(prefix.score > spaceWordStart.score, 'prefix > space word-start');
  assert.ok(camelWordStart.score > midSubstring.score, 'word-start > mid-word substring');
  assert.ok(spaceWordStart.score > midSubstring.score, 'space word-start > mid-word substring');
  assert.ok(midSubstring.score > scattered.score, 'contiguous mid-word > scattered subsequence');
});

test('fuzzyMatch ranks word-start acronyms above general subsequences and handles edge cases', () => {
  // "sf" in "Show Fasteners" (word-start acronym) vs "Surface" (subsequence) vs "s_f"
  const wsAcronym = fuzzyMatch('sf', 'Show Fasteners');
  const subseq = fuzzyMatch('sf', 'Surface');
  assertIndicesValid('sf', 'Show Fasteners', wsAcronym);
  assertIndicesValid('sf', 'Surface', subseq);
  assert.deepEqual(wsAcronym.indices, [0, 5]);
  assert.ok(wsAcronym.score > subseq.score, 'word-start acronym > subsequence');

  // CamelCase acronym: "ctb" in "CheekTopBolt0" vs "CutBox"
  const camelAcronym = fuzzyMatch('ctb', 'CheekTopBolt0');
  const nonWordSub = fuzzyMatch('ctb', 'Actable');
  assertIndicesValid('ctb', 'CheekTopBolt0', camelAcronym);
  assertIndicesValid('ctb', 'Actable', nonWordSub);
  assert.deepEqual(camelAcronym.indices, [0, 5, 8]);
  assert.ok(camelAcronym.score > nonWordSub.score, 'camelCase word-start > scattered subsequence');

  // Empty query, non-match, case-insensitivity
  assert.deepEqual(fuzzyMatch('', 'Anything'), { score: 0, indices: [] });
  assert.deepEqual(fuzzyMatch('   ', 'Anything'), { score: 0, indices: [] });
  assert.equal(fuzzyMatch('zzz', 'WheelBolt0'), null);
  assert.equal(fuzzyMatch('longquery', 'short'), null);

  // Stability: repeated calls produce identical scores & indices
  const a = fuzzyMatch('wb0', 'WheelBolt0');
  const b = fuzzyMatch('wb0', 'WheelBolt0');
  assert.deepEqual(a, b);
  assert.deepEqual(a.indices, [0, 5, 9]);
});

test('parsePaletteQuery detects >, @, #, ! prefix modes and default all mode', () => {
  assert.deepEqual(parsePaletteQuery('> section'), {
    prefix: '>',
    mode: 'actions',
    providers: ['actions', 'pose'],
    query: 'section',
  });
  assert.deepEqual(parsePaletteQuery('@Forearm'), {
    prefix: '@',
    mode: 'groups',
    providers: ['groups'],
    query: 'Forearm',
  });
  assert.deepEqual(parsePaletteQuery('# view 1'), {
    prefix: '#',
    mode: 'views',
    providers: ['views'],
    query: 'view 1',
  });
  assert.deepEqual(parsePaletteQuery('! RingR01'), {
    prefix: '!',
    mode: 'verify',
    providers: ['verify'],
    query: 'RingR01',
  });
  assert.deepEqual(parsePaletteQuery('  WheelBolt0 '), {
    prefix: '',
    mode: 'all',
    providers: null,
    query: 'WheelBolt0',
  });
});

test('searchPaletteItems shows recent commands first on empty query, ranks stably, and caps rows', () => {
  const items = [
    { id: 'part:Ebolt1', title: 'Ebolt1', subtitle: 'Elbow', category: 'Part' },
    { id: 'part:WheelBolt0', title: 'WheelBolt0', subtitle: 'Shoulder', category: 'Part' },
    { id: 'part:bolt1', title: 'bolt1', subtitle: 'Shoulder', category: 'Part' },
    { id: 'part:BaseOutlet', title: 'BaseOutlet', subtitle: 'Deck', category: 'Part' },
  ];

  // Empty query puts recent IDs first in recency order
  const emptyRes = searchPaletteItems(items, '', {
    recentIds: ['part:BaseOutlet', 'part:WheelBolt0'],
  });
  assert.deepEqual(
    emptyRes.results.map((r) => r.item.id),
    ['part:BaseOutlet', 'part:WheelBolt0', 'part:Ebolt1', 'part:bolt1']
  );
  assert.equal(emptyRes.results[0].isRecent, true);
  assert.equal(emptyRes.results[1].isRecent, true);
  assert.equal(emptyRes.results[2].isRecent, false);

  // Query "bolt" ranks prefix > word-start > mid-word > subsequence
  const qRes = searchPaletteItems(items, 'bolt');
  assert.deepEqual(
    qRes.results.map((r) => r.item.title),
    ['bolt1', 'WheelBolt0', 'Ebolt1', 'BaseOutlet']
  );

  // Multi-word space-separated fallback across title + subtitle
  const multiRes = searchPaletteItems(items, 'shoulder wheel');
  assert.equal(multiRes.results.length, 1);
  assert.equal(multiRes.results[0].item.title, 'WheelBolt0');

  // Row cap (~50 rows max)
  const many = Array.from({ length: 120 }, (_, i) => ({
    id: `part:P${i}`,
    title: `Part_${i}`,
    subtitle: 'Group',
    category: 'Part',
  }));
  const capped = searchPaletteItems(many, '');
  assert.equal(capped.total, 120);
  assert.equal(capped.results.length, MAX_RENDERED_ROWS);
  assert.equal(MAX_RENDERED_ROWS, 50);
});
