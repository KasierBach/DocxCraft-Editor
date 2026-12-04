import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { patchEditorShortcuts } from '../patch-editor-shortcuts';

const roots: string[] = [];
const original = 'let h=T=>{if((T.ctrlKey||T.metaKey)&&T.key==="z"&&!T.shiftKey){T.preventDefault(),E();return}if((T.ctrlKey||T.metaKey)&&T.key==="y"||(T.ctrlKey||T.metaKey)&&T.key==="z"&&T.shiftKey){T.preventDefault(),p();return}}';
const bidiOriginal = 'onSchemaReady(n){let{manager:t}=n;return {plugins:[new Plugin({props:{handleKeyDown(e,r){if(r.key!=="Shift"||!(r.metaKey||r.ctrlKey))return  false;let o=t.getCommands();return r.code==="ShiftLeft"?(r.preventDefault(),o.setLtr()(e.state,e.dispatch),true):r.code==="ShiftRight"?(r.preventDefault(),o.setRtl()(e.state,e.dispatch),true):false}}})]}}';
const saveOriginal = 'let b=useRef(null),i=useRef(null),f=useCallback(async S=>{if(!e.current)return null;try{let v=e.current.getDocument(),P=t.current?.getDocument();P?.package?.document&&(v.package.document.content=P.package.document.content),v.package.document.comments=r,injectReplyRangeMarkers(v.package.document.content,r),injectTCReplyRangeMarkers(v.package.document.content,r);let k=S?.selective!==!1,E=t.current?.getView(),I;if(k&&E){let M=E.state,H=r.some(O=>O.parentId!=null);I={selective:{changedParaIds:getChangedParagraphIds(M),structuralChange:hasStructuralChanges(M)||H,hasUntrackedChanges:hasUntrackedChanges(M)}};}let w=await e.current.toBuffer(I);return E&&E.dispatch(clearTrackedChanges(E.state)),d?.(w),w}catch(v){return s?.(ar(v,"Failed to save document")),null}},[e,t,r,d,s])';

async function fixture(version = '1.9.0', handler = original) {
  const root = await mkdtemp(join(tmpdir(), 'docxcraft-sdk-patch-'));
  roots.push(root);
  const sdk = join(root, 'node_modules/@eigenpal/docx-editor-react');
  await mkdir(join(sdk, 'dist'), { recursive: true });
  await writeFile(join(sdk, 'package.json'), JSON.stringify({ version }));
  const bundle = join(sdk, 'dist/chunk-BWGNQQOL.mjs');
  await writeFile(bundle, `const E=globalThis.undo,p=globalThis.redo;${handler};globalThis.handle=h;`);
  const titleBar = join(sdk, 'dist/chunk-Z3X4KBNE.mjs');
  await writeFile(titleBar, 'role:"menubar","aria-label":e("titleBar.menuBarAriaLabel")');
  const saveBundle = join(sdk, 'dist/index.mjs');
  await writeFile(saveBundle, `${saveOriginal};globalThis.save=f;`);
  const agents = join(root, 'node_modules/@eigenpal/docx-editor-agents');
  await mkdir(join(agents, 'dist'), { recursive: true });
  await writeFile(join(agents, 'package.json'), JSON.stringify({ version: '1.9.0' }));
  const agentPanel = join(agents, 'dist/react.mjs');
  await writeFile(agentPanel, '"aria-hidden":o,"data-testid":"agent-panel"');
  const core = join(root, 'node_modules/@eigenpal/docx-editor-core');
  await mkdir(join(core, 'dist'), { recursive: true });
  await writeFile(join(core, 'package.json'), JSON.stringify({ version: '1.9.0' }));
  const coreBundle = join(core, 'dist/chunk-EHNE3TOH.mjs');
  await writeFile(coreBundle, `globalThis.extension={${bidiOriginal}};`);
  return { root, bundle, coreBundle, titleBar, agentPanel, saveBundle };
}

afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

describe('version-scoped SDK shortcut patch', () => {
  it('serializes DOCX exports and keeps edits made during an older export tracked', async () => {
    const { root, saveBundle } = await fixture();
    await patchEditorShortcuts(root);
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    let releaseFirst!: () => void;
    const held = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const view = { state: { doc: { content: 'First edit' } }, dispatch: vi.fn() };
    const agentDocument = { package: { document: { content: '' } } };
    const toBuffer = vi.fn(async () => agentDocument.package.document.content)
      .mockImplementationOnce(async () => {
        const exported = agentDocument.package.document.content;
        notifyStarted();
        await held;
        return exported;
      });
    const context = {
      save: (): Promise<string> => Promise.resolve(''),
      e: { current: { getDocument: () => agentDocument, toBuffer } },
      t: { current: { getView: () => view, getDocument: () => ({ package: { document: view.state.doc } }) } },
      r: [], d: undefined, s: undefined,
      useRef: (current: unknown) => ({ current }), useCallback: (callback: unknown) => callback,
      injectReplyRangeMarkers: vi.fn(), injectTCReplyRangeMarkers: vi.fn(),
      getChangedParagraphIds: () => new Set(['P1']), hasStructuralChanges: () => false, hasUntrackedChanges: () => false,
      clearTrackedChanges: (state: typeof view.state) => state.doc,
    };
    runInNewContext(await readFile(saveBundle, 'utf8'), context);
    const first = context.save();
    await started;
    view.state = { doc: { content: 'First edit and later edit' } };
    const second = context.save();
    expect(toBuffer).toHaveBeenCalledTimes(1);
    releaseFirst();
    await expect(first).resolves.toBe('First edit');
    await expect(second).resolves.toBe('First edit and later edit');
    expect(view.dispatch).toHaveBeenCalledExactlyOnceWith(view.state.doc);
  });

  it('does not change paragraph direction for Ctrl+Shift+Z or another longer shortcut', async () => {
    const { root, coreBundle } = await fixture();
    await patchEditorShortcuts(root);
    const directions: string[] = [];
    const context = {
      Plugin: class {
        spec: { props: Record<string, unknown> };
        constructor(spec: { props: Record<string, unknown> }) { this.spec = spec; }
      },
      extension: { onSchemaReady: (_context: unknown): { plugins: Array<{ spec: { props: { handleKeyDown(view: unknown, event: unknown): boolean; handleDOMEvents?: { keyup(view: unknown, event: unknown): boolean; blur(): boolean } } } }> } => ({ plugins: [] }) },
    };
    runInNewContext(await readFile(coreBundle, 'utf8'), context);
    const manager = { getCommands: () => ({ setLtr: () => () => directions.push('ltr'), setRtl: () => () => directions.push('rtl') }) };
    const props = context.extension.onSchemaReady({ manager }).plugins[0].spec.props;
    const view = { editable: true };
    const event = (key: string, code = key) => ({ key, code, ctrlKey: true, shiftKey: true, preventDefault: vi.fn() });
    for (const key of ['Z', 'L']) {
      props.handleKeyDown(view, event('Shift', 'ShiftLeft'));
      expect(directions, 'the modifier prefix must not create an undoable direction change').toEqual([]);
      props.handleKeyDown(view, event(key));
      props.handleDOMEvents?.keyup(view, event(key));
      props.handleDOMEvents?.keyup(view, event('Shift', 'ShiftLeft'));
    }
    expect(directions).toEqual([]);
    for (const code of ['ShiftLeft', 'ShiftRight']) {
      props.handleKeyDown(view, event('Shift', code));
      expect(directions).toHaveLength(code === 'ShiftLeft' ? 0 : 1);
      props.handleDOMEvents?.keyup(view, event('Shift', code));
    }
    expect(directions).toEqual(['ltr', 'rtl']);
    props.handleKeyDown(view, event('Shift', 'ShiftRight'));
    props.handleDOMEvents?.blur();
    props.handleDOMEvents?.keyup(view, event('Shift', 'ShiftRight'));
    expect(directions).toEqual(['ltr', 'rtl']);
    props.handleKeyDown(view, event('Shift', 'ShiftRight'));
    props.handleDOMEvents?.keyup(view, event('Control'));
    props.handleDOMEvents?.keyup(view, event('Shift', 'ShiftRight'));
    expect(directions).toEqual(['ltr', 'rtl', 'rtl']);
    props.handleKeyDown(view, event('Shift', 'ShiftRight'));
    props.handleDOMEvents?.keyup({ editable: false }, event('Shift', 'ShiftRight'));
    expect(directions).toEqual(['ltr', 'rtl', 'rtl']);
  });

  it('preflights the core target before changing the React handler', async () => {
    const { root, bundle, coreBundle } = await fixture();
    const before = await readFile(bundle, 'utf8');
    await writeFile(coreBundle, 'unexpected upstream bidi handler');
    await expect(patchEditorShortcuts(root)).rejects.toThrow('Recheck the SDK shortcut patch');
    expect(await readFile(bundle, 'utf8')).toBe(before);
    expect(await readFile(coreBundle, 'utf8')).toBe('unexpected upstream bidi handler');
  });
  it('makes the real handler recognize physical uppercase Shift+Z exactly once, preserving undo and Ctrl+Y', async () => {
    const { root, bundle } = await fixture();
    await patchEditorShortcuts(root);
    const undo = vi.fn();
    const redo = vi.fn();
    const context = { undo, redo, handle: (_event: unknown) => {} };
    runInNewContext(await readFile(bundle, 'utf8'), context);
    const preventDefault = vi.fn();
    context.handle({ key: 'Z', ctrlKey: true, shiftKey: true, preventDefault });
    expect(redo).toHaveBeenCalledTimes(1);
    expect(undo).not.toHaveBeenCalled();
    context.handle({ key: 'z', metaKey: true, shiftKey: false, preventDefault });
    context.handle({ key: 'y', ctrlKey: true, shiftKey: false, preventDefault });
    expect(undo).toHaveBeenCalledTimes(1);
    expect(redo).toHaveBeenCalledTimes(2);
    expect(preventDefault).toHaveBeenCalledTimes(3);
  });

  it('is idempotent across install and Docker build entry points', async () => {
    const { root, bundle, coreBundle, titleBar, agentPanel } = await fixture();
    await patchEditorShortcuts(root);
    const patched = await readFile(bundle, 'utf8');
    const patchedCore = await readFile(coreBundle, 'utf8');
    await patchEditorShortcuts(root);
    expect(await readFile(bundle, 'utf8')).toBe(patched);
    expect(await readFile(coreBundle, 'utf8')).toBe(patchedCore);
    expect(await readFile(titleBar, 'utf8')).toContain('role:"group"');
    expect(await readFile(agentPanel, 'utf8')).toContain('"aria-hidden":o,inert:o');
  });

  it('does not run document history again after ProseMirror already handled undo or redo', async () => {
    const { root, bundle } = await fixture();
    await patchEditorShortcuts(root);
    const undo = vi.fn();
    const redo = vi.fn();
    const context = { undo, redo, handle: (_event: unknown) => {} };
    runInNewContext(await readFile(bundle, 'utf8'), context);
    const preventDefault = vi.fn();
    for (const [key, shiftKey] of [['z', false], ['y', false], ['Z', true]]) {
      context.handle({ key, shiftKey, ctrlKey: true, defaultPrevented: true, preventDefault });
    }
    expect(undo).not.toHaveBeenCalled();
    expect(redo).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('invalidates only the generated Vite cache when applying the patch', async () => {
    const { root } = await fixture();
    const cache = join(root, 'node_modules/.vite');
    await mkdir(cache);
    await writeFile(join(cache, 'cached-editor.js'), 'old handler');
    await patchEditorShortcuts(root);
    await expect(readFile(join(cache, 'cached-editor.js'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['1.9.1', '2.0.0'])('refuses unsupported SDK %s without writing', async (version) => {
    const { root, bundle } = await fixture(version);
    const before = await readFile(bundle, 'utf8');
    await expect(patchEditorShortcuts(root)).rejects.toThrow('Recheck the SDK shortcut patch');
    expect(await readFile(bundle, 'utf8')).toBe(before);
  });

  it.each(['unexpected vendor handler', `${original};${original}`])('refuses changed or duplicated target without writing', async (handler) => {
    const { root, bundle } = await fixture('1.9.0', handler);
    const before = await readFile(bundle, 'utf8');
    await expect(patchEditorShortcuts(root)).rejects.toThrow('Recheck the SDK shortcut patch');
    expect(await readFile(bundle, 'utf8')).toBe(before);
  });
});
