import { slugify } from './tenancy.service';

describe('slugify', () => {
  it.each([
    ['Bass & Treble Records!', 'bass-treble-records'],
    ['  Café Sónico  ', 'cafe-sonico'],
    ['!!!', 'workspace'],
    ['a'.repeat(80), 'a'.repeat(40)],
  ])('%s → %s', (input, out) => expect(slugify(input)).toBe(out));
});
