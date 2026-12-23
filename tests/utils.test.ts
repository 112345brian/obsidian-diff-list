import { describe, expect, it } from 'vitest';
import { indexToAlpha, sliceSectionLines } from '../src/utils';

describe('utils', () => {
  it('indexToAlpha is bijective base 26', () => {
    expect([0, 1, 25, 26, 27, 51, 52].map(indexToAlpha)).toEqual(['a', 'b', 'z', 'aa', 'ab', 'az', 'ba']);
  });
  it('sliceSectionLines is inclusive and handles CRLF', () => {
    expect(sliceSectionLines('# H\n\na. First\na. Second\n\nx', 2, 3)).toEqual(['a. First', 'a. Second']);
    expect(sliceSectionLines('one\r\ntwo\r\nthree', 1, 1)).toEqual(['two']);
  });
});
