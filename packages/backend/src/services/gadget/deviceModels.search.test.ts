import { editDistance, fuzzyRank, generationOf, type FuzzyModel } from './deviceModels.service';

const m = (name: string, brand: string, aliases: string[] = [], sort_rank = 100): FuzzyModel => ({
  id: name,
  name,
  brand,
  profile: 'p',
  category: 'phones',
  aliases,
  sort_rank,
});

const MODELS: FuzzyModel[] = [
  m('iPhone 15 Pro', 'Apple', ['15 pro']),
  m('iPhone 16 Pro', 'Apple', ['16 pro']),
  m('iPhone 18 Pro Max', 'Apple', ['18 pro max', 'iphone 18 promax']),
  m('iPhone Duo', 'Apple', ['iphone fold', 'fold', 'foldable']),
  m('Galaxy S24 Ultra', 'Samsung', ['s24 ultra']),
  m('MacBook Air 13-inch (M4, 2025)', 'Apple', ['macbook air m4']),
  m('MacBook Air 13-inch (M5, 2026)', 'Apple', ['macbook air m5']),
];

const names = (q: string) => fuzzyRank(MODELS, q, 12).map(r => r.name);

describe('model search: typo-tolerant fallback', () => {
  it('measures edit distance', () => {
    expect(editDistance('iphne', 'iphone')).toBe(1);
    expect(editDistance('samsong', 'samsung')).toBe(1);
    expect(editDistance('abc', 'abc')).toBe(0);
  });

  it('forgives one typo in a word', () => {
    expect(names('iphne 15 pro')).toEqual(['iPhone 15 Pro']);
    expect(names('samsong s24')).toEqual(['Galaxy S24 Ultra']);
    expect(names('macbok air')[0]).toBe('MacBook Air 13-inch (M5, 2026)');
  });

  it('matches the start of a word and aliases', () => {
    expect(names('foldab')).toEqual(['iPhone Duo']);
    expect(names('promax')).toEqual(['iPhone 18 Pro Max']);
  });

  it('never lets a number match a different number', () => {
    expect(names('iphone 17 pro')).toEqual([]);
    expect(names('iphone 15')).toEqual(['iPhone 15 Pro']);
  });

  it('puts newer models first among equal matches', () => {
    expect(names('iphone pro')).toEqual(['iPhone 18 Pro Max', 'iPhone 16 Pro', 'iPhone 15 Pro']);
    expect(generationOf('MacBook Air 13-inch (M5, 2026)')).toBe(2026);
    expect(generationOf('iPhone 17 Pro')).toBe(17);
    expect(generationOf('iPhone Duo')).toBe(0);
  });

  it('returns nothing for an empty query', () => {
    expect(names('   ')).toEqual([]);
  });
});
