// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import { hardNavigate } from '../navigation';

describe('hardNavigate delegation', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each(['/documents', '/app?source=saved&documentId=doc%2F1&paraId=Ti%E1%BA%BFng%20Vi%E1%BB%87t', '/settings/data#recovery'])('delegates the exact caller-owned destination %s once', (path) => {
    const assign = vi.fn();
    vi.stubGlobal('window', { location: { assign } });
    hardNavigate(path);
    expect(assign).toHaveBeenCalledExactlyOnceWith(path);
  });

  it('does not swallow navigation rejection or retry', () => {
    const error = new Error('Navigation unavailable');
    const assign = vi.fn(() => { throw error; });
    vi.stubGlobal('window', { location: { assign } });
    expect(() => hardNavigate('/documents')).toThrow(error);
    expect(assign).toHaveBeenCalledTimes(1);
  });
});
