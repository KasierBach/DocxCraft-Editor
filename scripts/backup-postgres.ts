import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { resolveAppConfig } from '../server/config.ts';
import { createDocumentStoreFromConfig } from '../server/storeFactory.ts';

type CommandResult = { stdout: string; stderr: string };

function run(command: string, args: string[], input?: string): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'pipe', windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} exited with ${code}: ${stderr || stdout}`));
    });
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

function withDatabase(databaseUrl: string, name: string) {
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

function readFlag(name: string) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function resolveTool(name: 'pg_dump' | 'psql') {
  const configured = process.env[name === 'pg_dump' ? 'PG_DUMP_BIN' : 'PSQL_BIN'];
  if (configured) return configured;
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramW6432, process.env.ProgramFiles].filter(
      (value): value is string => Boolean(value),
    );
    const candidate = roots
      .flatMap((root) => [18, 17, 16, 15].map((version) => path.join(root, 'PostgreSQL', String(version), 'bin', `${name}.exe`)))
      .find((value) => existsSync(value));
    if (candidate) return candidate;
  }
  return process.platform === 'win32' ? `${name}.exe` : name;
}

async function documentSnapshot(databaseUrl: string, blobDir: string, documentId?: string) {
  const { store, prisma } = createDocumentStoreFromConfig(resolveAppConfig({
    DOCUMENT_STORE: 'postgres', DATABASE_URL: databaseUrl, BLOB_DIR: blobDir,
  }));
  try {
    const document = await prisma!.document.findFirstOrThrow({
      where: { id: documentId, deletedAt: null, versionCount: { gte: 2 } },
      select: { id: true, name: true },
    });
    const versions = await store.listDocumentVersions(document.id);
    const snapshot = [];
    for (const version of versions) {
      const { buffer } = await store.readDocumentVersionRecord(document.id, version.id);
      snapshot.push({ id: version.id, hash: createHash('sha256').update(buffer).digest('hex') });
    }
    const latest = await store.readDocument(document.id);
    return { ...document, versions: snapshot, latestHash: createHash('sha256').update(latest).digest('hex') };
  } finally {
    await prisma?.$disconnect();
  }
}

export async function runPostgresBackup({ databaseUrl, output, blobDir, drill, documentId }: {
  databaseUrl: string;
  output: string;
  blobDir?: string;
  drill?: boolean;
  documentId?: string;
}) {
  const archivedBlobs = `${output}.blobs`;
  if (existsSync(output) || (blobDir && existsSync(archivedBlobs))) {
    throw new Error('Choose a new backup destination.');
  }
  await mkdir(path.dirname(output), { recursive: true });
  await run(resolveTool('pg_dump'), ['--dbname', databaseUrl, '--no-owner', '--no-privileges', '--file', output]);
  if (blobDir) await cp(blobDir, archivedBlobs, { recursive: true, errorOnExist: true, force: false });
  console.log(`Backup written to ${path.resolve(output)}`);

  if (!drill) return;

  const drillName = `docxcraft_restore_drill_${process.pid}_${randomUUID().slice(0, 8)}`;
  const maintenanceUrl = withDatabase(databaseUrl, 'postgres');
  const drillUrl = withDatabase(databaseUrl, drillName);
  const drillDir = await mkdtemp(path.join(tmpdir(), 'docxcraft-restore-'));
  let databaseCreated = false;

  try {
    const expected = blobDir ? await documentSnapshot(databaseUrl, blobDir, documentId) : null;
    await run(resolveTool('psql'), [
      '--dbname',
      maintenanceUrl,
      '--no-psqlrc',
      '--set',
      'ON_ERROR_STOP=1',
      '--command',
      `CREATE DATABASE "${drillName}"`,
    ]);
    databaseCreated = true;
    await run(resolveTool('psql'), [
      '--dbname',
      drillUrl,
      '--no-psqlrc',
      '--set',
      'ON_ERROR_STOP=1',
      '--file',
      output,
    ]);
    const result = await run(resolveTool('psql'), [
      '--dbname',
      drillUrl,
      '--tuples-only',
      '--no-psqlrc',
      '--set',
      'ON_ERROR_STOP=1',
      '--command',
      'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = \'public\'',
    ]);
    const tables = Number(result.stdout.trim());
    if (!Number.isInteger(tables) || tables <= 0) throw new Error('No tables were restored.');
    if (expected) {
      const restoredBlobs = path.join(drillDir, 'blobs');
      await cp(archivedBlobs, restoredBlobs, { recursive: true, errorOnExist: true, force: false });
      const restored = await documentSnapshot(drillUrl, restoredBlobs, expected.id);
      if (JSON.stringify(restored) !== JSON.stringify(expected)) {
        throw new Error('Restored document or version bytes differ from the original snapshot.');
      }
      console.log(`Restore drill passed: ${tables} public tables, current DOCX, and ${restored.versions.length} matching version files.`);
    } else {
      console.log(`Restore drill passed: ${tables} public tables restored.`);
    }
  } finally {
    try {
      if (databaseCreated) {
        await run(resolveTool('psql'), [
          '--dbname', maintenanceUrl, '--no-psqlrc', '--set', 'ON_ERROR_STOP=1',
          '--command', `DROP DATABASE "${drillName}" WITH (FORCE)`,
        ]);
      }
    } finally {
      await rm(drillDir, { recursive: true, force: true });
    }
  }
}

async function main() {
  const databaseUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Set TEST_DATABASE_URL or DATABASE_URL before creating a backup.');
  const output = readFlag('--output') ??
    path.join('backups', `docxcraft-${new Date().toISOString().replace(/[:.]/g, '-')}.sql`);
  await runPostgresBackup({
    databaseUrl,
    output,
    blobDir: readFlag('--blob-dir'),
    drill: process.argv.includes('--drill'),
    documentId: readFlag('--document-id'),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
