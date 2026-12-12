import { describe, expect, it } from 'vitest';
import { cropBounds, requestsCapture } from '../capture';

describe('screenshot region', () => {
  it('uses actual bitmap pixels and rounds outwards', () => {
    expect(cropBounds({ left: 0.25, top: 0.5, right: 0.75, bottom: 1 }, 1001, 801)).toEqual({
      startX: 250,
      startY: 400,
      cropWidth: 501,
      cropHeight: 401,
    });
  });

  it('rejects empty, inverted and out-of-bounds crops', () => {
    for (const right of [0.5, 0.2, 1.1, NaN]) {
      expect(() => cropBounds({ left: 0.5, top: 0, right, bottom: 1 }, 800, 600)).toThrow();
    }
  });

  it('distinguishes capture requests from ordinary clicks', () => {
    expect(requestsCapture('將左側圖片截圖')).toBe(true);
    expect(requestsCapture('Take a screenshot of the chart')).toBe(true);
    expect(requestsCapture('Click the picture')).toBe(false);
  });
});
