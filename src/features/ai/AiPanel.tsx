import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { AgentChatLog, AgentComposer, AgentSuggestionChip, useDocxAgentTools, type AgentMessage, type AgentToolCall } from '@eigenpal/docx-editor-agents/react';
import type { DocxEditorRef } from '@eigenpal/docx-editor-react';

import { AI_CHAT_MESSAGE_LIMIT, AI_CONTEXT_TEXT_LIMIT, AI_DOCUMENT_NAME_LIMIT } from '../../../shared/aiLimits';
import { useTranslation } from '../../i18n';
import { streamAiChat, type AiMessage } from '../../lib/workspaceApi';

type AiPanelProps = {
  editorRef: RefObject<DocxEditorRef | null>;
  documentName: string;
  onDocumentChanged: () => void;
  close: () => void;
};

const SUGGESTIONS = [
  { key: 'rewrite', needs: 'selection', apply: true },
  { key: 'shorten', needs: 'selection', apply: true },
  { key: 'translate', needs: 'selection', apply: true },
  { key: 'grammar', needs: 'selection', apply: true },
  { key: 'summarize', needs: 'paragraph', apply: false },
  { key: 'explain', needs: 'selection', apply: false },
] as const;

export function AiPanel({ editorRef, documentName, onDocumentChanged, close }: AiPanelProps) {
  const { t } = useTranslation();
  const { tools = [], getContext, executeToolCall } = useDocxAgentTools({ editorRef, author: 'DocxCraft AI' });
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortControllerRef.current?.abort(), [documentName]);

  const appendMessage = useCallback((message: AgentMessage) => {
    setMessages((current) => [...current, message]);
  }, []);

  const send = useCallback(
    async (prompt: string, applyToSelection = false) => {
      const trimmed = prompt.trim();
      if (!trimmed || isLoading) return;
      if (trimmed.length > AI_CONTEXT_TEXT_LIMIT) {
        setError(t('assistant.promptTooLong'));
        return;
      }
      const context = getContext();
      const selection = context.selection ? { ...context.selection } : undefined;
      // Imperative handles can change on normal renders; the mounted view is stable.
      const editorView = editorRef.current?.getEditorRef()?.getView() ?? null;
      const history: AiMessage[] = messages
        .filter(({ status, text }) => status === 'done' && text.trim())
        .slice(-(AI_CHAT_MESSAGE_LIMIT - 1))
        .map(({ role, text }) => ({ role, content: text.slice(0, AI_CONTEXT_TEXT_LIMIT) }));
      if (history[0]?.role === 'assistant') history.shift();
      history.push({ role: 'user', content: trimmed });
      appendMessage({ id: `user-${Date.now()}`, role: 'user', text: trimmed, status: 'done' });
      const assistantId = `assistant-${Date.now()}`;
      appendMessage({ id: assistantId, role: 'assistant', text: '', status: 'streaming' });
      setInput('');
      setError(null);
      setIsLoading(true);
      const controller = new AbortController();
      abortControllerRef.current = controller;
      let answer = '';
      try {
        await streamAiChat(
          history,
          {
            selection: selection?.selectedText?.slice(0, AI_CONTEXT_TEXT_LIMIT),
            paragraph: selection?.paragraphText?.slice(0, AI_CONTEXT_TEXT_LIMIT),
            documentName: documentName.slice(0, AI_DOCUMENT_NAME_LIMIT),
          },
          (text) => {
            if (controller.signal.aborted || abortControllerRef.current !== controller) return;
            answer += text;
            setMessages((current) => current.map((message) => (message.id === assistantId ? { ...message, text: answer } : message)));
          },
          controller.signal,
        );
        if (abortControllerRef.current !== controller) return;
        if (controller.signal.aborted) {
          setMessages((current) => current.map((message) => message.id === assistantId ? { ...message, text: answer || t('assistant.stopped'), status: 'done' } : message));
          return;
        }
        setMessages((current) => current.map((message) => (message.id === assistantId ? { ...message, text: answer, status: 'done' } : message)));
        if (applyToSelection && selection?.paraId && selection.selectedText && answer.trim()) {
          const currentSelection = getContext().selection;
          const currentView = editorRef.current?.getEditorRef()?.getView() ?? null;
          if (
            currentView !== editorView ||
            currentSelection?.paraId !== selection.paraId ||
            currentSelection.selectedText !== selection.selectedText ||
            currentSelection.paragraphText !== selection.paragraphText
          ) {
            setError(t('assistant.selectionChanged'));
            return;
          }
          const toolCall: AgentToolCall = {
            id: `suggest-${Date.now()}`,
            name: 'suggest_change',
            input: { paraId: selection.paraId, search: selection.selectedText, replaceWith: answer.trim() },
            status: 'running',
          };
          setMessages((current) => current.map((message) => message.id === assistantId ? { ...message, toolCalls: [...(message.toolCalls ?? []), toolCall] } : message));
          const result = executeToolCall('suggest_change', toolCall.input as Record<string, unknown>);
          setMessages((current) => current.map((message) => message.id === assistantId ? {
            ...message,
            toolCalls: message.toolCalls?.map((call) => call.id === toolCall.id ? { ...call, status: result.success ? 'done' : 'error', result: result.success ? String(result.data ?? t('assistant.proposed')) : undefined, error: result.success ? undefined : String(result.error ?? t('assistant.changeFailed')) } : call),
          } : message));
          if (result.success) onDocumentChanged();
        }
      } catch (caught) {
        if (abortControllerRef.current !== controller) return;
        if (controller.signal.aborted) {
          setMessages((current) => current.map((entry) => (entry.id === assistantId ? { ...entry, status: 'done', text: answer || t('assistant.stopped') } : entry)));
          return;
        }
        const message = caught instanceof Error ? caught.message : t('assistant.requestFailed');
        setError(message);
        setMessages((current) => current.filter((entry) => entry.id !== assistantId));
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          setIsLoading(false);
        }
      }
    },
    [appendMessage, documentName, editorRef, executeToolCall, getContext, isLoading, messages, onDocumentChanged, t],
  );

  const stop = useCallback(() => {
    abortControllerRef.current?.abort();
  }, []);

  const context = getContext();
  const selectionAvailable = Boolean(context.selection?.selectedText);
  const paragraphAvailable = Boolean(context.selection?.paragraphText);
  const toolNames = tools.map((tool) => tool.function.name);

  return (
    <section className="ai-panel" aria-label={t('header.aiAssistant')}>
      <div className="ai-panel__toolbar">
        <span className="ai-panel__title">{t('assistant.title')}</span>
        {isLoading && <button type="button" className="action-button" onClick={stop}>{t('assistant.stop')}</button>}
        <button type="button" className="action-button action-button--icon" onClick={() => { stop(); close(); }} aria-label={t('assistant.close')}>×</button>
      </div>
      <div className="ai-panel__context" aria-live="polite">
        {selectionAvailable ? t('assistant.selectionReady') : paragraphAvailable ? t('assistant.paragraphReady') : t('assistant.noText')}
      </div>
      <div className="ai-panel__suggestions">
        {SUGGESTIONS.map(({ key, needs, apply }) => (
          <AgentSuggestionChip
            key={key}
            label={t(`assistant.${key}.label`)}
            disabled={isLoading || !(needs === 'selection' ? selectionAvailable : paragraphAvailable)}
            onClick={() => void send(t(`assistant.${key}.prompt`), apply)}
          />
        ))}
      </div>
      <details className="ai-panel__tools">
        <summary>{t('assistant.tools', { count: toolNames.length })}</summary>
        <div className="ai-panel__tool-list">
          {toolNames.map((name) => <span key={name}>{name.replaceAll('_', ' ')}</span>)}
        </div>
      </details>
      <AgentChatLog
        messages={messages}
        loading={isLoading}
        error={error}
        emptyState={<p className="ai-panel__empty">{t('assistant.empty')}</p>}
        className="ai-panel__log"
      />
      <AgentComposer
        value={input}
        onChange={setInput}
        onSubmit={() => void send(input)}
        disabled={isLoading}
        placeholder={t('assistant.placeholder')}
        sendLabel={t('assistant.send')}
        footnote={t('assistant.disclosure')}
      />
    </section>
  );
}
