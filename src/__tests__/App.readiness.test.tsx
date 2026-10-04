import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Schema } from 'prosemirror-model';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from '../App';
import { useAppStore } from '../store/appStore';

const sdk = vi.hoisted(() => ({ ready: false, imageOnly: false, notifyReady: () => {} }));

// Model only the external SDK's asynchronous readiness boundary. App's
// scheduling, scanners, store and sidebar components remain real.
vi.mock('@eigenpal/docx-editor-react', async () => {
  const React = await import('react');
  const schema = new Schema({ nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'inline*', attrs: { paraId: { default: 'late-para' } } },
    text: { group: 'inline' },
    image: { group: 'inline', inline: true, attrs: { alt: { default: 'Late image' } } },
  } });
  const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.node('image')])]);
  return {
    DocxEditor: React.forwardRef(function DelayedEditor(props: Record<string, unknown>, ref) {
      sdk.notifyReady = () => {
        sdk.ready = true;
        (props.onEditorViewReady as (() => void) | undefined)?.();
      };
      React.useImperativeHandle(ref, () => ({
        getTotalPages: () => sdk.ready ? 1 : 0,
        getPageContent: () => sdk.ready ? {
          pageNumber: 1, text: sdk.imageOnly ? '' : 'Late paragraph',
          paragraphs: [{ paraId: 'late-para', text: sdk.imageOnly ? '' : 'Late paragraph', styleId: 'Normal' }],
        } : null,
        getAgent: () => ({ getWordCount: () => sdk.imageOnly ? 0 : 2 }),
        getEditorRef: () => sdk.ready ? { getState: () => ({ doc }) } : null,
        getSelectionInfo: () => null,
        getCurrentPage: () => 1,
        save: async () => null,
      }));
      return <div />;
    }),
  };
});
vi.mock('../demoDocument', () => ({ createDemoDocument: () => ({ type: 'demo-document' }) }));
vi.mock('../lib/documentApi', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/documentApi')>(),
  listDocuments: vi.fn().mockResolvedValue([]), listDocumentVersions: vi.fn().mockResolvedValue([]),
}));
vi.mock('../hooks/useApiStatus', () => ({ useApiStatus: () => ({ status: 'connected' }) }));

describe('App indexing after delayed SDK readiness', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sdk.ready = false;
    sdk.imageOnly = false;
    window.history.replaceState(null, '', '/app?source=sample');
    window.localStorage.setItem('docxcraft:onboarded', 'done');
    useAppStore.setState({ openDocument: null, showInfo: true, showSidebar: true });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it.each([false, true])('indexes a late document (image-only: %s) without treating its load as an edit', async (imageOnly) => {
    sdk.imageOnly = imageOnly;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><App /></QueryClientProvider>);
    // Finish the existing bounded startup polling before the SDK is ready.
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.queryByRole('button', { name: /Late image/ })).not.toBeInTheDocument();
    await act(async () => { sdk.notifyReady(); await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getByRole('button', { name: /Late image/ })).toBeInTheDocument();
    if (!imageOnly) expect(screen.getByRole('button', { name: /Late paragraph/ })).toBeInTheDocument();
    expect(screen.queryByText('Edited', { exact: true })).not.toBeInTheDocument();
  });
});
