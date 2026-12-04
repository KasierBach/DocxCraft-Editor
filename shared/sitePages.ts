export const SITE_PATHS = {
  app: '/app',
  library: '/documents',
  settings: '/settings',
  landing: '/',
  setup: '/setup',
  signin: '/login',
  signup: '/signup',
  privacy: '/privacy',
  terms: '/terms',
  docs: '/docs',
  changelog: '/changelog',
} as const;

export type SitePage = keyof typeof SITE_PATHS;

export const SITE_PAGES: Record<SitePage, { title: string; description: string; indexable: boolean }> = {
  landing: { title: 'DocxCraft Editor — Edit .docx files in your browser', description: 'Edit Word documents in your browser with version history, recovery drafts, and a self-hostable workspace.', indexable: true },
  docs: { title: 'Documentation · DocxCraft', description: 'Learn how to run DocxCraft, configure a workspace, and manage your documents and backups.', indexable: true },
  changelog: { title: 'Changelog · DocxCraft', description: 'Browse DocxCraft releases and changes to the Word document editor.', indexable: true },
  privacy: { title: 'Privacy Policy · DocxCraft', description: 'Read how DocxCraft stores documents, recovery drafts, account data, and requests sent to an AI provider.', indexable: true },
  terms: { title: 'Terms of Use · DocxCraft', description: 'Read the terms for using a DocxCraft editor instance.', indexable: true },
  app: { title: 'Document editor · DocxCraft', description: 'Open the DocxCraft document editor.', indexable: false },
  library: { title: 'My documents · DocxCraft', description: 'Open the document library.', indexable: false },
  settings: { title: 'Settings · DocxCraft', description: 'Manage your workspace settings.', indexable: false },
  setup: { title: 'Set up DocxCraft', description: 'Set up this DocxCraft instance.', indexable: false },
  signin: { title: 'Sign in · DocxCraft', description: 'Sign in to your DocxCraft workspace.', indexable: false },
  signup: { title: 'Sign up · DocxCraft', description: 'Create an account for DocxCraft.', indexable: false },
};

export const MISSING_SITE_PAGE = {
  title: 'Page not found · DocxCraft',
  description: 'The requested DocxCraft page could not be found.',
  indexable: false,
};

export function resolveSitePage(pathname: string): SitePage | undefined {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (/^\/settings\/[^/]+$/.test(path)) return 'settings';
  return (Object.keys(SITE_PATHS) as SitePage[]).find((key) => SITE_PATHS[key] === path);
}
