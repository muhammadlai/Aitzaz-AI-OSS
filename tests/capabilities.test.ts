import { describe, expect, it } from 'vitest';
import {
  analyze,
  countSyllables,
  keywords,
  sentiment,
  splitSentences,
  summarize,
  termFrequency,
  tokenize,
} from '../src/kernel/capabilities/text.js';
import { diffJson, digest } from '../src/kernel/capabilities/system.js';
import { CapabilityRegistry } from '../src/kernel/capability.js';

const SAMPLE =
  'The kernel schedules processes. Each process runs a capability under a deadline. ' +
  'The scheduler bounds concurrency so the isolate stays responsive. ' +
  'Failures are recorded as auditable events.';

describe('text capabilities', () => {
  it('splits sentences on terminal punctuation', () => {
    expect(splitSentences(SAMPLE)).toHaveLength(4);
    expect(splitSentences('')).toHaveLength(0);
    expect(splitSentences('One sentence only')).toHaveLength(1);
  });

  it('tokenizes unicode words and strips punctuation', () => {
    expect(tokenize("Hello, world! It's fine.")).toEqual(['hello', 'world', "it's", 'fine']);
    expect(tokenize('')).toEqual([]);
  });

  it('builds term frequencies excluding stop words', () => {
    const freq = termFrequency(tokenize('the kernel and the kernel'));
    expect(freq.get('kernel')).toBe(2);
    expect(freq.has('the')).toBe(false);
  });

  it('summarizes to the requested sentence budget in document order', () => {
    const { summary, sentences } = summarize(SAMPLE, 2);
    expect(sentences).toHaveLength(2);
    expect(summary.length).toBeLessThan(SAMPLE.length);
    const original = splitSentences(SAMPLE);
    const indices = sentences.map((s) => original.indexOf(s));
    expect(indices).toEqual([...indices].sort((a, b) => a - b));
  });

  it('returns the whole document when it is shorter than the budget', () => {
    const short = 'Only one sentence here.';
    expect(summarize(short, 5).sentences).toHaveLength(1);
  });

  it('scores sentiment polarity', () => {
    expect(sentiment('This is excellent and wonderful work').label).toBe('positive');
    expect(sentiment('This is terrible, awful and broken').label).toBe('negative');
    expect(sentiment('The object has four sides').label).toBe('neutral');
  });

  it('handles negation when scoring sentiment', () => {
    const plain = sentiment('this is good');
    const negated = sentiment('this is not good');
    expect(plain.score).toBeGreaterThan(0);
    expect(negated.score).toBeLessThan(0);
  });

  it('computes document statistics and readability', () => {
    const stats = analyze(SAMPLE) as Record<string, number>;
    expect(stats.sentences).toBe(4);
    expect(stats.words).toBeGreaterThan(20);
    expect(stats.uniqueWords).toBeLessThanOrEqual(stats.words as number);
    expect(stats.lexicalDiversity).toBeGreaterThan(0);
    expect(stats.estimatedReadingTimeSeconds).toBeGreaterThan(0);
  });

  it('counts syllables heuristically', () => {
    expect(countSyllables('cat')).toBe(1);
    expect(countSyllables('running')).toBe(2);
    expect(countSyllables('capability')).toBeGreaterThanOrEqual(4);
    expect(countSyllables('')).toBe(0);
  });

  it('extracts ranked keywords', () => {
    const result = keywords(SAMPLE, 5);
    expect(result.length).toBeLessThanOrEqual(5);
    expect(result[0]?.weight).toBe(1);
    for (let i = 1; i < result.length; i++) {
      expect(result[i - 1]!.count).toBeGreaterThanOrEqual(result[i]!.count);
    }
  });
});

describe('system capabilities', () => {
  it('produces stable SHA-256 digests', async () => {
    const hash = await digest('SHA-256', 'nexus');
    expect(hash).toHaveLength(64);
    expect(hash).toBe(await digest('SHA-256', 'nexus'));
    expect(hash).not.toBe(await digest('SHA-256', 'nexus2'));
  });

  it('supports the wider digest family', async () => {
    expect(await digest('SHA-384', 'x')).toHaveLength(96);
    expect(await digest('SHA-512', 'x')).toHaveLength(128);
  });

  it('diffs nested JSON documents by path', () => {
    const changes = diffJson({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 } });
    expect(changes).toEqual([{ path: '$.b.c', from: 2, to: 3 }]);
    expect(diffJson({ a: 1 }, { a: 1 })).toEqual([]);
  });

  it('detects added and removed keys', () => {
    const changes = diffJson({ a: 1 }, { a: 1, b: 2 });
    expect(changes).toHaveLength(1);
    expect(changes[0]?.path).toBe('$.b');
  });

  it('diffs arrays element-wise', () => {
    const changes = diffJson({ list: [1, 2] }, { list: [1, 3] });
    expect(changes).toEqual([{ path: '$.list[1]', from: 2, to: 3 }]);
  });
});

describe('capability registry', () => {
  const make = (name: string) => ({
    name,
    version: '1.0.0',
    description: 'test capability',
    permission: 'public' as const,
    timeoutMs: 1000,
    input: {},
    handler: async () => null,
  });

  it('registers and lists capabilities alphabetically', () => {
    const registry = new CapabilityRegistry().registerAll([make('b.two'), make('a.one')]);
    expect(registry.names()).toEqual(['a.one', 'b.two']);
    expect(registry.size).toBe(2);
  });

  it('rejects duplicate registrations', () => {
    const registry = new CapabilityRegistry().register(make('a.one'));
    expect(() => registry.register(make('a.one'))).toThrow(/already registered/);
  });

  it('rejects malformed capability names', () => {
    const registry = new CapabilityRegistry();
    expect(() => registry.register(make('NoDots'))).toThrow(/Invalid capability name/);
    expect(() => registry.register(make('Upper.Case'))).toThrow(/Invalid capability name/);
  });

  it('throws E_CAPABILITY_UNKNOWN for missing capabilities', () => {
    const registry = new CapabilityRegistry();
    expect(() => registry.get('nope.nope')).toThrowError(
      expect.objectContaining({ code: 'E_CAPABILITY_UNKNOWN' }),
    );
  });
});
