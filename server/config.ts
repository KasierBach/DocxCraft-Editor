import path from 'node:path';
import { isIP } from 'node:net';

import { z } from 'zod';

const aiEndpoint = z.string().trim().pipe(z.url({ protocol: /^https?$/ })).refine((value) => {
  const url = URL.parse(value);
  return url !== null && !url.username && !url.password && !url.search && !url.hash;
}, 'Use an HTTP(S) base URL without credentials, query, or fragment.');
const aiProvidersSchema = z.array(z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  apiKey: z.string().trim().min(1),
  baseUrl: aiEndpoint,
  models: z.array(z.string().trim().min(1).max(160)).min(1),
})).min(1).refine((providers) => new Set(providers.map((provider) => provider.id)).size === providers.length);

export type AiProviderConfig = z.infer<typeof aiProvidersSchema>[number];

const AppConfigSchema = z.object({
  DOCUMENT_STORE: z.enum(['file', 'postgres']).default('file'),
  DATABASE_URL: z.string().min(1).optional(),
  DATA_DIR: z.string().min(1).optional(),
  BLOB_DIR: z.string().min(1).optional(),
  APP_BASE_URL: z.string().url().optional(),
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  GITHUB_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().optional(),
  MAX_DOCUMENTS_PER_USER: z.coerce.number().int().positive().optional(),
  MAX_STORAGE_BYTES_PER_USER: z.coerce.number().int().positive().optional(),
  AI_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  AI_API_KEY: z.string().min(1).optional(),
  AI_PROVIDER: z.string().min(1).default('openai-compatible'),
  AI_BASE_URL: aiEndpoint.optional(),
  AI_MODEL: z.string().min(1).default('gpt-4o-mini'),
  AI_PROVIDERS: z.string().optional(),
  AI_MAX_REQUESTS_PER_HOUR: z.coerce.number().int().positive().default(30),
  ERROR_TRACKING_URL: z.string().url().optional(),
  TRUSTED_PROXY_IPS: z.string().transform((value) => value.split(',').map((entry) => entry.trim()))
    .refine((entries) => entries.every((entry) => {
      const [address, prefix, extra] = entry.split('/');
      const version = isIP(address);
      return version !== 0 && extra === undefined && (prefix === undefined ||
        (/^[1-9]\d*$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128)));
    }), 'Use a comma-separated list of explicit proxy IP addresses or CIDRs.').optional(),
});

export const DEFAULT_MAX_DOCUMENTS_PER_USER = 100;
export const DEFAULT_MAX_STORAGE_BYTES_PER_USER = 100 * 1024 * 1024;

export type DocumentStoreDriver = 'file' | 'postgres';

export type OAuthClientConfig = {
  clientId: string;
  clientSecret: string;
};

export type AuthConfig = {
  baseUrl?: string;
  sessionTtlMs: number;
  google?: OAuthClientConfig;
  github?: OAuthClientConfig;
};

export type AppConfig = {
  documentStore: DocumentStoreDriver;
  databaseUrl?: string;
  dataDir: string;
  blobDir: string;
  auth: AuthConfig;
  quotas: { maxDocuments: number; maxStorageBytes: number };
  ai: {
    enabled: boolean;
    apiKey?: string;
    provider: string;
    baseUrl: string;
    model: string;
    providers?: AiProviderConfig[];
    maxRequestsPerHour: number;
  };
  errorTrackingUrl?: string;
  trustedProxyIps?: string[];
};

function readOAuthClient(
  clientId: string | undefined,
  clientSecret: string | undefined,
): OAuthClientConfig | undefined {
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

/**
 * Resolves and validates the persistence configuration at boot. A bad value
 * fails fast here instead of surfacing on the first request.
 */
export function resolveAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // Treat blank values as unset so an empty placeholder in .env (e.g. an
  // unfilled OAuth secret) does not fail validation.
  const populated = Object.fromEntries(
    Object.entries(env).filter(([, value]) => typeof value !== 'string' || value.trim() !== ''),
  );

  const parsed = AppConfigSchema.safeParse(populated);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const { DOCUMENT_STORE, DATABASE_URL, DATA_DIR, BLOB_DIR } = parsed.data;
  if (DOCUMENT_STORE === 'postgres' && !DATABASE_URL) {
    throw new Error(
      'Invalid environment configuration: DATABASE_URL is required when DOCUMENT_STORE=postgres.',
    );
  }

  let providers: AiProviderConfig[] | undefined;
  if (parsed.data.AI_PROVIDERS) {
    try {
      providers = aiProvidersSchema.parse(JSON.parse(parsed.data.AI_PROVIDERS));
    } catch {
      throw new Error('Invalid environment configuration: AI_PROVIDERS must list unique provider IDs with a key, HTTP(S) base URL and allowed models.');
    }
  } else if (parsed.data.AI_ENABLED && parsed.data.AI_API_KEY && parsed.data.AI_PROVIDER !== 'openai-compatible' && !parsed.data.AI_BASE_URL) {
    throw new Error('Invalid environment configuration: AI_BASE_URL is required for a custom AI_PROVIDER.');
  }

  const dataDir = DATA_DIR ?? path.join(process.cwd(), 'data', 'documents');
  return {
    documentStore: DOCUMENT_STORE,
    databaseUrl: DATABASE_URL,
    dataDir,
    blobDir: BLOB_DIR ?? path.join(path.dirname(dataDir), 'blobs'),
    auth: {
      baseUrl: parsed.data.APP_BASE_URL,
      sessionTtlMs: (parsed.data.SESSION_TTL_DAYS ?? 30) * 24 * 60 * 60 * 1000,
      google: readOAuthClient(parsed.data.GOOGLE_CLIENT_ID, parsed.data.GOOGLE_CLIENT_SECRET),
      github: readOAuthClient(parsed.data.GITHUB_CLIENT_ID, parsed.data.GITHUB_CLIENT_SECRET),
    },
    quotas: {
      maxDocuments: parsed.data.MAX_DOCUMENTS_PER_USER ?? DEFAULT_MAX_DOCUMENTS_PER_USER,
      maxStorageBytes:
        parsed.data.MAX_STORAGE_BYTES_PER_USER ?? DEFAULT_MAX_STORAGE_BYTES_PER_USER,
    },
    ai: {
      enabled: parsed.data.AI_ENABLED && Boolean(providers?.length || parsed.data.AI_API_KEY),
      apiKey: parsed.data.AI_API_KEY,
      provider: parsed.data.AI_PROVIDER,
      baseUrl: parsed.data.AI_BASE_URL ?? 'https://api.openai.com/v1',
      model: parsed.data.AI_MODEL,
      providers,
      maxRequestsPerHour: parsed.data.AI_MAX_REQUESTS_PER_HOUR,
    },
    errorTrackingUrl: parsed.data.ERROR_TRACKING_URL,
    trustedProxyIps: parsed.data.TRUSTED_PROXY_IPS,
  };
}
