/**
 * Text-processing capabilities.
 *
 * These are deterministic, dependency-free implementations that run entirely
 * inside the Worker isolate — no external model calls, no network egress — so
 * they are safe to expose as the OS baseline and fast enough for edge latency
 * budgets.
 */

import type { Capability } from '../capability.js';

const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=[A-Z"'(\[])/g;
const WORD_SPLIT = /[^\p{L}\p{N}']+/u;

/** English stop words excluded from keyword scoring. */
const STOP_WORDS = new Set([
  'a','about','above','after','again','against','all','am','an','and','any','are','as','at','be',
  'because','been','before','being','below','between','both','but','by','can','did','do','does',
  'doing','down','during','each','few','for','from','further','had','has','have','having','he',
  'her','here','hers','herself','him','himself','his','how','i','if','in','into','is','it','its',
  'itself','just','me','more','most','my','myself','no','nor','not','now','of','off','on','once',
  'only','or','other','our','ours','ourselves','out','over','own','same','she','should','so',
  'some','such','than','that','the','their','theirs','them','themselves','then','there','these',
  'they','this','those','through','to','too','under','until','up','very','was','we','were','what',
  'when','where','which','while','who','whom','why','will','with','you','your','yours','yourself',
  'yourselves',
]);

/** Small polarity lexicon used by `text.sentiment`. */
const POSITIVE = new Set([
  'good','great','excellent','amazing','wonderful','fantastic','love','loved','loves','best',
  'awesome','happy','delighted','superb','brilliant','positive','success','successful','win',
  'improved','improvement','fast','reliable','helpful','beautiful','perfect','recommend','solid',
  'efficient','robust','clear','impressive','strong','pleased','satisfied','enjoy','enjoyed',
]);

const NEGATIVE = new Set([
  'bad','terrible','awful','horrible','worst','hate','hated','hates','poor','sad','angry',
  'disappointing','disappointed','failure','failed','fail','slow','broken','buggy','bug','crash',
  'crashes','unreliable','confusing','useless','waste','problem','problems','issue','issues',
  'difficult','frustrating','frustrated','negative','weak','lacking','unhappy','regret',
]);

const NEGATORS = new Set(['not', "don't", 'never', 'no', 'cannot', "can't", "didn't", "isn't", "wasn't"]);

export function splitSentences(text: string): string[] {
  return text
    .split(SENTENCE_SPLIT)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(WORD_SPLIT)
    .map((t) => t.replace(/^'+|'+$/g, ''))
    .filter((t) => t.length > 0);
}

/** Term frequency map, optionally excluding stop words. */
export function termFrequency(tokens: readonly string[], dropStopWords = true): Map<string, number> {
  const freq = new Map<string, number>();
  for (const token of tokens) {
    if (dropStopWords && STOP_WORDS.has(token)) continue;
    freq.set(token, (freq.get(token) ?? 0) + 1);
  }
  return freq;
}

/**
 * Extractive summarisation. Each sentence is scored by the mean frequency of
 * its non-stop-word terms, normalised for length so long sentences do not
 * dominate. The top-N sentences are returned in their original document order,
 * which keeps the summary readable.
 */
export function summarize(text: string, maxSentences: number): { summary: string; sentences: string[] } {
  const sentences = splitSentences(text);
  if (sentences.length <= maxSentences) {
    return { summary: sentences.join(' '), sentences };
  }
  const freq = termFrequency(tokenize(text));
  const scored = sentences.map((sentence, index) => {
    const tokens = tokenize(sentence).filter((t) => !STOP_WORDS.has(t));
    if (tokens.length === 0) return { index, sentence, score: 0 };
    const total = tokens.reduce((sum, t) => sum + (freq.get(t) ?? 0), 0);
    // Length normalisation with a mild sub-linear damping factor.
    const score = total / Math.sqrt(tokens.length);
    return { index, sentence, score };
  });
  const chosen = [...scored]
    .sort((a, b) => (b.score === a.score ? a.index - b.index : b.score - a.score))
    .slice(0, maxSentences)
    .sort((a, b) => a.index - b.index);
  return { summary: chosen.map((c) => c.sentence).join(' '), sentences: chosen.map((c) => c.sentence) };
}

/** Lexicon sentiment with negation handling over a 3-token window. */
export function sentiment(text: string): {
  label: 'positive' | 'negative' | 'neutral';
  score: number;
  positiveHits: number;
  negativeHits: number;
} {
  const tokens = tokenize(text);
  let positiveHits = 0;
  let negativeHits = 0;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    const isPositive = POSITIVE.has(token);
    const isNegative = NEGATIVE.has(token);
    if (!isPositive && !isNegative) continue;

    let negated = false;
    for (let back = 1; back <= 3 && i - back >= 0; back++) {
      if (NEGATORS.has(tokens[i - back] as string)) {
        negated = true;
        break;
      }
    }
    const effectivelyPositive = negated ? !isPositive : isPositive;
    if (effectivelyPositive) positiveHits++;
    else negativeHits++;
  }

  const total = positiveHits + negativeHits;
  const score = total === 0 ? 0 : Number(((positiveHits - negativeHits) / total).toFixed(4));
  const label = score > 0.15 ? 'positive' : score < -0.15 ? 'negative' : 'neutral';
  return { label, score, positiveHits, negativeHits };
}

/** Flesch reading-ease approximation plus core document statistics. */
export function analyze(text: string): Record<string, unknown> {
  const sentences = splitSentences(text);
  const tokens = tokenize(text);
  const syllables = tokens.reduce((sum, word) => sum + countSyllables(word), 0);
  const sentenceCount = Math.max(sentences.length, 1);
  const wordCount = Math.max(tokens.length, 1);
  const readingEase =
    206.835 - 1.015 * (wordCount / sentenceCount) - 84.6 * (syllables / wordCount);
  const unique = new Set(tokens);
  return {
    characters: text.length,
    words: tokens.length,
    uniqueWords: unique.size,
    sentences: sentences.length,
    syllables,
    averageWordsPerSentence: Number((tokens.length / sentenceCount).toFixed(2)),
    lexicalDiversity: Number((unique.size / wordCount).toFixed(4)),
    fleschReadingEase: Number(readingEase.toFixed(2)),
    estimatedReadingTimeSeconds: Math.ceil((tokens.length / 238) * 60),
  };
}

/** Heuristic English syllable counter. */
export function countSyllables(word: string): number {
  const clean = word.toLowerCase().replace(/[^a-z]/g, '');
  if (clean.length === 0) return 0;
  if (clean.length <= 3) return 1;
  const trimmed = clean
    .replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '')
    .replace(/^y/, '');
  const groups = trimmed.match(/[aeiouy]{1,2}/g);
  return Math.max(groups ? groups.length : 1, 1);
}

/** Top-K keywords by damped term frequency. */
export function keywords(text: string, limit: number): { term: string; count: number; weight: number }[] {
  const freq = termFrequency(tokenize(text));
  const max = Math.max(...freq.values(), 1);
  return [...freq.entries()]
    .filter(([term]) => term.length > 2)
    .sort((a, b) => (b[1] === a[1] ? a[0].localeCompare(b[0]) : b[1] - a[1]))
    .slice(0, limit)
    .map(([term, count]) => ({ term, count, weight: Number((count / max).toFixed(4)) }));
}

export const textCapabilities: Capability[] = [
  {
    name: 'text.summarize',
    version: '1.0.0',
    description: 'Extractive summarisation that selects the highest-signal sentences in document order.',
    permission: 'public',
    timeoutMs: 5_000,
    input: {
      text: { type: 'string', required: true, minLength: 1, maxLength: 100_000, description: 'Source document.' },
      maxSentences: { type: 'integer', min: 1, max: 20, default: 3, description: 'Sentences to keep.' },
    },
    handler: async (input) => {
      const text = input.text as string;
      const maxSentences = input.maxSentences as number;
      const { summary, sentences } = summarize(text, maxSentences);
      return {
        summary,
        sentences,
        originalSentenceCount: splitSentences(text).length,
        compressionRatio: text.length === 0 ? 0 : Number((summary.length / text.length).toFixed(4)),
      };
    },
  },
  {
    name: 'text.sentiment',
    version: '1.0.0',
    description: 'Lexicon-based sentiment polarity with negation handling.',
    permission: 'public',
    timeoutMs: 5_000,
    input: {
      text: { type: 'string', required: true, minLength: 1, maxLength: 100_000, description: 'Text to score.' },
    },
    handler: async (input) => sentiment(input.text as string),
  },
  {
    name: 'text.analyze',
    version: '1.0.0',
    description: 'Readability and document statistics (Flesch reading ease, lexical diversity, reading time).',
    permission: 'public',
    timeoutMs: 5_000,
    input: {
      text: { type: 'string', required: true, minLength: 1, maxLength: 100_000, description: 'Text to analyse.' },
    },
    handler: async (input) => analyze(input.text as string),
  },
  {
    name: 'text.keywords',
    version: '1.0.0',
    description: 'Ranked keyword extraction using stop-word-filtered term frequency.',
    permission: 'public',
    timeoutMs: 5_000,
    input: {
      text: { type: 'string', required: true, minLength: 1, maxLength: 100_000, description: 'Text to mine.' },
      limit: { type: 'integer', min: 1, max: 50, default: 10, description: 'Maximum keywords returned.' },
    },
    handler: async (input) => ({
      keywords: keywords(input.text as string, input.limit as number),
    }),
  },
];
