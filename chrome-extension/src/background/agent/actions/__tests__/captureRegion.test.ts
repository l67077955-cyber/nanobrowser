import { afterEach, expect, it, vi } from 'vitest';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AgentContext } from '../../types';
import { ActionBuilder } from '../builder';

vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

afterEach(() => vi.unstubAllGlobals());

const region = { left: 0.25, top: 0, right: 0.75, bottom: 0.5 };

function setup(requested: boolean) {
  const sendCapture = vi.fn();
  const context = {
    options: { useVision: true },
    controller: new AbortController(),
    emitEvent: vi.fn(),
    sendCapture,
    observedScreenshot: btoa('observed jpeg'),
    captureRequested: () => requested,
  } as unknown as AgentContext;
  const action = new ActionBuilder(context, {} as BaseChatModel, null)
    .buildDefaultActions()
    .find(entry => entry.name() === 'capture_region');
  if (!action) throw new Error('missing capture action');
  return { action, sendCapture };
}

it('does not export a screenshot on a model-only request', async () => {
  const { action, sendCapture } = setup(false);
  expect((await action.call(region)).error).toContain('requested by the user');
  expect(sendCapture).not.toHaveBeenCalled();
});

it('sends only the cropped PNG to the panel without putting image data in model memory', async () => {
  const { action, sendCapture } = setup(true);
  const bitmap = { width: 1600, height: 900, close: vi.fn() };
  const drawImage = vi.fn();
  vi.stubGlobal('createImageBitmap', async () => bitmap);
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext() {
        return { drawImage };
      }
      async convertToBlob() {
        return new Blob(['png']);
      }
    },
  );
  vi.stubGlobal(
    'FileReader',
    class {
      result = 'data:image/png;base64,cG5n';
      onload?: () => void;
      readAsDataURL() {
        this.onload?.();
      }
    },
  );
  const result = await action.call(region);
  expect(drawImage).toHaveBeenCalledWith(bitmap, 400, 0, 800, 450, 0, 0, 800, 450);
  expect(bitmap.close).toHaveBeenCalledOnce();
  expect(sendCapture).toHaveBeenCalledWith('data:image/png;base64,cG5n', expect.stringMatching(/\.png$/));
  expect(result.extractedContent).toContain('800 × 450');
  expect(result.extractedContent).not.toContain('base64');
});
