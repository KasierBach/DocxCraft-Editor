import { readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// SDK 1.9.0's document-history handler compares lowercase z, but a physical
// Shift+Z produces uppercase Z, and it replays events ProseMirror handled.
// Its bidi handler also changes direction on Shift-down, before the user can
// finish Ctrl+Shift+Z. That new transaction destroys the PM redo stack.
// Browser ESM only; server-side CommonJS does not handle keyboard input.
const original = 'let h=T=>{if((T.ctrlKey||T.metaKey)&&T.key==="z"&&!T.shiftKey){T.preventDefault(),E();return}if((T.ctrlKey||T.metaKey)&&T.key==="y"||(T.ctrlKey||T.metaKey)&&T.key==="z"&&T.shiftKey){T.preventDefault(),p();return}}';
const patched = original.replace('let h=T=>{', 'let h=T=>{if(T.defaultPrevented)return;').replaceAll('T.key==="z"', 'T.key.toLowerCase()==="z"');
const bidiOriginal = 'onSchemaReady(n){let{manager:t}=n;return {plugins:[new Plugin({props:{handleKeyDown(e,r){if(r.key!=="Shift"||!(r.metaKey||r.ctrlKey))return  false;let o=t.getCommands();return r.code==="ShiftLeft"?(r.preventDefault(),o.setLtr()(e.state,e.dispatch),true):r.code==="ShiftRight"?(r.preventDefault(),o.setRtl()(e.state,e.dispatch),true):false}}})]}}';
const bidiPatched = 'onSchemaReady(n){let{manager:t}=n;let pending=null;return {plugins:[new Plugin({props:{handleKeyDown(e,r){if(r.key==="Shift"&&(r.metaKey||r.ctrlKey)&&!r.altKey&&!r.repeat){pending=r.code==="ShiftLeft"?"setLtr":r.code==="ShiftRight"?"setRtl":null;return false}if(r.key!=="Control"&&r.key!=="Meta")pending=null;return false},handleDOMEvents:{keyup(e,r){if(!e.editable){pending=null;return false}if(!pending||!["Shift","Control","Meta"].includes(r.key))return false;let command=pending;pending=null;r.preventDefault();t.getCommands()[command]()(e.state,e.dispatch);return true},blur(){pending=null;return false}}}})]}}';

// These are independent menu buttons. The hidden assistant must leave the tab order.
const toolbarOriginal = 'role:"menubar","aria-label":e("titleBar.menuBarAriaLabel")';
const toolbarPatched = toolbarOriginal.replace('"menubar"', '"group"');
const agentPanelOriginal = '"aria-hidden":o,"data-testid":"agent-panel"';
const agentPanelPatched = agentPanelOriginal.replace(',"data-testid"', ',inert:o,"data-testid"');

// Selective saves share the agent's originalBuffer. Run exports in order and
// clear tracking only if the editor still holds the exported document state.
const saveOriginal = 'let b=useRef(null),i=useRef(null),f=useCallback(async S=>{if(!e.current)return null;try{let v=e.current.getDocument(),P=t.current?.getDocument();P?.package?.document&&(v.package.document.content=P.package.document.content),v.package.document.comments=r,injectReplyRangeMarkers(v.package.document.content,r),injectTCReplyRangeMarkers(v.package.document.content,r);let k=S?.selective!==!1,E=t.current?.getView(),I;if(k&&E){let M=E.state,H=r.some(O=>O.parentId!=null);I={selective:{changedParaIds:getChangedParagraphIds(M),structuralChange:hasStructuralChanges(M)||H,hasUntrackedChanges:hasUntrackedChanges(M)}};}let w=await e.current.toBuffer(I);return E&&E.dispatch(clearTrackedChanges(E.state)),d?.(w),w}catch(v){return s?.(ar(v,"Failed to save document")),null}},[e,t,r,d,s])';
const savePatched = saveOriginal
  .replace('f=useCallback(async S=>{', 'saveQueue=useRef(null),f=useCallback(S=>{let save=(saveQueue.current??Promise.resolve()).then(async()=>{')
  .replace('E=t.current?.getView(),I;', 'E=t.current?.getView(),exportedDoc=E?.state.doc,I;')
  .replace('E&&E.dispatch(clearTrackedChanges(E.state))', 'E&&E.state.doc===exportedDoc&&E.dispatch(clearTrackedChanges(E.state))')
  .replace('null}},[e,t,r,d,s])', 'null}});saveQueue.current=save.then(()=>undefined,()=>undefined);return save},[e,t,r,d,s])');

export async function patchEditorShortcuts(root = process.cwd()) {
  const targets = [
    ['react', 'chunk-BWGNQQOL.mjs', original, patched],
    ['core', 'chunk-EHNE3TOH.mjs', bidiOriginal, bidiPatched],
    ['react', 'chunk-Z3X4KBNE.mjs', toolbarOriginal, toolbarPatched],
    ['agents', 'react.mjs', agentPanelOriginal, agentPanelPatched],
    ['react', 'index.mjs', saveOriginal, savePatched],
  ];
  const changes: Array<{ file: string; source: string }> = [];
  // Validate every target before changing any installed file.
  for (const [packageName, bundle, before, after] of targets) {
    const sdk = resolve(root, `node_modules/@eigenpal/docx-editor-${packageName}`);
    const { version } = JSON.parse(await readFile(resolve(sdk, 'package.json'), 'utf8')) as { version: string };
    if (version !== '1.9.0') throw new Error(`Recheck the SDK shortcut patch: unsupported SDK ${version}`);
    const file = resolve(sdk, 'dist', bundle);
    const source = await readFile(file, 'utf8');
    const originalCount = source.split(before).length - 1;
    const patchedCount = source.split(after).length - 1;
    if (originalCount + patchedCount !== 1) throw new Error('Recheck the SDK shortcut patch: vendor handler changed or duplicated');
    if (originalCount === 1) changes.push({ file, source: source.replace(before, after) });
  }
  if (changes.length === 0) return;
  for (const { file, source } of changes) await writeFile(file, source);
  // Vite's optimized dependency cache does not track edits inside the SDK.
  await rm(resolve(root, 'node_modules/.vite'), { recursive: true, force: true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  patchEditorShortcuts().then(() => console.log('SDK 1.9.0 browser patches verified.')).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
