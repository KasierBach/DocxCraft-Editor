import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { checkBundle, checkEditorBundle } from '../check-bundle';

describe('initial JavaScript budget', () => {
  const manifest = {
    'index.html': { file: 'entry.js', isEntry: true, imports: ['shared'], dynamicImports: ['editor'] },
    shared: { file: 'shared.js', imports: ['index.html'] },
    editor: { file: 'editor.js' },
  };
  const assets: Record<string, Buffer> = {
    'entry.js': Buffer.from('public entry'),
    'shared.js': Buffer.from('shared runtime'),
  };

  it('counts static dependencies once and excludes lazy editor downloads', () => {
    const result = checkBundle(manifest, (file) => assets[file]);
    expect(result.files).toEqual(['entry.js', 'shared.js']);
    expect(result.bytes).toBe(gzipSync(assets['entry.js']).length + gzipSync(assets['shared.js']).length);
  });

  it('fails when compressed JavaScript exceeds the budget', () => {
    expect(() => checkBundle(manifest, (file) => assets[file], 1)).toThrow('exceeds');
  });

  it('accepts an exact budget boundary', () => {
    const bytes = checkBundle(manifest, (file) => assets[file]).bytes;
    expect(checkBundle(manifest, (file) => assets[file], bytes).bytes).toBe(bytes);
  });

  it('rejects incomplete build manifests instead of reporting a false zero', () => {
    expect(() => checkBundle({}, (file) => assets[file])).toThrow('index.html');
    expect(() => checkBundle({ 'index.html': { file: 'entry.js', imports: ['missing'] } },
      (file) => assets[file])).toThrow('missing');
  });

  it('checks the additional static editor download without counting shared entry files twice', () => {
    const editorManifest = { ...manifest, 'src/App.tsx': { file: 'editor.js', imports: ['shared'] } };
    const editor = Buffer.from('lazy editor');
    const readAsset = (file: string) => file === 'editor.js' ? editor : assets[file];
    const result = checkEditorBundle(editorManifest, readAsset);
    expect(result).toEqual({ bytes: gzipSync(editor).length, files: ['editor.js'] });
    expect(() => checkEditorBundle(editorManifest, readAsset, 1)).toThrow('Additional editor JavaScript');
  });
});
