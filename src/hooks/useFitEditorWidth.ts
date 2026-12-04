import { useEffect, type RefObject } from 'react';
import type { DocxEditorRef } from '@eigenpal/docx-editor-react';
import { COMPACT_LAYOUT_MEDIA_QUERY } from '../lib/layoutConstants';

const MIN_SDK_ZOOM = 0.25;
const PAPER_GUTTER = 12;

export function useFitEditorWidth(
  hostRef: RefObject<HTMLElement | null>,
  editorRef: RefObject<DocxEditorRef | null>,
  editorKey: number,
) {
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !window.matchMedia || typeof ResizeObserver === 'undefined') return;

    const compact = window.matchMedia(COMPACT_LAYOUT_MEDIA_QUERY);
    let scroll: HTMLElement | null = null;
    let scaleLayer: HTMLElement | null = null;
    let frame = 0;
    let lastZoom = 1;
    let previousZoom: number | null = null;
    let manualZoom = false;

    function scheduleFit() {
      if (!frame && !manualZoom) frame = requestAnimationFrame(fit);
    }

    function centerPaper() {
      // The SDK scales the page visually around its center, while the scroll
      // area retains the original width for manual zoom and horizontal pan.
      if (scroll && host?.hasAttribute('data-fit-width')) {
        scroll.scrollLeft = (scroll.scrollWidth - scroll.clientWidth) / 2;
      }
    }

    function fit() {
      frame = 0;
      const editor = editorRef.current;
      if (!host || !editor?.getZoom || !editor.setZoom) return;

      const zoom = editor.getZoom();
      if (zoom === lastZoom) previousZoom = null;
      else if (zoom === previousZoom) return;
      else {
        manualZoom = true;
        host.removeAttribute('data-fit-width');
        return;
      }

      if (!compact.matches) {
        if (host.hasAttribute('data-fit-width')) {
          host.removeAttribute('data-fit-width');
          if (scroll) scroll.scrollLeft = 0;
          previousZoom = zoom;
          lastZoom = 1;
          editor.setZoom(1);
        }
        return;
      }

      const pane = host.querySelector<HTMLElement>('.docx-editor__scroll-container');
      if (pane !== scroll) {
        if (scroll) resize.unobserve(scroll);
        scroll = pane;
        if (scroll) resize.observe(scroll);
      }
      const pages = scroll?.querySelector<HTMLElement>('.paged-editor__pages');
      if (!pages || !scroll?.clientWidth) return;
      scaleLayer = pages.parentElement;
      let paperWidth = 0;
      for (const page of pages.querySelectorAll<HTMLElement>('.layout-page')) {
        paperWidth = Math.max(paperWidth, page.offsetWidth);
      }
      if (!paperWidth) return;

      const availableWidth = scroll.clientWidth - PAPER_GUTTER;
      const fitZoom = Math.min(1, Math.floor(availableWidth / paperWidth * 100) / 100);
      const nextZoom = Math.max(MIN_SDK_ZOOM, fitZoom);
      host.toggleAttribute('data-fit-width', paperWidth * nextZoom <= scroll.clientWidth);
      centerPaper();
      if (nextZoom !== zoom) {
        previousZoom = zoom;
        lastZoom = nextZoom;
        editor.setZoom(nextZoom);
      }
    }

    const resize = new ResizeObserver(scheduleFit);
    resize.observe(host);
    const mutations = new MutationObserver((records) => {
      if (!manualZoom && (compact.matches || previousZoom !== null) &&
          records.some((record) => record.type === 'childList' || record.target === scaleLayer)) {
        scheduleFit();
      }
    });
    mutations.observe(host, { childList: true, subtree: true, attributeFilter: ['style'] });
    compact.addEventListener('change', scheduleFit);
    scheduleFit();
    return () => {
      cancelAnimationFrame(frame);
      compact.removeEventListener('change', scheduleFit);
      resize.disconnect();
      mutations.disconnect();
      host.removeAttribute('data-fit-width');
    };
  }, [editorKey, editorRef, hostRef]);
}
