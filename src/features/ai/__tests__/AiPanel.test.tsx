import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DocxEditorRef } from '@eigenpal/docx-editor-react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const agentState = vi.hoisted(() => ({
  context: { selection: undefined as { paraId: string; selectedText: string; paragraphText: string } | undefined },
  executeToolCall: vi.fn<() => { success: boolean; data?: string; error?: string }>(() => ({ success: true, data: 'Change proposed.' })),
}));

vi.mock('@eigenpal/docx-editor-agents/react', () => ({
  useDocxAgentTools: () => ({
    getContext: () => agentState.context,
    executeToolCall: agentState.executeToolCall,
  }),
  AgentSuggestionChip: ({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick: () => void }) => (
    <button type="button" disabled={disabled} onClick={onClick}>{label}</button>
  ),
  AgentChatLog: ({ messages, emptyState, error }: { messages: Array<{ role: string; text: string }>; emptyState: React.ReactNode; error?: string | null }) => (
    <div aria-label="chat-log">
      {messages.length ? messages.map((message) => <p key={`${message.role}-${message.text}`}>{message.text}</p>) : emptyState}
      {error && <p role="alert">{error}</p>}
    </div>
  ),
  AgentComposer: ({ value, onChange, onSubmit, disabled }: { value: string; onChange: (value: string) => void; onSubmit: () => void; disabled?: boolean }) => (
    <form onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>
      <input aria-label="AI prompt" value={value} onChange={(event) => onChange(event.target.value)} />
      <button type="submit" disabled={disabled}>Send</button>
    </form>
  ),
}));

vi.mock('../../../lib/workspaceApi', () => ({ streamAiChat: vi.fn() }));

import { AiPanel } from '../AiPanel';
import { streamAiChat } from '../../../lib/workspaceApi';

describe('AiPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentState.context = { selection: undefined };
    vi.mocked(streamAiChat).mockImplementation(async (_messages, _context, onText) => {
      onText('Answer');
    });
  });

  it('sends a document question, renders the streamed answer, and closes', async () => {
    const user = userEvent.setup();
    const close = vi.fn();
    renderPanel(close);

    expect(screen.getByText(/ask about the current paragraph/i)).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'AI prompt' }), 'Summarize this');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(screen.getByText('Answer')).toBeInTheDocument());
    expect(streamAiChat).toHaveBeenCalledWith(
      [{ role: 'user', content: 'Summarize this' }],
      { selection: undefined, paragraph: undefined, documentName: 'Report.docx' },
      expect.any(Function),
      expect.any(AbortSignal),
    );
    await user.click(screen.getByRole('button', { name: 'Close assistant' }));
    expect(close).toHaveBeenCalledOnce();
  });

  it('applies a selection suggestion through the tracked tool and reports a document change', async () => {
    agentState.context = { selection: { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' } };
    const user = userEvent.setup();
    const onDocumentChanged = vi.fn();
    renderPanel(vi.fn(), onDocumentChanged);

    await user.click(screen.getByRole('button', { name: 'Rewrite selection' }));

    await waitFor(() => expect(agentState.executeToolCall).toHaveBeenCalledWith('suggest_change', {
      paraId: 'p1',
      search: 'old text',
      replaceWith: 'Answer',
    }));
    expect(onDocumentChanged).toHaveBeenCalledOnce();
    expect(screen.getByText('Answer')).toBeInTheDocument();
  });

  it('a failed tracked suggestion does not mark the document changed', async () => {
    agentState.context = { selection: { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' } };
    agentState.executeToolCall.mockReturnValueOnce({ success: false, error: 'Paragraph not found.' });
    const user = userEvent.setup();
    const onDocumentChanged = vi.fn();
    renderPanel(vi.fn(), onDocumentChanged);

    await user.click(screen.getByRole('button', { name: 'Rewrite selection' }));

    await waitFor(() => expect(agentState.executeToolCall).toHaveBeenCalledWith('suggest_change', {
      paraId: 'p1',
      search: 'old text',
      replaceWith: 'Answer',
    }));
    expect(onDocumentChanged).not.toHaveBeenCalled();
    expect(screen.getByText('Answer')).toBeInTheDocument();
  });

  it('stops an in-flight generation without showing an error', async () => {
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, _onText, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });
    const user = userEvent.setup();
    renderPanel(vi.fn());

    await user.type(screen.getByRole('textbox', { name: 'AI prompt' }), 'Stop this');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await user.click(await screen.findByRole('button', { name: 'Stop' }));

    expect(await screen.findByText('Generation stopped.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(agentState.executeToolCall).not.toHaveBeenCalled();
  });

  it('a stopped generation keeps the partial answer and releases the pending state', async () => {
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, onText, signal) => {
      onText('Partial answer');
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });
    const user = userEvent.setup();
    renderPanel(vi.fn());

    await user.type(screen.getByRole('textbox', { name: 'AI prompt' }), 'Stop partial');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await user.click(await screen.findByRole('button', { name: 'Stop' }));

    expect(await screen.findByText('Partial answer')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(agentState.executeToolCall).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
  });

  it('a late chunk after abort does not update the message', async () => {
    let emitLateChunk: (() => void) | undefined;
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, onText, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        emitLateChunk = () => onText('LATE');
      });
    });
    const user = userEvent.setup();
    renderPanel(vi.fn());

    await user.type(screen.getByRole('textbox', { name: 'AI prompt' }), 'Abort race');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await user.click(await screen.findByRole('button', { name: 'Stop' }));

    // The provider flushes one more chunk after the abort before ending.
    act(() => { emitLateChunk?.(); });

    await waitFor(() => expect(screen.getByText('Generation stopped.')).toBeInTheDocument());
    expect(screen.queryByText('LATE')).not.toBeInTheDocument();
  });

  it('a selection that changed during generation is not applied as a stale suggestion', async () => {
    agentState.context = { selection: { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' } };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, onText) => {
      onText('Fresh answer');
      await pending;
    });
    const user = userEvent.setup();
    const onDocumentChanged = vi.fn();
    renderPanel(vi.fn(), onDocumentChanged);

    await user.click(screen.getByRole('button', { name: 'Rewrite selection' }));
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    agentState.context = { selection: { paraId: 'p2', selectedText: 'changed text', paragraphText: 'changed text in paragraph' } };

    await act(async () => { finish(); });

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument());
    expect(agentState.executeToolCall).not.toHaveBeenCalled();
    expect(onDocumentChanged).not.toHaveBeenCalled();
    expect(screen.getByText('Fresh answer')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/selection changed while generating/i);
  });

  it.each([
    ['paragraph identity', { paraId: 'p2', selectedText: 'old text', paragraphText: 'old text in paragraph' }],
    ['selected text', { paraId: 'p1', selectedText: 'new text', paragraphText: 'old text in paragraph' }],
    ['paragraph text', { paraId: 'p1', selectedText: 'old text', paragraphText: 'edited paragraph' }],
    ['cleared selection', undefined],
  ] as const)('does not apply a rewrite after %s changes while the stream is pending', async (_change, selection) => {
    agentState.context = { selection: { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' } };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, onText) => {
      onText('Fresh answer');
      await pending;
    });
    const user = userEvent.setup();
    const onDocumentChanged = vi.fn();
    renderPanel(vi.fn(), onDocumentChanged);

    await user.click(screen.getByRole('button', { name: 'Rewrite selection' }));
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    agentState.context = { selection };

    await act(async () => { finish(); });

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument());
    expect(agentState.executeToolCall).not.toHaveBeenCalled();
    expect(onDocumentChanged).not.toHaveBeenCalled();
    expect(screen.getByText('Fresh answer')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/selection changed while generating/i);
  });

  it('captures selection values before an in-place context mutation', async () => {
    const selection = { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' };
    agentState.context = { selection };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, onText) => {
      onText('Fresh answer');
      await pending;
    });
    const user = userEvent.setup();
    const onDocumentChanged = vi.fn();
    renderPanel(vi.fn(), onDocumentChanged);

    await user.click(screen.getByRole('button', { name: 'Rewrite selection' }));
    selection.selectedText = 'edited selection';

    await act(async () => { finish(); });

    expect(agentState.executeToolCall).not.toHaveBeenCalled();
    expect(onDocumentChanged).not.toHaveBeenCalled();
    expect(screen.getByText('Fresh answer')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/selection changed while generating/i);
  });

  it('applies a completed rewrite when selection values have not changed', async () => {
    agentState.context = { selection: { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' } };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, onText) => {
      onText('Fresh answer');
      await pending;
    });
    const user = userEvent.setup();
    const onDocumentChanged = vi.fn();
    renderPanel(vi.fn(), onDocumentChanged);

    await user.click(screen.getByRole('button', { name: 'Rewrite selection' }));
    // A fresh context object with the same values must not suppress a valid rewrite.
    agentState.context = { selection: { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' } };

    await act(async () => { finish(); });

    expect(agentState.executeToolCall).toHaveBeenCalledExactlyOnceWith('suggest_change', {
      paraId: 'p1',
      search: 'old text',
      replaceWith: 'Fresh answer',
    });
    expect(onDocumentChanged).toHaveBeenCalledOnce();
  });

  it.each(['Stop', 'Close assistant'])('does not apply a late successful rewrite after %s', async (button) => {
    agentState.context = { selection: { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' } };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, onText) => {
      onText('Partial answer');
      // Deliberately ignore abort to expose a completion already queued by the provider.
      await pending;
    });
    const user = userEvent.setup();
    const onDocumentChanged = vi.fn();
    renderPanel(vi.fn(), onDocumentChanged);

    await user.click(screen.getByRole('button', { name: 'Rewrite selection' }));
    await user.click(screen.getByRole('button', { name: button }));
    expect(vi.mocked(streamAiChat).mock.calls[0]?.[3]?.aborted).toBe(true);

    await act(async () => { finish(); });

    expect(agentState.executeToolCall).not.toHaveBeenCalled();
    expect(onDocumentChanged).not.toHaveBeenCalled();
    expect(screen.getByText('Partial answer')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('does not apply a late successful rewrite after the panel unmounts', async () => {
    agentState.context = { selection: { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' } };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, onText) => {
      onText('Partial answer');
      await pending;
    });
    const user = userEvent.setup();
    const onDocumentChanged = vi.fn();
    const view = renderPanel(vi.fn(), onDocumentChanged);

    await user.click(screen.getByRole('button', { name: 'Rewrite selection' }));
    view.unmount();
    expect(vi.mocked(streamAiChat).mock.calls[0]?.[3]?.aborted).toBe(true);

    await act(async () => { finish(); });

    expect(agentState.executeToolCall).not.toHaveBeenCalled();
    expect(onDocumentChanged).not.toHaveBeenCalled();
  });

  it('does not apply a rewrite to a renamed document after generation starts', async () => {
    agentState.context = { selection: { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' } };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, onText) => {
      onText('Fresh answer');
      await pending;
    });
    const user = userEvent.setup();
    const onDocumentChanged = vi.fn();
    const props = { editorRef: { current: null }, documentName: 'Report.docx', onDocumentChanged, close: vi.fn() };
    const view = render(<AiPanel {...props} />);

    await user.click(screen.getByRole('button', { name: 'Rewrite selection' }));
    view.rerender(<AiPanel {...props} documentName="Renamed.docx" />);
    expect(vi.mocked(streamAiChat).mock.calls[0]?.[3]?.aborted).toBe(true);

    await act(async () => { finish(); });

    expect(agentState.executeToolCall).not.toHaveBeenCalled();
    expect(onDocumentChanged).not.toHaveBeenCalled();
    expect(screen.getByText('Fresh answer')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('does not apply a rewrite to a different editor with the same document name', async () => {
    agentState.context = { selection: { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' } };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, onText) => {
      onText('Fresh answer');
      await pending;
    });
    type EditorView = NonNullable<ReturnType<NonNullable<ReturnType<DocxEditorRef['getEditorRef']>>['getView']>>;
    const firstView = {} as EditorView;
    const nextView = {} as EditorView;
    const getView = vi.fn(() => firstView);
    const editorRef = { current: { getEditorRef: () => ({ getView }) } as unknown as DocxEditorRef };
    const user = userEvent.setup();
    const onDocumentChanged = vi.fn();
    render(<AiPanel editorRef={editorRef} documentName="Report.docx" onDocumentChanged={onDocumentChanged} close={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Rewrite selection' }));
    getView.mockReturnValue(nextView);

    await act(async () => { finish(); });

    expect(agentState.executeToolCall).not.toHaveBeenCalled();
    expect(onDocumentChanged).not.toHaveBeenCalled();
    expect(screen.getByText('Fresh answer')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/selection changed while generating/i);
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('keeps a rewrite valid when imperative handles change around the same editor view', async () => {
    agentState.context = { selection: { paraId: 'p1', selectedText: 'old text', paragraphText: 'old text in paragraph' } };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(streamAiChat).mockImplementationOnce(async (_messages, _context, onText) => {
      onText('Fresh answer');
      await pending;
    });
    type EditorView = NonNullable<ReturnType<NonNullable<ReturnType<DocxEditorRef['getEditorRef']>>['getView']>>;
    const view = {} as EditorView;
    const editorRef = { current: { getEditorRef: () => ({ getView: () => view }) } as unknown as DocxEditorRef };
    const user = userEvent.setup();
    const onDocumentChanged = vi.fn();
    render(<AiPanel editorRef={editorRef} documentName="Report.docx" onDocumentChanged={onDocumentChanged} close={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Rewrite selection' }));
    editorRef.current = { getEditorRef: () => ({ getView: () => view }) } as unknown as DocxEditorRef;

    await act(async () => { finish(); });

    expect(agentState.executeToolCall).toHaveBeenCalledExactlyOnceWith('suggest_change', {
      paraId: 'p1',
      search: 'old text',
      replaceWith: 'Fresh answer',
    });
    expect(onDocumentChanged).toHaveBeenCalledOnce();
  });

  it('selection-requiring presets are disabled without a selection', () => {
    renderPanel(vi.fn());

    expect(screen.getByRole('button', { name: 'Rewrite selection' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Shorten selection' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Translate selection' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Fix grammar' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Summarize paragraph' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Explain selection' })).toBeDisabled();
  });

  it('sends recent messages after a long conversation without exceeding the API limit', async () => {
    vi.mocked(streamAiChat).mockImplementation(async (messages, _context, onText) => {
      onText(`Answer to ${messages.at(-1)?.content}`);
    });
    renderPanel(vi.fn());
    const input = screen.getByRole('textbox', { name: 'AI prompt' });
    const send = screen.getByRole('button', { name: 'Send' });
    for (let turn = 1; turn <= 14; turn += 1) {
      fireEvent.change(input, { target: { value: `Question ${turn}` } });
      fireEvent.click(send);
      await screen.findByText(`Answer to Question ${turn}`);
    }
    const lastRequest = vi.mocked(streamAiChat).mock.calls.at(-1)?.[0] ?? [];
    expect(lastRequest).toHaveLength(23);
    expect(lastRequest[0]).toEqual({ role: 'user', content: 'Question 3' });
    expect(lastRequest.at(-1)).toEqual({ role: 'user', content: 'Question 14' });
  });

  it('an empty prompt is not sent', async () => {
    const user = userEvent.setup();
    renderPanel(vi.fn());

    await user.type(screen.getByRole('textbox', { name: 'AI prompt' }), '   ');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(streamAiChat).not.toHaveBeenCalled();
  });

  it('surfaces a provider error without crashing the panel', async () => {
    vi.mocked(streamAiChat).mockRejectedValueOnce(new Error('AI unavailable'));
    const user = userEvent.setup();
    renderPanel(vi.fn());

    await user.type(screen.getByRole('textbox', { name: 'AI prompt' }), 'Try again');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('AI unavailable');
  });
});

function renderPanel(close: () => void, onDocumentChanged = vi.fn()) {
  return render(
    <AiPanel
      editorRef={{ current: null }}
      documentName="Report.docx"
      onDocumentChanged={onDocumentChanged}
      close={close}
    />,
  );
}
