import { createObjectUrl, revokeObjectUrl } from "../dom";
import { defaultMessages, formatPreviewMessage } from "../messages";
import type { PreviewCommand, PreviewFit, PreviewInstance, PreviewMessages, PreviewPlugin, PreviewSize } from "../types";
import { createEncryptedFallback, isEncryptedError } from "./encrypted";
import { getInitialZoom } from "./utils";
import { capturePageScrollAnchor, restorePageScrollAnchor } from "./page-scroll";

type PdfJsModule = typeof import("pdfjs-dist");
export type PdfWebFallbackScripts = "auto" | "never" | "always";
type PdfDocumentProxyLike = {
  numPages: number;
  getPage(pageNumber: number): Promise<any>;
  destroy?: unknown;
  cleanup?: unknown;
};
type PdfPageMeta = {
  width: number;
  height: number;
  rotation: number;
  resolved: boolean;
};

export interface PdfPluginOptions {
  pdfjs?: PdfJsModule;
  workerSrc?: string;
  legacyWorkerSrc?: string;
  compatibilityMode?: "auto" | "modern" | "legacy";
  cMapUrl?: string;
  cMapPacked?: boolean;
  standardFontDataUrl?: string;
  wasmUrl?: string;
  useSystemFonts?: boolean;
  disableStream?: boolean;
  disableAutoFetch?: boolean;
  disableRange?: boolean;
  rangeChunkSize?: number;
  useFetchData?: boolean;
  webFallbackScripts?: PdfWebFallbackScripts;
  /**
   * Loads the PDF.js worker module on the main thread. Used as a one-time retry
   * when the Web Worker cannot start (iOS Safari, locked-down Chromium forks).
   * Defaults to importing the bundled `pdfjs-dist` worker when `pdfjs` is not provided.
   */
  mainThreadWorker?: () => Promise<unknown>;
}

export interface PdfDocumentPreviewOptions {
  fileName: string;
  fileUrl: string;
  fileSize?: number;
  isExternal?: boolean;
  viewport: HTMLElement;
  size: PreviewSize;
  fit: PreviewFit;
  zoom?: number;
  toolbar?: {
    setZoom(value: number | undefined): void;
  };
  pdfjs?: PdfJsModule;
  workerSrc?: string;
  legacyWorkerSrc?: string;
  compatibilityMode?: "auto" | "modern" | "legacy";
  cMapUrl?: string;
  cMapPacked?: boolean;
  standardFontDataUrl?: string;
  wasmUrl?: string;
  useSystemFonts?: boolean;
  disableStream?: boolean;
  disableAutoFetch?: boolean;
  disableRange?: boolean;
  rangeChunkSize?: number;
  useFetchData?: boolean;
  webFallbackScripts?: PdfWebFallbackScripts;
  mainThreadWorker?: () => Promise<unknown>;
  title?: string;
  fallbackTitle?: string;
  encryptedTitle?: string;
  encryptedMessage?: string;
  encryptedAction?: string;
  messages?: Partial<PreviewMessages>;
  revokeUrlOnDestroy?: boolean;
}

// 2D affine transform matrix multiplication helper
function multiplyMatrices(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
  ];
}

export function pdfPlugin(options: PdfJsModule | PdfPluginOptions = {}): PreviewPlugin {
  return {
    name: "pdf",
    match(file) {
      return file.mimeType === "application/pdf" || file.extension === "pdf";
    },
    async render(ctx) {
      const normalizedOptions = normalizePdfOptions(options);
      const url = createObjectUrl(ctx.file);
      const isExternal = Boolean(ctx.file.url);
      return renderPdfDocumentPreview({
        ...normalizedOptions,
        fileName: ctx.file.name,
        fileUrl: url,
        fileSize: ctx.file.size,
        isExternal,
        viewport: ctx.viewport,
        size: ctx.size,
        // A scrolling PDF reader historically defaulted to fit-width. Keep
        // that behavior when the host did not choose a fit mode, while still
        // honoring explicit contain/height/cover/scale-down requests.
        fit: ctx.options.fitWasProvided ? ctx.options.fit : "width",
        zoom: ctx.options.zoom,
        toolbar: ctx.toolbar,
        messages: ctx.options.messages,
        revokeUrlOnDestroy: true
      });
    }
  };
}

export async function renderPdfDocumentPreview(
  options: PdfDocumentPreviewOptions
): Promise<
  PreviewInstance & {
    canCommand(command: PreviewCommand): boolean;
    command(command: PreviewCommand): boolean;
    resize(size: PreviewSize): void;
  }
> {
  const useLegacyCompatibility = shouldUseLegacyPdfCompatibility(options.compatibilityMode);
  // Capture before polyfilling the main thread: the worker realm needs the same
  // shims when the engine lacks them natively (#179, Chromium 102 forks).
  const workerNeedsPolyfills = useLegacyCompatibility && engineLacksPdfJsBuiltins();
  if (useLegacyCompatibility) {
    installPromiseWithResolversPolyfill();
    installArrayBufferTransferPolyfill();
  }
  const pdf = options.pdfjs || (useLegacyCompatibility
    ? await import("pdfjs-dist/legacy/build/pdf.mjs")
    : await import("pdfjs-dist"));
  const messages: PreviewMessages = { ...defaultMessages["en-US"], ...options.messages };
  configurePdfWorker(pdf, options.workerSrc, options.legacyWorkerSrc, useLegacyCompatibility);

  const viewer = document.createElement("div");
  viewer.className = "ofv-pdf-viewer";
  if (options.title) {
    const title = document.createElement("strong");
    title.className = "ofv-pdf-viewer-title";
    title.textContent = options.title;
    viewer.append(title);
  }
  const summary = document.createElement("div");
  summary.className = "ofv-pdf-summary";
  summary.hidden = true;
  summary.setAttribute("aria-hidden", "true");
  summary.style.display = "none";
  const scroller = document.createElement("div");
  scroller.className = "ofv-pdf ofv-pdf-pages";
  viewer.append(summary, scroller);
  options.viewport.append(viewer);

  const showDocumentFallback = (error: unknown) => {
    viewer.remove();
    const fileLike = {
      source: options.fileUrl,
      name: options.fileName,
      extension: options.fileName.includes(".") ? options.fileName.split(".").pop() || "pdf" : "pdf",
      mimeType: "application/pdf",
      size: options.fileSize,
      url: options.fileUrl
    };
    const fallback = isEncryptedError(error)
      ? createEncryptedFallback(fileLike, options.fileUrl, {
          title: options.encryptedTitle || messages.pdfEncryptedTitle,
          message: options.encryptedMessage || messages.pdfEncryptedMessage,
          action: options.encryptedAction || messages.pdfDownload
        })
      : createPdfFallback(
          options.fileName,
          options.fileUrl,
          normalizePdfError(error, messages),
          messages,
          options.fallbackTitle,
          options.webFallbackScripts
        );
    if (!fallback.classList.contains("ofv-pdf-web-fallback")) {
      options.viewport.classList.add("ofv-center");
    }
    options.viewport.append(fallback);
  };

  let documentTask: ReturnType<PdfJsModule["getDocument"]> | undefined;
  let doc: PdfDocumentProxyLike | undefined;
  let polyfilledWorker: { worker: Worker; pdfWorker: unknown } | undefined;
  const disposePolyfilledWorker = () => {
    destroyPdfResource(polyfilledWorker?.pdfWorker);
    polyfilledWorker?.worker.terminate();
    polyfilledWorker = undefined;
  };
  try {
    const pdfData = options.useFetchData ? await loadPdfData(options.fileUrl) : undefined;
    // Keep this object separate from the call so the package can still be
    // type-checked against PDF.js 4, whose DocumentInitParameters predates
    // `wasmUrl`, while forwarding it to PDF.js 5+ at runtime.
    const documentOptions: Record<string, unknown> = {
      ...(pdfData ? { data: pdfData } : { url: options.fileUrl }),
      cMapUrl: options.cMapUrl ?? `https://cdn.jsdelivr.net/npm/pdfjs-dist@${pdf.version}/cmaps/`,
      cMapPacked: options.cMapPacked ?? true,
      standardFontDataUrl: options.standardFontDataUrl ?? `https://cdn.jsdelivr.net/npm/pdfjs-dist@${pdf.version}/standard_fonts/`,
      ...(options.wasmUrl === undefined ? {} : { wasmUrl: options.wasmUrl }),
      useSystemFonts: options.useSystemFonts ?? true,
      disableStream: options.disableStream,
      disableAutoFetch: options.disableAutoFetch,
      disableRange: options.disableRange,
      rangeChunkSize: options.rangeChunkSize
    };
    if (workerNeedsPolyfills) {
      polyfilledWorker = createPolyfilledPdfWorker(pdf);
      if (polyfilledWorker) {
        documentOptions.worker = polyfilledWorker.pdfWorker;
      }
    }
    const openDocument = async () => {
      documentTask = pdf.getDocument(documentOptions as Parameters<PdfJsModule["getDocument"]>[0]);
      return (await documentTask.promise) as PdfDocumentProxyLike;
    };
    try {
      doc = await openDocument();
    } catch (error) {
      const mainThreadWorker = shouldRetryPdfOnMainThread(error)
        ? await loadPdfMainThreadWorker(options, useLegacyCompatibility)
        : undefined;
      if (!mainThreadWorker) {
        throw error;
      }
      // The Web Worker could not start (iOS Safari / older Chromium forks).
      // Retry once with PDF.js running on the main thread instead of falling
      // straight back to the download prompt (#158, #179).
      destroyPdfResource(documentTask);
      disposePolyfilledWorker();
      delete documentOptions.worker;
      (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = mainThreadWorker;
      doc = await openDocument();
    }
  } catch (error) {
    showDocumentFallback(error);
  }

  if (!doc) {
    return {
      canCommand() {
        return false;
      },
      command() {
        return false;
      },
      resize() {},
      destroy() {
        options.viewport.classList.remove("ofv-center");
        destroyPdfResource(documentTask);
        disposePolyfilledWorker();
        if (options.revokeUrlOnDestroy) {
          revokeObjectUrl(options.fileUrl, Boolean(options.isExternal));
        }
      }
    };
  }
  const pdfDocument = doc;

  const pagesMeta: PdfPageMeta[] = Array.from({ length: pdfDocument.numPages }, () => ({
    width: 612,
    height: 792,
    rotation: 0,
    resolved: false
  }));
  const pagePromises: Array<Promise<any> | undefined> = Array(pdfDocument.numPages);
  const loadPage = (pageIdx: number): Promise<any> => {
    const existing = pagePromises[pageIdx];
    if (existing) {
      return existing;
    }
    let promise: Promise<any>;
    promise = pdfDocument
      .getPage(pageIdx + 1)
      .then((page) => {
        const baseViewport = page.getViewport({ scale: 1 });
        pagesMeta[pageIdx] = {
          width: baseViewport.width,
          height: baseViewport.height,
          rotation: getPdfPageRotation(page),
          resolved: true
        };
        return page;
      })
      .catch((error) => {
        if (pagePromises[pageIdx] === promise) {
          pagePromises[pageIdx] = undefined;
        }
        throw error;
      });
    pagePromises[pageIdx] = promise;
    return promise;
  };

  const pageStates: Array<{
    wrapper: HTMLDivElement;
    canvas: HTMLCanvasElement | null;
    renderTask: any | null;
    renderPromise: Promise<void> | null;
    rendered: boolean;
    renderVersion: number;
  }> = [];

  let observer: IntersectionObserver | null = null;
  let printPreparation: Promise<void> | undefined;
  let layoutVersion = 0;
  let destroyed = false;
  let currentSize = options.size;
  let zoomFactor = getInitialZoom({ options: { zoom: options.zoom ?? 1 } }, 0.25, 4);
  let rotation = 0;
  let currentPage = 1;

  // The scroller's clientWidth already excludes its (persistent) scrollbars;
  // sizing pages from the outer viewer width would overflow by the scrollbar
  // width and show a permanent sliver of horizontal scroll at 100%.
  const resolveLayoutWidth = (size: PreviewSize) =>
    scroller.clientWidth > 0 ? scroller.clientWidth : size.width;
  const resolveLayoutHeight = (size: PreviewSize) =>
    scroller.clientHeight > 0 ? scroller.clientHeight : size.height;

  const goToPage = (page: number, scroll = true) => {
    currentPage = Math.min(pdfDocument.numPages, Math.max(1, Math.round(page) || 1));
    pageNavigator.setCurrent(currentPage);
    const wrapper = pageStates[currentPage - 1]?.wrapper;
    if (!scroll || !wrapper) {
      return true;
    }
    void renderPage(currentPage - 1, currentSize);
    const top = Math.max(0, wrapper.offsetTop - 16);
    if (typeof scroller.scrollTo === "function") {
      scroller.scrollTo({ top, behavior: "smooth" });
    } else {
      scroller.scrollTop = top;
    }
    return true;
  };

  const pageNavigator = createPdfPageNavigator(pdfDocument.numPages, messages, (page) => goToPage(page));
  viewer.insertBefore(pageNavigator.element, summary);

  const handleScrollerScroll = () => {
    const scrollerRect = scroller.getBoundingClientRect();
    const targetY = scrollerRect.top + Math.min(Math.max(scroller.clientHeight * 0.25, 40), 180);
    let nearestPage = currentPage;
    let nearestDistance = Number.POSITIVE_INFINITY;
    pageStates.forEach((state, index) => {
      const distance = Math.abs(state.wrapper.getBoundingClientRect().top - targetY);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestPage = index + 1;
      }
    });
    if (nearestPage !== currentPage) {
      currentPage = nearestPage;
      pageNavigator.setCurrent(currentPage);
    }
    if (!observer) {
      const firstPage = Math.max(0, nearestPage - 2);
      const lastPage = Math.min(pdfDocument.numPages - 1, nearestPage);
      for (let pageIdx = firstPage; pageIdx <= lastPage; pageIdx += 1) {
        void renderPage(pageIdx, currentSize);
      }
    }
  };
  scroller.addEventListener("scroll", handleScrollerScroll, { passive: true });

  const updateSummary = () => {
    renderPdfSummary(
      summary,
      pdfDocument.numPages,
      pagesMeta.filter((meta) => meta.resolved),
      options.fit,
      zoomFactor,
      messages
    );
    options.toolbar?.setZoom(zoomFactor);
  };

  const updatePageWrapperDimensions = (wrapper: HTMLElement, meta: PdfPageMeta, size: PreviewSize) => {
    const rotatedWidth = rotatedPdfWidth(meta, rotation);
    const rotatedHeight = rotatedPdfHeight(meta, rotation);
    const scale = resolvePdfPageScale(
      meta,
      options.fit,
      resolveLayoutWidth(size),
      resolveLayoutHeight(size),
      zoomFactor,
      rotation
    );
    wrapper.style.width = `${Math.floor(rotatedWidth * scale)}px`;
    wrapper.style.height = `${Math.floor(rotatedHeight * scale)}px`;
  };

  const invalidatePageState = (state: (typeof pageStates)[number]) => {
    state.renderVersion += 1;
    if (state.renderTask) {
      try {
        state.renderTask.cancel();
      } catch (e) {
        // Ignore cancel errors
      }
      state.renderTask = null;
    }
    state.canvas = null;
    state.rendered = false;
  };

  const clearPage = (pageIdx: number) => {
    const state = pageStates[pageIdx];
    if (!state || (!state.rendered && !state.renderPromise)) return;

    invalidatePageState(state);
    if (destroyed || pageStates[pageIdx] !== state) return;
    state.wrapper.replaceChildren();
    state.wrapper.append(
      createPageStatus("ofv-pdf-skeleton", formatPreviewMessage(messages.pdfPageLoading, { page: pageIdx + 1 }))
    );
  };

  const renderPage = async (pageIdx: number, size: PreviewSize) => {
    const state = pageStates[pageIdx];
    if (!state || destroyed) return;

    while (state.renderPromise) {
      await state.renderPromise;
    }
    if (destroyed || pageStates[pageIdx] !== state || state.rendered) return;

    const renderVersion = state.renderVersion + 1;
    state.renderVersion = renderVersion;
    state.rendered = true;
    const isCurrentRender = () =>
      !destroyed && pageStates[pageIdx] === state && state.renderVersion === renderVersion;
    const renderPromise = (async () => {
      try {
        const page = await loadPage(pageIdx);
        if (!isCurrentRender()) return;
        const meta = pagesMeta[pageIdx];
        const wrappers = pageStates.map((state) => state.wrapper);
        const scrollAnchor = capturePageScrollAnchor(scroller, wrappers);
        const previousHeight = state.wrapper.style.height;
        updatePageWrapperDimensions(state.wrapper, meta, size);
        // Metadata for a preceding page can change the document height. Avoid
        // writing scrollTop for unchanged/offscreen pages: that cancels smooth
        // navigation that may still be in progress.
        if (scrollAnchor && pageIdx <= scrollAnchor.index && state.wrapper.style.height !== previousHeight) {
          restorePageScrollAnchor(scroller, wrappers, scrollAnchor);
        }
        updateSummary();
        const scale = resolvePdfPageScale(
          meta,
          options.fit,
          resolveLayoutWidth(size),
          resolveLayoutHeight(size),
          zoomFactor,
          rotation
        );
        const viewport = page.getViewport({ scale, rotation: getPdfRenderRotation(meta, rotation) });
        const outputScale = getPdfOutputScale();
        const cssWidth = Math.floor(viewport.width);
        const cssHeight = Math.floor(viewport.height);

        const canvas = document.createElement("canvas");
        canvas.className = "ofv-pdf-page";
        canvas.width = Math.floor(cssWidth * outputScale);
        canvas.height = Math.floor(cssHeight * outputScale);
        canvas.style.width = `${cssWidth}px`;
        canvas.style.height = `${cssHeight}px`;

        const context = canvas.getContext("2d");
        if (!context) {
          throw new Error("Canvas 2D context is not available.");
        }

        if (!isCurrentRender()) return;
        state.wrapper.replaceChildren(canvas);
        state.canvas = canvas;

        const renderTask = page.render({
          canvasContext: context,
          viewport,
          transform: outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0]
        });
        state.renderTask = renderTask;

        await renderTask.promise;
        if (state.renderTask === renderTask) {
          state.renderTask = null;
        }
        if (!isCurrentRender()) return;

        const textContent = await page.getTextContent();
        if (!isCurrentRender()) return;
        const textLayer = document.createElement("div");
        textLayer.className = "ofv-pdf-text-layer";
        textLayer.style.width = `${cssWidth}px`;
        textLayer.style.height = `${cssHeight}px`;
        state.wrapper.appendChild(textLayer);

        for (const item of textContent.items) {
          if (!("str" in item)) continue;
          const str = (item as any).str;
          if (!str.trim()) continue;

          const tx = multiplyMatrices(viewport.transform, (item as any).transform);
          const fontHeight = Math.sqrt(tx[2] * tx[2] + tx[3] * tx[3]);

          const span = document.createElement("span");
          span.textContent = str;
          span.style.fontSize = `${fontHeight}px`;
          span.style.lineHeight = "1";
          span.style.height = `${fontHeight}px`;
          span.style.fontFamily = (item as any).fontName || "sans-serif";
          span.style.left = `${tx[4]}px`;
          span.style.top = `${tx[5] - fontHeight}px`;
          span.style.transformOrigin = "0% 0%";

          textLayer.appendChild(span);

          if ((item as any).width) {
            const itemWidth = (item as any).width * scale;
            const actualWidth = span.offsetWidth || span.getBoundingClientRect().width;
            if (actualWidth > 0 && Math.abs(actualWidth - itemWidth) > 1) {
              span.style.transform = `scaleX(${itemWidth / actualWidth})`;
            }
          }
        }
        if (textLayer.childElementCount === 0 && isCanvasVisuallyBlank(canvas, context)) {
          state.wrapper.appendChild(
            createPageStatus(
              "ofv-pdf-empty",
              messages.pdfPageEmpty
            )
          );
        }
      } catch (err) {
        if (!isCurrentRender()) return;
        console.error(`Failed to render PDF page ${pageIdx + 1}:`, err);
        state.rendered = false;
        state.wrapper.replaceChildren(
          createPageStatus("ofv-pdf-error", messages.pdfPageRenderFailed)
        );
      }
    })();
    state.renderPromise = renderPromise;
    try {
      await renderPromise;
    } finally {
      if (state.renderPromise === renderPromise) {
        state.renderPromise = null;
      }
    }
  };

  const renderLayout = (size: PreviewSize) => {
    if (destroyed) return;
    const scrollAnchor = capturePageScrollAnchor(scroller, pageStates.map((state) => state.wrapper));
    const activeLayoutVersion = ++layoutVersion;
    observer?.disconnect();
    observer = null;
    pageStates.forEach(invalidatePageState);
    updateSummary();
    scroller.replaceChildren();
    pageStates.length = 0;

    if (typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(
        (entries) => {
          if (destroyed || layoutVersion !== activeLayoutVersion) return;
          entries.forEach((entry) => {
            const pageIdx = parseInt(entry.target.getAttribute("data-page-index") || "0", 10);
            const state = pageStates[pageIdx];
            if (!state) return;

            if (entry.isIntersecting) {
              if (!state.rendered) {
                void renderPage(pageIdx, size);
              }
            } else if (!printPreparation && state.rendered && pdfDocument.numPages > 8) {
              clearPage(pageIdx);
            }
          });
        },
        {
          root: scroller,
          rootMargin: "400px 0px 400px 0px"
        }
      );
    }

    for (let i = 0; i < pdfDocument.numPages; i++) {
      const meta = pagesMeta[i];

      const wrapper = document.createElement("div");
      wrapper.className = "ofv-pdf-page-wrapper";
      wrapper.setAttribute("data-page-index", String(i));
      wrapper.setAttribute("aria-label", formatPreviewMessage(messages.pdfPageLabel, { page: i + 1 }));
      updatePageWrapperDimensions(wrapper, meta, size);
      wrapper.append(createPageStatus("ofv-pdf-skeleton", formatPreviewMessage(messages.pdfPageLoading, { page: i + 1 })));

      scroller.appendChild(wrapper);

      pageStates.push({
        wrapper,
        canvas: null,
        renderTask: null,
        renderPromise: null,
        rendered: false,
        renderVersion: 0
      });

      if (observer) {
        observer.observe(wrapper);
      }
    }

    restorePageScrollAnchor(scroller, pageStates.map((state) => state.wrapper), scrollAnchor);

    const eagerPages = new Set<number>();
    for (let i = 0; i < Math.min(2, pdfDocument.numPages); i += 1) {
      eagerPages.add(i);
    }
    eagerPages.add(currentPage - 1);
    if (scrollAnchor) eagerPages.add(scrollAnchor.index);
    eagerPages.forEach((pageIdx) => void renderPage(pageIdx, size));
    goToPage(currentPage, false);
  };

  renderLayout(options.size);

  // Zooming past the container width anchors the page at its left edge, which
  // reads as "nothing changed" on overlay-scrollbar platforms. Keep the page
  // center in view instead, like native PDF viewers do.
  const centerHorizontalScroll = () => {
    scroller.scrollLeft = Math.max(0, (scroller.scrollWidth - scroller.clientWidth) / 2);
  };

  let resizeTimer: number | undefined;
  return {
    goToPage(page) {
      return goToPage(page);
    },
    canCommand(command) {
      return (
        command === "zoom-in" ||
        command === "zoom-out" ||
        command === "zoom-reset" ||
        command === "rotate-right" ||
        command === "rotate-left"
      );
    },
    command(command) {
      if (command === "zoom-in") {
        zoomFactor = Math.min(4, zoomFactor + 0.15);
        renderLayout(currentSize);
        centerHorizontalScroll();
        return true;
      }
      if (command === "zoom-out") {
        zoomFactor = Math.max(0.25, zoomFactor - 0.15);
        renderLayout(currentSize);
        centerHorizontalScroll();
        return true;
      }
      if (command === "zoom-reset") {
        zoomFactor = 1;
        rotation = 0;
        renderLayout(currentSize);
        centerHorizontalScroll();
        return true;
      }
      if (command === "rotate-right" || command === "rotate-left") {
        rotation = normalizePdfRotation(rotation + (command === "rotate-right" ? 90 : -90));
        renderLayout(currentSize);
        return true;
      }
      return false;
    },
    resize(size) {
      currentSize = size;
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        renderLayout(size);
      }, 120);
    },
    preparePrint() {
      if (printPreparation) {
        return printPreparation;
      }
      const activeObserver = observer;
      activeObserver?.disconnect();
      printPreparation = (async () => {
        let renderedLayoutVersion: number;
        do {
          renderedLayoutVersion = layoutVersion;
          let nextPage = 0;
          const pageCount = pageStates.length;
          const renderNext = async () => {
            while (!destroyed && nextPage < pageCount) {
              const pageIndex = nextPage;
              nextPage += 1;
              await renderPage(pageIndex, currentSize);
            }
          };
          const workerCount = Math.min(3, pageCount);
          await Promise.all(Array.from({ length: workerCount }, () => renderNext()));
        } while (!destroyed && renderedLayoutVersion !== layoutVersion);
      })().finally(() => {
        if (observer === activeObserver) {
          for (const state of pageStates) {
            activeObserver?.observe(state.wrapper);
          }
        }
        printPreparation = undefined;
      });
      return printPreparation;
    },
    destroy() {
      destroyed = true;
      layoutVersion += 1;
      options.toolbar?.setZoom(undefined);
      pageNavigator.destroy();
      scroller.removeEventListener("scroll", handleScrollerScroll);
      window.clearTimeout(resizeTimer);
      observer?.disconnect();

      pageStates.forEach(invalidatePageState);
      pageStates.length = 0;

      destroyPdfResource(pdfDocument);
      destroyPdfResource(documentTask);
      if (options.revokeUrlOnDestroy) {
        revokeObjectUrl(options.fileUrl, Boolean(options.isExternal));
      }
    }
  };
}

function destroyPdfResource(resource: unknown): void {
  if (!resource || typeof resource !== "object") {
    return;
  }
  const candidate = resource as { destroy?: unknown; cleanup?: unknown };
  if (typeof candidate.destroy === "function") {
    void candidate.destroy();
    return;
  }
  if (typeof candidate.cleanup === "function") {
    void candidate.cleanup();
  }
}

function getPdfOutputScale(): number {
  if (typeof window === "undefined") {
    return 1;
  }
  // A 1x backing canvas loses the small labels inside raster-heavy PDFs after
  // fit-to-container scaling. Keep two backing pixels per CSS pixel even on
  // standard-density displays, while retaining the existing memory cap.
  return Math.max(2, Math.min(window.devicePixelRatio || 1, 2.5));
}

function getPdfAvailableWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) {
    return 1;
  }
  const gutter = width < 160 ? 16 : 32;
  return Math.max(1, width - gutter);
}

function getPdfAvailableHeight(height: number): number {
  if (!Number.isFinite(height) || height <= 0) {
    return 1;
  }
  const gutter = height < 160 ? 16 : 32;
  return Math.max(1, height - gutter);
}

function resolvePdfPageScale(
  meta: { width: number; height: number },
  fit: PreviewFit,
  layoutWidth: number,
  layoutHeight: number,
  zoomFactor: number,
  rotation: number
): number {
  const widthScale = getPdfAvailableWidth(layoutWidth) / rotatedPdfWidth(meta, rotation);
  const heightScale = getPdfAvailableHeight(layoutHeight) / rotatedPdfHeight(meta, rotation);
  let fitScale: number;
  switch (fit) {
    case "actual":
      fitScale = 1;
      break;
    case "width":
      fitScale = widthScale;
      break;
    case "height":
      fitScale = heightScale;
      break;
    case "cover":
      fitScale = Math.max(widthScale, heightScale);
      break;
    case "scale-down":
      fitScale = Math.min(1, widthScale, heightScale);
      break;
    case "contain":
    default:
      fitScale = Math.min(widthScale, heightScale);
      break;
  }
  return Math.max(0.05, Math.min(5, fitScale * zoomFactor));
}

function renderPdfSummary(
  summary: HTMLElement,
  pages: number,
  pagesMeta: Array<{ width: number; height: number }>,
  fit: PreviewFit,
  zoomFactor: number,
  messages: PreviewMessages
): void {
  summary.replaceChildren();
  appendPdfSummary(summary, messages.pdfSummaryPages, String(pages));
  const pageSizes = formatPdfPageSizes(pagesMeta);
  if (pageSizes) {
    appendPdfSummary(summary, messages.pdfSummaryPageSizes, pageSizes);
  }
  appendPdfSummary(summary, messages.pdfSummaryFit, fit === "actual" ? messages.pdfSummaryActualSize : messages.pdfSummaryFitWidth);
  appendPdfSummary(summary, messages.pdfSummaryZoom, `${Math.round(zoomFactor * 100)}%`);
}

function appendPdfSummary(parent: HTMLElement, label: string, value: string): void {
  const item = document.createElement("span");
  const key = document.createElement("span");
  key.textContent = label;
  const content = document.createElement("strong");
  content.textContent = value;
  item.append(key, content);
  parent.append(item);
}

function normalizePdfRotation(value: number): number {
  return ((value % 360) + 360) % 360;
}

function getPdfPageRotation(page: { rotate?: unknown }): number {
  const rotation = Number(page.rotate);
  return Number.isFinite(rotation) ? normalizePdfRotation(rotation) : 0;
}

function getPdfRenderRotation(meta: { rotation?: number }, userRotation: number): number {
  return normalizePdfRotation((meta.rotation || 0) + userRotation);
}

function isPdfRotatedSideways(rotation: number): boolean {
  const normalized = normalizePdfRotation(rotation);
  return normalized === 90 || normalized === 270;
}

function rotatedPdfWidth(meta: { width: number; height: number }, rotation: number): number {
  return isPdfRotatedSideways(rotation) ? meta.height : meta.width;
}

function rotatedPdfHeight(meta: { width: number; height: number }, rotation: number): number {
  return isPdfRotatedSideways(rotation) ? meta.width : meta.height;
}

function formatPdfPageSizes(pagesMeta: Array<{ width: number; height: number }>): string {
  const counts = new Map<string, number>();
  for (const page of pagesMeta) {
    const key = `${Math.round(page.width)} x ${Math.round(page.height)}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([size, count]) => (count > 1 ? `${size} (${count})` : size))
    .join(", ");
}

function normalizePdfOptions(options: PdfJsModule | PdfPluginOptions): PdfPluginOptions {
  if ("getDocument" in options) {
    return { pdfjs: options };
  }
  return options;
}

async function loadPdfData(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to load PDF data: ${response.status} ${response.statusText}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

function isCanvasVisuallyBlank(canvas: HTMLCanvasElement, context: CanvasRenderingContext2D): boolean {
  if (canvas.width === 0 || canvas.height === 0 || typeof context.getImageData !== "function") {
    return false;
  }
  try {
    const sampleWidth = Math.min(canvas.width, 96);
    const sampleHeight = Math.min(canvas.height, 96);
    const stepX = Math.max(1, Math.floor(canvas.width / sampleWidth));
    const stepY = Math.max(1, Math.floor(canvas.height / sampleHeight));
    let sampled = 0;
    let nonBlank = 0;
    for (let y = 0; y < canvas.height; y += stepY) {
      for (let x = 0; x < canvas.width; x += stepX) {
        const pixel = context.getImageData(x, y, 1, 1).data;
        const red = pixel[0];
        const green = pixel[1];
        const blue = pixel[2];
        const alpha = pixel[3];
        sampled += 1;
        if (alpha > 8 && (red < 248 || green < 248 || blue < 248)) {
          nonBlank += 1;
          if (nonBlank / sampled > 0.002) {
            return false;
          }
        }
      }
    }
    return sampled > 0;
  } catch {
    return false;
  }
}

function createPageStatus(className: string, text: string): HTMLDivElement {
  const status = document.createElement("div");
  status.className = className;
  status.textContent = text;
  return status;
}

function createPdfFallback(
  fileName: string,
  url: string,
  message: string,
  messages: PreviewMessages,
  titleText = messages.pdfPreviewFailedTitle,
  webFallbackScripts: PdfWebFallbackScripts = "auto"
): HTMLElement {
  if (isEmbeddableRemoteUrl(url)) {
    return createPdfWebFallback(fileName, url, webFallbackScripts);
  }

  const fallback = document.createElement("div");
  fallback.className = "ofv-fallback";

  const title = document.createElement("strong");
  title.textContent = titleText;

  const meta = document.createElement("span");
  meta.textContent = `${message} ${fileName}`;

  const download = document.createElement("a");
  download.href = url;
  download.download = fileName;
  download.textContent = messages.pdfDownload;

  fallback.append(title, meta, download);
  return fallback;
}

function createPdfWebFallback(
  fileName: string,
  url: string,
  webFallbackScripts: PdfWebFallbackScripts
): HTMLElement {
  const fallback = document.createElement("div");
  fallback.className = "ofv-pdf-web-fallback";

  const iframe = document.createElement("iframe");
  iframe.className = "ofv-pdf-web-fallback-frame";
  iframe.src = url;
  iframe.title = `${fileName} HTML preview`;
  const sandboxTokens = ["allow-forms", "allow-popups", "allow-presentation", "allow-same-origin"];
  if (shouldAllowPdfWebFallbackScripts(url, webFallbackScripts)) {
    sandboxTokens.push("allow-scripts");
  }
  iframe.setAttribute("sandbox", sandboxTokens.join(" "));

  fallback.append(iframe);
  return fallback;
}

function shouldAllowPdfWebFallbackScripts(url: string, policy: PdfWebFallbackScripts): boolean {
  if (policy === "always") {
    return true;
  }
  if (policy === "never" || typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  try {
    const target = document.createElement("a");
    target.href = url;
    return target.origin !== window.location.origin;
  } catch {
    return false;
  }
}

function isEmbeddableRemoteUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function normalizePdfError(error: unknown, messages: PreviewMessages): string {
  const message = error instanceof Error ? error.message : String(error || "");
  const name = typeof error === "object" && error !== null && "name" in error ? String((error as { name?: unknown }).name) : "";
  const lower = `${name} ${message}`.toLowerCase();
  if (lower.includes("invalid") || lower.includes("missing") || lower.includes("corrupt")) {
    return messages.pdfCorruptedMessage;
  }
  return messages.pdfCannotLoadMessage;
}

function createPdfPageNavigator(
  total: number,
  messages: PreviewMessages,
  onChange: (page: number) => void
): { element: HTMLElement; setCurrent(page: number): void; destroy(): void } {
  const element = document.createElement("div");
  element.className = "ofv-pdf-page-navigator";

  const previous = document.createElement("button");
  previous.type = "button";
  previous.textContent = "‹";
  previous.title = messages.pdfPreviousPage;
  previous.setAttribute("aria-label", messages.pdfPreviousPage);

  const input = document.createElement("input");
  input.type = "number";
  input.min = "1";
  input.max = String(total);
  input.value = "1";
  input.inputMode = "numeric";
  input.setAttribute("aria-label", messages.pdfPageInput);

  const position = document.createElement("span");
  position.textContent = formatPreviewMessage(messages.pdfPagePosition, { total });

  const next = document.createElement("button");
  next.type = "button";
  next.textContent = "›";
  next.title = messages.pdfNextPage;
  next.setAttribute("aria-label", messages.pdfNextPage);

  const commit = () => onChange(Number(input.value));
  const handleKeydown = (event: KeyboardEvent) => {
    if (event.key === "Enter") {
      commit();
    }
  };
  const handlePrevious = () => onChange(Number(input.value) - 1);
  const handleNext = () => onChange(Number(input.value) + 1);
  input.addEventListener("change", commit);
  input.addEventListener("keydown", handleKeydown);
  previous.addEventListener("click", handlePrevious);
  next.addEventListener("click", handleNext);
  element.append(previous, input, position, next);

  return {
    element,
    setCurrent(page) {
      input.value = String(page);
      previous.disabled = page <= 1;
      next.disabled = page >= total;
    },
    destroy() {
      input.removeEventListener("change", commit);
      input.removeEventListener("keydown", handleKeydown);
      previous.removeEventListener("click", handlePrevious);
      next.removeEventListener("click", handleNext);
    }
  };
}

function configurePdfWorker(
  pdf: PdfJsModule,
  workerSrc?: string,
  legacyWorkerSrc?: string,
  legacy = false
): void {
  const configuredWorkerSrc = legacy ? legacyWorkerSrc || workerSrc : workerSrc;
  if (configuredWorkerSrc) {
    pdf.GlobalWorkerOptions.workerSrc = configuredWorkerSrc;
    return;
  }

  if (!pdf.GlobalWorkerOptions.workerSrc && typeof window !== "undefined") {
    const build = legacy ? "legacy/build" : "build";
    pdf.GlobalWorkerOptions.workerSrc = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${pdf.version}/${build}/pdf.worker.mjs`;
  }
}

function shouldUseLegacyPdfCompatibility(mode: PdfPluginOptions["compatibilityMode"] = "auto"): boolean {
  if (mode === "legacy") {
    return true;
  }
  if (mode === "modern") {
    return false;
  }

  const promise = Promise as PromiseConstructor & { withResolvers?: unknown };
  if (typeof promise.withResolvers !== "function") {
    return true;
  }
  if (engineLacksPdfJsBuiltins()) {
    return true;
  }

  if (typeof navigator === "undefined") {
    return false;
  }
  const userAgent = navigator.userAgent;
  const isWebKit = /AppleWebKit/i.test(userAgent);
  const isIosWebKit = /(?:iPhone|iPad|iPod)/i.test(userAgent);
  const isNonWebKitBrowser = /(?:Chrome|Chromium|CriOS|Edg|OPR|SamsungBrowser)/i.test(userAgent);
  return /(?:QIHU|360SE|360EE)/i.test(userAgent) || (isWebKit && (isIosWebKit || !isNonWebKitBrowser));
}

function installPromiseWithResolversPolyfill(): void {
  const promise = Promise as PromiseConstructor & {
    withResolvers?: <T>() => {
      promise: Promise<T>;
      resolve: (value: T | PromiseLike<T>) => void;
      reject: (reason?: unknown) => void;
    };
  };
  if (typeof promise.withResolvers === "function") {
    return;
  }

  Object.defineProperty(promise, "withResolvers", {
    configurable: true,
    writable: true,
    value: <T>() => {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const pending = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      return { promise: pending, resolve, reject };
    }
  });
}

/**
 * Engine features PDF.js 4+ calls in both the main thread and the worker.
 * Chromium < 114 (e.g. Qi-An-Xin 102, 360) lacks `transferToFixedLength`, and
 * core-js only shims it when structured-clone transfer is detectable (#179).
 */
function engineLacksPdfJsBuiltins(): boolean {
  const promise = Promise as PromiseConstructor & { withResolvers?: unknown };
  const arrayBufferPrototype = ArrayBuffer.prototype as ArrayBuffer & { transferToFixedLength?: unknown };
  return typeof promise.withResolvers !== "function" || typeof arrayBufferPrototype.transferToFixedLength !== "function";
}

function installArrayBufferTransferPolyfill(): void {
  const prototype = ArrayBuffer.prototype as ArrayBuffer & {
    transfer?: (length?: number) => ArrayBuffer;
    transferToFixedLength?: (length?: number) => ArrayBuffer;
  };
  const copyBuffer = function (this: ArrayBuffer, length?: number): ArrayBuffer {
    const byteLength = length === undefined ? this.byteLength : Math.max(0, Math.trunc(Number(length)) || 0);
    const next = new ArrayBuffer(byteLength);
    new Uint8Array(next).set(new Uint8Array(this, 0, Math.min(byteLength, this.byteLength)));
    return next;
  };
  for (const name of ["transferToFixedLength", "transfer"] as const) {
    if (typeof prototype[name] !== "function") {
      Object.defineProperty(prototype, name, { configurable: true, writable: true, value: copyBuffer });
    }
  }
}

/** Source of the shims injected into the PDF.js worker realm before it loads. */
const PDF_WORKER_POLYFILL_SOURCE = `
if (typeof Promise.withResolvers !== "function") {
  Object.defineProperty(Promise, "withResolvers", { configurable: true, writable: true, value: function () {
    var resolve, reject;
    var promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
    return { promise: promise, resolve: resolve, reject: reject };
  } });
}
["transferToFixedLength", "transfer"].forEach(function (name) {
  if (typeof ArrayBuffer.prototype[name] !== "function") {
    Object.defineProperty(ArrayBuffer.prototype, name, { configurable: true, writable: true, value: function (length) {
      var size = length === undefined ? this.byteLength : Math.max(0, Math.trunc(Number(length)) || 0);
      var next = new ArrayBuffer(size);
      new Uint8Array(next).set(new Uint8Array(this, 0, Math.min(size, this.byteLength)));
      return next;
    } });
  }
});
`;

function createPolyfilledPdfWorker(pdf: PdfJsModule): { worker: Worker; pdfWorker: unknown } | undefined {
  const PdfWorker = (pdf as unknown as { PDFWorker?: new (params: { port: Worker }) => unknown }).PDFWorker;
  const workerSrc = pdf.GlobalWorkerOptions?.workerSrc;
  if (
    typeof PdfWorker !== "function" ||
    !workerSrc ||
    typeof Worker === "undefined" ||
    typeof Blob === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return undefined;
  }
  let bootstrapUrl: string | undefined;
  try {
    const absoluteWorkerSrc = new URL(workerSrc, document.baseURI).href;
    const source = `${PDF_WORKER_POLYFILL_SOURCE}\nimport(${JSON.stringify(absoluteWorkerSrc)});\n`;
    bootstrapUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const worker = new Worker(bootstrapUrl, { type: "module" });
    const pdfWorker = new PdfWorker({ port: worker });
    return { worker, pdfWorker };
  } catch (error) {
    console.warn("Failed to start polyfilled PDF.js worker, using default worker:", error);
    return undefined;
  } finally {
    // The worker has already fetched the bootstrap script synchronously enough
    // for module loading; revoking later avoids leaking the blob URL.
    if (bootstrapUrl) {
      const url = bootstrapUrl;
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
  }
}

const PDF_CONTENT_ERROR_NAMES = new Set([
  "InvalidPDFException",
  "PasswordException",
  "MissingPDFException",
  "UnexpectedResponseException",
  "ResponseException",
  "AbortException"
]);

/** Retry on the main thread only for worker/runtime start-up failures, not broken PDFs. */
function shouldRetryPdfOnMainThread(error: unknown): boolean {
  if (typeof window === "undefined" || (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker) {
    return false;
  }
  if (isEncryptedError(error)) {
    return false;
  }
  const name = typeof error === "object" && error !== null && "name" in error ? String((error as { name?: unknown }).name) : "";
  return !PDF_CONTENT_ERROR_NAMES.has(name);
}

async function loadPdfMainThreadWorker(
  options: Pick<PdfDocumentPreviewOptions, "pdfjs" | "mainThreadWorker">,
  legacy: boolean
): Promise<unknown> {
  try {
    const loader =
      options.mainThreadWorker ||
      (options.pdfjs
        ? undefined
        : () => (legacy ? import("pdfjs-dist/legacy/build/pdf.worker.mjs") : import("pdfjs-dist/build/pdf.worker.mjs")));
    const module = (await loader?.()) as { WorkerMessageHandler?: unknown } | undefined;
    return module?.WorkerMessageHandler ? module : undefined;
  } catch (error) {
    console.warn("Failed to load PDF.js main-thread worker:", error);
    return undefined;
  }
}
