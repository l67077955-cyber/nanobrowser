import { describe, it, expect } from 'vitest';
import { _getMaxID } from '../dom/service';

describe('_getMaxID', () => {
  it('uses every node in the map, not only the root id that is assigned last', () => {
    const result = {
      rootId: '2',
      map: {
        '0': { type: 'TEXT_NODE', text: 'a', isVisible: true },
        '2': { tagName: 'body', xpath: '', attributes: {}, children: ['0', '7'] },
        '7': { tagName: 'div', xpath: '', attributes: {}, children: [] },
      },
    };
    expect(_getMaxID(result)).toBe(7);
    expect(_getMaxID(result, 20)).toBe(20);
  });
});
