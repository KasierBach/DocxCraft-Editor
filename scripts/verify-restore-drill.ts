import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';

import { resolveAppConfig } from '../server/config.ts';
import { createDocumentStoreFromConfig } from '../server/storeFactory.ts';
import { runPostgresBackup } from './backup-postgres.ts';

async function docx(text: string) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function main() {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error('TEST_DATABASE_URL must identify the local restore test database.');
  const target = new URL(databaseUrl);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) || target.port !== '5434' || target.pathname !== '/docxcraft_test') {
    throw new Error('Restore fixture requires local docxcraft_test on port 5434.');
  }
  const root = await mkdtemp(join(tmpdir(), 'docxcraft-restore-fixture-'));
  const blobDir = join(root, 'blobs');
  const { store, prisma } = createDocumentStoreFromConfig(resolveAppConfig({
    DOCUMENT_STORE: 'postgres', DATABASE_URL: databaseUrl, BLOB_DIR: blobDir,
  }));
  let id: string | undefined;
  try {
    const first = await store.saveNewDocument({ name: 'Restore drill.docx', buffer: await docx('Original DOCX from the restore drill') });
    id = first.id;
    await store.updateDocument(id, {
      name: first.name, buffer: await docx('Latest DOCX from the restore drill'), expectedRevision: first.revision,
    });
    await runPostgresBackup({ databaseUrl, blobDir, documentId: id, output: join(root, 'backup.sql'), drill: true });
  } finally {
    try {
      if (id) {
        await store.deleteDocument(id);
        await store.purgeDocument(id);
        await store.cleanupPendingBlobs?.();
      }
    } finally {
      await prisma?.$disconnect();
      await rm(root, { recursive: true, force: true });
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
