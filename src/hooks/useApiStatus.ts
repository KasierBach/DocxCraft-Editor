import { useCallback, useEffect, useState } from 'react';

import { withRequestTimeout } from '../lib/documentApi';

export type ApiStatus = 'checking' | 'connected' | 'unavailable' | 'offline';

type UseApiStatusOptions = {
  readyUrl?: string;
  pollIntervalMs?: number;
};

const HEALTH_CHECK_TIMEOUT_MS = 5_000;

export function useApiStatus({
  readyUrl = '/api/ready',
  pollIntervalMs = 15000,
}: UseApiStatusOptions = {}) {
  const [status, setStatus] = useState<ApiStatus>('checking');
  const [apiVersion, setApiVersion] = useState<string | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const response = await fetch(
        readyUrl,
        withRequestTimeout({ cache: 'no-store' }, HEALTH_CHECK_TIMEOUT_MS),
      );
      const payload = (await response.json()) as { apiVersion?: string };
      setApiVersion(payload.apiVersion ?? null);
      const nextStatus = response.ok ? 'connected' : 'unavailable';
      setStatus(nextStatus);
      return nextStatus;
    } catch {
      setApiVersion(null);
      setStatus('offline');
      return 'offline' as const;
    }
  }, [readyUrl]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- refreshStatus updates state after the health request settles.
    void refreshStatus();

    const intervalId = window.setInterval(() => {
      void refreshStatus();
    }, pollIntervalMs);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [pollIntervalMs, refreshStatus]);

  return {
    status,
    apiVersion,
    refreshStatus,
  };
}
