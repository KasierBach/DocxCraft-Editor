import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentApiError } from '../documentApi';

import {
  addDocumentComment,
  bulkUpdateWorkspaceDocuments,
  createApiToken,
  deleteDocumentShare,
  getWorkspaceUsage,
  importDocumentUrl,
  listApiTokens,
  listDocumentComments,
  listDocumentShares,
  listWorkspaceDocuments,
  listWorkspaceNotifications,
  markWorkspaceNotificationsRead,
  resolveDocumentComment,
  revokeApiToken,
  streamAiChat,
  updateAiSettings,
  updateWorkspaceDocument,
  upsertDocumentShare,
} from '../workspaceApi';

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('workspaceApi', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([401, 403, 404, 409, 413, 429, 500])('retains typed HTTP %s in workspace and root requests', async (status) => {
    for (const call of [listWorkspaceNotifications, listApiTokens]) {
      fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'Request rejected' }, status));
      const error = await call().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DocumentApiError);
      expect(error).toMatchObject({ status, message: 'Request rejected' });
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not replay a token mutation after ambiguous network failure, and admits the next request', async () => {
    const offline = new TypeError('Failed to fetch');
    fetchMock.mockRejectedValueOnce(offline).mockResolvedValueOnce(jsonResponse({ id: 't2', token: 'new-token' }));
    await expect(createApiToken('CLI')).rejects.toBe(offline);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(createApiToken('CLI')).resolves.toMatchObject({ id: 't2' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1].signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects malformed JSON instead of returning fabricated data', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{not-json', { headers: { 'content-type': 'application/json' } }));
    await expect(listApiTokens()).rejects.toMatchObject({ name: 'SyntaxError' });
    fetchMock.mockResolvedValueOnce(jsonResponse([]));
    await expect(listApiTokens()).resolves.toEqual([]);
  });

  it('covers workspace CRUD, metadata, sharing, notifications, tokens, and AI settings', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse({ documents: 2, bytes: 4096, limits: null }))
      .mockResolvedValueOnce(jsonResponse({ id: 'd1' }))
      .mockResolvedValueOnce(jsonResponse({ updated: 2 }))
      .mockResolvedValueOnce(jsonResponse({ id: 'd2', name: 'Imported.docx' }))
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse({ id: 'c1' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'c1', resolvedAt: 'now' }))
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse({ id: 's1' }))
      .mockResolvedValueOnce(jsonResponse(undefined, 204))
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse(undefined, 204))
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse({ id: 't1', token: 'secret' }))
      .mockResolvedValueOnce(jsonResponse(undefined, 204))
      .mockResolvedValueOnce(jsonResponse({ provider: 'openai-compatible', model: 'test', baseUrl: null, enabled: false }));

    await listWorkspaceDocuments('hello world');
    await getWorkspaceUsage();
    await updateWorkspaceDocument('d/1', { folder: 'Reports', tags: ['q3'], isStarred: true });
    await bulkUpdateWorkspaceDocuments(['d1', 'd2'], { folder: null });
    await importDocumentUrl('https://example.com/report.docx');
    await listDocumentComments('d1');
    await addDocumentComment('d1', { body: 'Review this', paraId: null });
    await resolveDocumentComment('c1', true);
    await listDocumentShares('d1');
    await upsertDocumentShare('d1', 'person@example.com', 'editor');
    await deleteDocumentShare('d1', 's1');
    await listWorkspaceNotifications();
    await markWorkspaceNotificationsRead();
    await listApiTokens();
    await createApiToken('CLI');
    await revokeApiToken('t1');
    await updateAiSettings({ model: 'test', enabled: false });

    expect(fetchMock).toHaveBeenCalledTimes(17);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/workspace/documents?q=hello%20world');
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({ method: 'PATCH' });
    expect(JSON.parse(fetchMock.mock.calls[2]?.[1].body as string)).toEqual({ folder: 'Reports', tags: ['q3'], isStarred: true });
    expect(fetchMock.mock.calls[10]?.[1]).toMatchObject({ method: 'DELETE' });
    expect(fetchMock.mock.calls[16]?.[0]).toBe('/api/ai/settings');
  });

  it('reports non-OK responses and parses an SSE stream whose final event has no newline', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'no access' }, 403));
    await expect(listWorkspaceNotifications()).rejects.toThrow('no access');

    const chunks = [
      'data: {"type":"text","text":"Hello"}\n\n',
      'data: {"type":"text","text":" world"}\n\n',
      'data: {"type":"done"}',
    ];
    const reader = {
      read: vi.fn()
        .mockResolvedValueOnce({ value: new TextEncoder().encode(chunks[0]), done: false })
        .mockResolvedValueOnce({ value: new TextEncoder().encode(chunks[1]), done: false })
        .mockResolvedValueOnce({ value: new TextEncoder().encode(chunks[2]), done: false })
        .mockResolvedValueOnce({ value: undefined, done: true }),
    };
    fetchMock.mockResolvedValueOnce({ ok: true, body: { getReader: () => reader } });

    const text: string[] = [];
    await streamAiChat([{ role: 'user', content: 'hello' }], undefined, (value) => text.push(value));
    expect(text.join('')).toBe('Hello world');
    expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({ method: 'POST', signal: expect.any(AbortSignal) });
  });

  it('a malformed SSE line does not kill the stream', async () => {
    const chunks = [
      'data: {"type":"text","text":"Alpha"}\n\n',
      'data: not-json\n\n',
      'data: {"type":"text","text":" Beta"}\n\n',
      'data: [DONE]\n\n',
    ];
    const reader = {
      read: vi.fn()
        .mockResolvedValueOnce({ value: new TextEncoder().encode(chunks[0]), done: false })
        .mockResolvedValueOnce({ value: new TextEncoder().encode(chunks[1]), done: false })
        .mockResolvedValueOnce({ value: new TextEncoder().encode(chunks[2]), done: false })
        .mockResolvedValueOnce({ value: new TextEncoder().encode(chunks[3]), done: false })
        .mockResolvedValueOnce({ value: undefined, done: true }),
    };
    fetchMock.mockResolvedValueOnce({ ok: true, body: { getReader: () => reader } });

    const text: string[] = [];
    await expect(
      streamAiChat([{ role: 'user', content: 'hello' }], undefined, (value) => text.push(value)),
    ).resolves.toBeUndefined();
    expect(text.join('')).toBe('Alpha Beta');
  });
});
