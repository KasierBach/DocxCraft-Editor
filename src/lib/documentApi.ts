import type {
  SavedDocumentSummary,
  SavedDocumentVersionSummary,
} from '../../shared/types.js';

export type { SavedDocumentSummary, SavedDocumentVersionSummary };

type SaveDocumentInput = {
  id?: string;
  name: string;
  buffer: ArrayBuffer;
  revision?: number;
};

type ReadDocumentOptions = {
  markOpened?: boolean;
};

const DOCUMENTS_API_PATH = '/api/documents';
const REQUEST_TIMEOUT_MS = 30_000;

// Track pending requests to prevent duplicate concurrent requests
const pendingRequests = new Map<string, Promise<unknown>>();

export function withRequestTimeout(init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS): RequestInit {
  if (typeof AbortSignal.timeout !== 'function') {
    return init;
  }

  // On older browsers keep explicit cancellation rather than overwrite it
  // with a deadline the caller cannot stop.
  if (init.signal && typeof AbortSignal.any !== 'function') return init;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal };
}

function encodeDocumentNameHeader(name: string) {
  return encodeURIComponent(name);
}

function createContentUrl(documentId: string, options?: ReadDocumentOptions) {
  const params = new URLSearchParams();

  if (options?.markOpened !== undefined) {
    params.set('markOpened', options.markOpened ? 'true' : 'false');
  }

  const query = params.toString();
  return `${DOCUMENTS_API_PATH}/${documentId}/content${query ? `?${query}` : ''}`;
}

/** Error carrying the HTTP status, so callers react to a 409 instead of matching its message. */
export class DocumentApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'DocumentApiError';
    this.status = status;
  }
}

export async function readErrorMessage(response: Response) {
  const fallback = `Request failed with status ${response.status}.`;

  try {
    const text = await response.text();
    if (!text) {
      return fallback;
    }

    try {
      const payload = JSON.parse(text) as { message?: unknown };
      return typeof payload.message === 'string' && payload.message ? payload.message : text;
    } catch {
      return text;
    }
  } catch {
    return fallback;
  }
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new DocumentApiError(await readErrorMessage(response), response.status);
  }

  try {
    return (await response.json()) as T;
  } catch (error) {
    throw new Error('The server returned an unexpected response.', { cause: error });
  }
}

/**
 * Deduplicates concurrent requests to the same endpoint.
 * If a request to the same key is already pending, returns the existing promise.
 */
async function dedupeRequest<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const pending = pendingRequests.get(key);
  if (pending) {
    return pending as Promise<T>;
  }

  const promise = fetcher().finally(() => {
    pendingRequests.delete(key);
  });

  pendingRequests.set(key, promise);
  return promise;
}

export type AuthSessionUser = {
  id: string;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
  isAnonymous: boolean;
  createdAt: string;
};

export type AuthProvider = {
  id: string;
  label: string;
};

export type AuthSession = {
  authRequired: boolean;
  needsSetup: boolean;
  authenticated: boolean;
  user?: AuthSessionUser;
  providers?: AuthProvider[];
  recoveryGuestId?: string;
};

export async function readAuthSession() {
  return dedupeRequest('auth-session', async () => {
    const response = await fetch('/api/auth/session', withRequestTimeout({ cache: 'no-store' }));
    return readJson<AuthSession>(response);
  });
}

export async function loginWithPassphrase(passphrase: string) {
  const response = await fetch('/api/auth/login', withRequestTimeout({
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify({ passphrase }),
  }));

  if (!response.ok) {
    throw new DocumentApiError(await readErrorMessage(response), response.status);
  }
}

export async function claimInstanceWithPassphrase(passphrase: string) {
  const response = await fetch('/api/auth/setup', withRequestTimeout({
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify({ passphrase }),
  }));

  if (!response.ok) {
    throw new DocumentApiError(await readErrorMessage(response), response.status);
  }
}

export async function logout() {
  const response = await fetch('/api/auth/logout', withRequestTimeout({ method: 'POST' }));
  if (!response.ok) {
    throw new DocumentApiError('Sign out failed.', response.status);
  }
}

/** Downloads the account export as JSON text. */
export async function exportAccount() {
  const response = await fetch('/api/account/export', withRequestTimeout());
  if (!response.ok) {
    throw new DocumentApiError('Account export failed.', response.status);
  }
  return response.text();
}

/** Deletes the signed-in account and all of its documents. */
export async function deleteAccount() {
  const response = await fetch('/api/account', withRequestTimeout({ method: 'DELETE' }));
  if (!response.ok) {
    throw new DocumentApiError('Account deletion failed.', response.status);
  }
}

export async function listDocuments() {
  return dedupeRequest('list-documents', async () => {
    const response = await fetch(DOCUMENTS_API_PATH, withRequestTimeout());
    return readJson<SavedDocumentSummary[]>(response);
  });
}

export async function listDocumentVersions(documentId: string) {
  return dedupeRequest(`list-versions-${documentId}`, async () => {
    const response = await fetch(
      `${DOCUMENTS_API_PATH}/${documentId}/versions`,
      withRequestTimeout(),
    );
    return readJson<SavedDocumentVersionSummary[]>(response);
  });
}

export async function saveDocument({ id, name, buffer, revision }: SaveDocumentInput) {
  const response = await fetch(id ? `${DOCUMENTS_API_PATH}/${id}` : DOCUMENTS_API_PATH, withRequestTimeout({
    method: id ? 'PUT' : 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-document-name': encodeDocumentNameHeader(name),
      ...(id && revision ? { 'if-match': `"${revision}"` } : {}),
    },
    body: buffer,
  }));

  return readJson<SavedDocumentSummary>(response);
}

export async function renameDocument(documentId: string, name: string) {
  const response = await fetch(`${DOCUMENTS_API_PATH}/${documentId}`, withRequestTimeout({
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name }),
  }));

  return readJson<SavedDocumentSummary>(response);
}

export async function deleteDocument(documentId: string) {
  const response = await fetch(`${DOCUMENTS_API_PATH}/${documentId}`, withRequestTimeout({
    method: 'DELETE',
  }));

  if (!response.ok) {
    throw new DocumentApiError(await readErrorMessage(response), response.status);
  }
}

export async function listTrash() {
  return dedupeRequest('list-trash', async () => {
    const response = await fetch(`${DOCUMENTS_API_PATH}/trash`, withRequestTimeout());
    return readJson<SavedDocumentSummary[]>(response);
  });
}

export async function restoreDocument(documentId: string) {
  const response = await fetch(`${DOCUMENTS_API_PATH}/${documentId}/restore`, withRequestTimeout({
    method: 'POST',
  }));

  return readJson<SavedDocumentSummary>(response);
}

export async function purgeDocument(documentId: string) {
  const response = await fetch(`${DOCUMENTS_API_PATH}/${documentId}/purge`, withRequestTimeout({
    method: 'DELETE',
  }));

  if (!response.ok) {
    throw new DocumentApiError(await readErrorMessage(response), response.status);
  }
}

export async function readDocumentContent(documentId: string, options?: ReadDocumentOptions) {
  const markOpened = options?.markOpened === true ? 'opened' : 'plain';
  return dedupeRequest(`read-content-${documentId}-${markOpened}`, async () => {
    const response = await fetch(createContentUrl(documentId, options), withRequestTimeout());
    if (!response.ok) {
      throw new DocumentApiError(await readErrorMessage(response), response.status);
    }

    return response.arrayBuffer();
  });
}

export async function readDocumentVersionContent(documentId: string, versionId: string) {
  return dedupeRequest(`read-version-${documentId}-${versionId}`, async () => {
    const response = await fetch(
      `${DOCUMENTS_API_PATH}/${documentId}/versions/${versionId}/content`,
      withRequestTimeout(),
    );
    if (!response.ok) {
      throw new DocumentApiError(await readErrorMessage(response), response.status);
    }

    return response.arrayBuffer();
  });
}

export async function duplicateDocument(documentId: string) {
  const response = await fetch(`${DOCUMENTS_API_PATH}/${documentId}/duplicate`, withRequestTimeout({
    method: 'POST',
  }));

  return readJson<SavedDocumentSummary>(response);
}

export async function compareDocumentVersions(documentId: string, fromVersionId: string, toVersionId: string) {
  const params = new URLSearchParams({ from: fromVersionId, to: toVersionId });
  const response = await fetch(`${DOCUMENTS_API_PATH}/${encodeURIComponent(documentId)}/compare?${params}`, withRequestTimeout());
  return readJson<{ added: string[]; removed: string[] }>(response);
}
