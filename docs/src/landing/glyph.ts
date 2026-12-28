/** The release, drawn in the 100 wells of the board: true where a request lights up. */
export const GLYPH: boolean[] = [
  '..........',
  '.##.....#.',
  '#..#...##.',
  '...#....#.',
  '..#.....#.',
  '.#......#.',
  '#.......#.',
  '#.......#.',
  '####.#.###',
  '..........',
].join('').split('').map((c) => c === '#')
