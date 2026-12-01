import {
  getA4PixelHeight,
  getA4PixelWidth,
  prepareA4PdfClone,
  type PaperOrientation,
} from '../components/A4FitPreview.tsx';
import { isCapacitorRuntime } from './api.ts';
import { saveBlobFile } from './nativeExport.ts';

export interface PdfExportProgress {
  done: number;
  total: number;
}

export interface PdfExportOptions {
  onProgress?: (progress: PdfExportProgress) => void;
}

let cachedNikoshDataUrl: string | null = null;
let cachedNikoshBanDataUrl: string | null = null;
let fontsPreloaded = false;
let fontLoadPromise: Promise<{
  nikoshDataUrl: string;
  nikoshBanDataUrl: string;
}> | null = null;

const encodedStyleCache = new Map<string, string>();
let jsPdfModulePromise: Promise<typeof import('jspdf')> | null = null;

function loadJsPdfModule(): Promise<typeof import('jspdf')> {
  if (!jsPdfModulePromise) {
    jsPdfModulePromise = import('jspdf');
  }
  return jsPdfModulePromise;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function fetchFontAsDataUrl(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { cache: 'force-cache' });
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('text/html')) return null;
    const buf = await res.arrayBuffer();
    return `data:font/ttf;base64,${arrayBufferToBase64(buf)}`;
  } catch {
    return null;
  }
}

export async function ensureNikoshFontsReady(): Promise<{
  nikoshDataUrl: string;
  nikoshBanDataUrl: string;
}> {
  if (
    cachedNikoshDataUrl &&
    cachedNikoshBanDataUrl &&
    fontsPreloaded
  ) {
    return {
      nikoshDataUrl: cachedNikoshDataUrl,
      nikoshBanDataUrl: cachedNikoshBanDataUrl,
    };
  }

  if (fontLoadPromise) {
    return fontLoadPromise;
  }

  fontLoadPromise = (async () => {
    if (!cachedNikoshDataUrl || !cachedNikoshBanDataUrl) {
      const [nikoshUrl, nikoshBanUrl] = await Promise.all([
        cachedNikoshDataUrl
          ? Promise.resolve(cachedNikoshDataUrl)
          : fetchFontAsDataUrl('/fonts/Nikosh.ttf'),
        cachedNikoshBanDataUrl
          ? Promise.resolve(cachedNikoshBanDataUrl)
          : fetchFontAsDataUrl('/fonts/NikoshBAN.ttf'),
      ]);
      if (nikoshUrl) cachedNikoshDataUrl = nikoshUrl;
      if (nikoshBanUrl) cachedNikoshBanDataUrl = nikoshBanUrl;
    }

    if (
      cachedNikoshDataUrl &&
      !fontsPreloaded &&
      typeof FontFace !== 'undefined' &&
      document.fonts
    ) {
      try {
        const banUrl = cachedNikoshBanDataUrl || cachedNikoshDataUrl;
        const faces = [
          new FontFace('Nikosh', `url("${cachedNikoshDataUrl}")`, {
            weight: '400',
            style: 'normal',
          }),
          new FontFace('Nikosh', `url("${cachedNikoshDataUrl}")`, {
            weight: '700',
            style: 'normal',
          }),
          new FontFace('NikoshBAN', `url("${banUrl}")`, {
            weight: '400',
            style: 'normal',
          }),
          new FontFace('NikoshBAN', `url("${banUrl}")`, {
            weight: '700',
            style: 'normal',
          }),
        ];
        await Promise.all(faces.map((f) => f.load()));
        for (const f of faces) {
          document.fonts.add(f);
        }
        await Promise.all([
          document.fonts.load('400 13px "Nikosh"'),
          document.fonts.load('700 13px "Nikosh"'),
          document.fonts.load('400 13px "NikoshBAN"'),
        ]);
        fontsPreloaded = true;
      } catch {
        // Fall back to stylesheet @font-face
      }
    }

    if (document.fonts?.ready) {
      await document.fonts.ready;
    }

    return {
      nikoshDataUrl: cachedNikoshDataUrl || '',
      nikoshBanDataUrl: cachedNikoshBanDataUrl || cachedNikoshDataUrl || '',
    };
  })();

  try {
    return await fontLoadPromise;
  } finally {
    fontLoadPromise = null;
  }
}

/**
 * Pre-warms fonts, CSS style cache, and PDF builder in the background
 * so clicking "PDF ডাউনলোড" starts rendering immediately.
 */
export async function warmPdfExporter(
  orientation?: PaperOrientation
): Promise<void> {
  const { nikoshDataUrl, nikoshBanDataUrl } = await ensureNikoshFontsReady();
  void loadJsPdfModule().catch(() => {});
  if (orientation) {
    getEncodedPdfStyleBlock(orientation, nikoshDataUrl, nikoshBanDataUrl);
  } else {
    getEncodedPdfStyleBlock('portrait', nikoshDataUrl, nikoshBanDataUrl);
    getEncodedPdfStyleBlock('landscape', nikoshDataUrl, nikoshBanDataUrl);
  }
}

function buildPageCoreCss(
  orientation: PaperOrientation,
  nikoshDataUrl: string,
  nikoshBanDataUrl: string
): string {
  const mmHeight = orientation === 'portrait' ? '297mm' : '210mm';
  const pxW = getA4PixelWidth(orientation);
  const banFontUrl = nikoshBanDataUrl || nikoshDataUrl;
  const includeSeparateBan = Boolean(banFontUrl && banFontUrl !== nikoshDataUrl);

  // Deduplicated @font-face (100 900 range avoids embedding each 1MB TTF twice)
  const fontFaceCss = nikoshDataUrl
    ? `
    @font-face {
      font-family: "Nikosh";
      src: url("${nikoshDataUrl}") format("truetype");
      font-weight: 100 900;
      font-style: normal;
    }
    ${
      includeSeparateBan
        ? `@font-face {
      font-family: "NikoshBAN";
      src: url("${banFontUrl}") format("truetype");
      font-weight: 100 900;
      font-style: normal;
    }`
        : ''
    }
    .font-nikosh, .font-nikosh *,
    .font-mono-num, .font-mono-num *,
    .a4-sheet-page, .a4-sheet-page *,
    #challanReportPrintArea, #challanReportPrintArea *,
    #templateReportPrintArea, #templateReportPrintArea * {
      font-family: "Nikosh", "NikoshBAN", serif !important;
    }`
    : '';

  return `${fontFaceCss}
    *, *::before, *::after {
      box-sizing: border-box;
    }
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      width: ${pxW}px !important;
      background: #ffffff !important;
      color: #000000;
      font-family: "Nikosh", "NikoshBAN", serif;
    }
    h1, h2, h3, h4, p, ul, ol {
      margin: 0;
      padding: 0;
    }
    img {
      display: block;
      max-width: 100%;
    }
    .font-mono-num {
      font-variant-numeric: tabular-nums;
    }
    .a4-sheet-page {
      font-family: "Nikosh", "NikoshBAN", serif;
      color: #000000;
      width: ${pxW}px !important;
      max-width: ${pxW}px !important;
      min-height: ${mmHeight} !important;
      margin: 0 !important;
      padding: 7.5mm 6mm 7.5mm 6mm !important;
      background: #ffffff !important;
      border: none !important;
      box-shadow: none !important;
      display: flex !important;
      flex-direction: column !important;
      justify-content: space-between !important;
      box-sizing: border-box !important;
    }
    .a4-verification-page {
      padding: 6mm 7mm 6mm 7mm !important;
      min-height: ${mmHeight} !important;
      max-height: ${mmHeight} !important;
      overflow: hidden !important;
    }
    .a4-register-page {
      height: ${mmHeight} !important;
      min-height: ${mmHeight} !important;
      max-height: ${mmHeight} !important;
      overflow: hidden !important;
    }
    .a4-page-content {
      flex: 1 1 auto !important;
      min-height: 0 !important;
      display: flex !important;
      flex-direction: column !important;
    }
    .a4-register-page .a4-page-content {
      overflow: hidden !important;
      padding-bottom: 3px !important;
      margin-bottom: 2px !important;
    }
    .template-doc-body {
      width: 100%;
      font-size: 14px;
    }
    .template-doc-body h1,
    .template-doc-body h2,
    .template-doc-body h3 {
      font-weight: bold;
      margin: 0.35em 0;
    }
    .template-doc-body p {
      margin: 0.3em 0;
      line-height: 1.5;
    }
    .a4-sheet-page table,
    #challanReportPrintArea table,
    .template-doc-body table {
      width: 100% !important;
      border-collapse: collapse !important;
      table-layout: fixed !important;
      border: 1px solid #000000 !important;
    }
    .a4-sheet-page th,
    .a4-sheet-page td,
    #challanReportPrintArea th,
    #challanReportPrintArea td,
    .template-doc-body th,
    .template-doc-body td {
      font-family: "Nikosh", "NikoshBAN", serif !important;
      font-size: 13px;
      border: 1px solid #000000 !important;
      color: #000000 !important;
      padding: 2.5px 3px;
      vertical-align: middle !important;
      white-space: normal;
      overflow: visible !important;
      overflow-wrap: break-word;
      word-wrap: break-word;
      word-break: normal;
      line-height: 1.32 !important;
      box-sizing: border-box !important;
    }
    .a4-sheet-page td > *,
    .a4-sheet-page th > * {
      max-width: 100%;
      overflow-wrap: inherit;
      word-break: inherit;
    }
    .a4-sheet-page th,
    #challanReportPrintArea th,
    .template-doc-body th {
      font-weight: bold !important;
      background-color: #f1f5f9 !important;
    }
    .a4-page-footer {
      flex-shrink: 0 !important;
      position: relative !important;
      z-index: 2 !important;
      background: #ffffff !important;
      margin-top: auto !important;
      padding-top: 6px !important;
      padding-bottom: 1px !important;
      border-top: 1px solid #475569 !important;
      display: flex !important;
      align-items: flex-end !important;
      justify-content: space-between !important;
      gap: 12px !important;
      font-size: 12.5px !important;
      color: #0f172a !important;
    }
  `;
}

function getEncodedPdfStyleBlock(
  orientation: PaperOrientation,
  nikoshDataUrl: string,
  nikoshBanDataUrl: string
): string {
  const key = `${orientation}:${nikoshDataUrl ? '1' : '0'}:${nikoshBanDataUrl ? '1' : '0'}`;
  const cached = encodedStyleCache.get(key);
  if (cached) return cached;
  const css = buildPageCoreCss(orientation, nikoshDataUrl, nikoshBanDataUrl);
  const encoded = encodeURIComponent(`<style><![CDATA[${css}]]></style>`);
  encodedStyleCache.set(key, encoded);
  return encoded;
}

function sanitizeUnsupportedCssColors(clonedDoc: Document) {
  clonedDoc.querySelectorAll('style').forEach((styleNode) => {
    const css = styleNode.textContent || '';
    if (
      css.includes('oklch(') ||
      css.includes('oklab(') ||
      css.includes('color-mix(')
    ) {
      styleNode.textContent = css
        .replace(/oklch\([^)]*\)/g, '#0f172a')
        .replace(/oklab\([^)]*\)/g, '#0f172a')
        .replace(/color-mix\([^)]*\)/g, '#e2e8f0');
    }
  });
}

function injectNikoshIntoClone(
  clonedDoc: Document,
  orientation: PaperOrientation,
  nikoshDataUrl: string,
  nikoshBanDataUrl: string,
  sanitizeColors = false
) {
  prepareA4PdfClone(clonedDoc, orientation);

  clonedDoc
    .querySelectorAll('link[rel="stylesheet"], link[rel="preconnect"]')
    .forEach((link) => {
      const href = link.getAttribute('href') || '';
      if (href.startsWith('http://') || href.startsWith('https://')) {
        link.remove();
      }
    });

  if (sanitizeColors) {
    sanitizeUnsupportedCssColors(clonedDoc);
  }

  const pxW = getA4PixelWidth(orientation);
  const styleEl = clonedDoc.createElement('style');
  styleEl.textContent = `${buildPageCoreCss(orientation, nikoshDataUrl, nikoshBanDataUrl)}
    .html2pdf__overlay {
      position: fixed !important;
      left: 0 !important;
      right: auto !important;
      top: 0 !important;
      bottom: auto !important;
      width: ${pxW}px !important;
      margin: 0 !important;
      padding: 0 !important;
      background: #ffffff !important;
    }
    .html2pdf__container {
      position: static !important;
      left: 0 !important;
      right: auto !important;
      top: 0 !important;
      width: ${pxW}px !important;
      max-width: ${pxW}px !important;
      margin: 0 !important;
      padding: 0 !important;
      background: #ffffff !important;
    }
  `;
  clonedDoc.head.appendChild(styleEl);
}

interface MinimalJsPdf {
  addPage: (format?: string, orientation?: string) => void;
  addImage: (
    imageData: string | Uint8Array,
    format: string,
    x: number,
    y: number,
    w: number,
    h: number,
    alias?: string,
    compression?: 'NONE' | 'FAST' | 'MEDIUM' | 'SLOW'
  ) => void;
  output: (type: 'blob' | 'arraybuffer') => Blob | ArrayBuffer;
  save: (filename?: string) => void;
}

interface EncodedPageSlice {
  bytes: Uint8Array;
  drawX: number;
  drawY: number;
  drawW: number;
  drawH: number;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

async function buildExternalImageDataMap(
  pageNodes: HTMLElement[]
): Promise<Map<string, string>> {
  const uniqueUrls = new Set<string>();
  for (const page of pageNodes) {
    page.querySelectorAll('img').forEach((img) => {
      const rawSrc = img.getAttribute('src') || '';
      const resolvedSrc = img.src || rawSrc;
      if (rawSrc && !rawSrc.startsWith('data:')) {
        uniqueUrls.add(rawSrc);
      }
      if (resolvedSrc && !resolvedSrc.startsWith('data:')) {
        uniqueUrls.add(resolvedSrc);
      }
    });
  }

  const map = new Map<string, string>();
  if (uniqueUrls.size === 0) return map;

  await Promise.all(
    Array.from(uniqueUrls).map(async (url) => {
      try {
        const res = await fetch(url, { cache: 'force-cache' });
        if (!res.ok) return;
        const blob = await res.blob();
        const dataUrl = await blobToDataUrl(blob);
        if (dataUrl.startsWith('data:')) {
          map.set(url, dataUrl);
        }
      } catch {
        // Ignore unfetchable external URL; fallback renderer will handle if needed
      }
    })
  );
  return map;
}

async function canvasToJpegBytes(
  canvas: HTMLCanvasElement,
  quality: number
): Promise<Uint8Array> {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('toBlob returned null'))),
        'image/jpeg',
        quality
      );
    });
    return new Uint8Array(await blob.arrayBuffer());
  }
  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  const base64 = dataUrl.split(',')[1] || '';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function renderPageDirectViaSvgCanvas(
  pageEl: HTMLElement,
  orientation: PaperOrientation,
  scale: number,
  encodedCssBlock: string,
  imgDataMap: Map<string, string>
): Promise<HTMLCanvasElement> {
  const pxW = getA4PixelWidth(orientation);
  const expectedPxH = getA4PixelHeight(orientation);
  const isLockedA4 =
    pageEl.classList.contains('a4-register-page') ||
    pageEl.classList.contains('a4-verification-page');
  const renderW = Math.max(pxW, pageEl.offsetWidth || pxW);
  const renderH = isLockedA4
    ? expectedPxH
    : Math.max(expectedPxH, pageEl.scrollHeight || expectedPxH);

  const clone = pageEl.cloneNode(true) as HTMLElement;
  clone.style.margin = '0';
  clone.style.border = 'none';
  clone.style.boxShadow = 'none';
  clone.style.width = `${renderW}px`;
  clone.style.maxWidth = `${renderW}px`;

  clone.querySelectorAll('script, noscript').forEach((n) => n.remove());

  if (imgDataMap.size > 0) {
    clone.querySelectorAll('img').forEach((img) => {
      const rawSrc = img.getAttribute('src') || '';
      const resolved =
        imgDataMap.get(rawSrc) ||
        imgDataMap.get((img as HTMLImageElement).src || '');
      if (resolved) {
        img.setAttribute('src', resolved);
      }
    });
  }

  const serializer = new XMLSerializer();
  const xhtmlStr = serializer.serializeToString(clone);

  const svgHead =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${renderW}" height="${renderH}">` +
    `<foreignObject x="0" y="0" width="${renderW}" height="${renderH}">` +
    `<div xmlns="http://www.w3.org/1999/xhtml" style="width:${renderW}px;margin:0;padding:0;background:#ffffff;">`;
  const svgTail = `</div></foreignObject></svg>`;

  const svgUrl =
    'data:image/svg+xml;charset=utf-8,' +
    encodeURIComponent(svgHead) +
    encodedCssBlock +
    encodeURIComponent(xhtmlStr) +
    encodeURIComponent(svgTail);

  const img = new Image();
  img.decoding = 'sync';

  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error('SVG page render timeout')),
      10000
    );
    img.onload = () => {
      window.clearTimeout(timer);
      resolve();
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      reject(new Error('SVG page render error'));
    };
    img.src = svgUrl;
  });

  if (typeof img.decode === 'function') {
    await img.decode().catch(() => {});
  }

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(renderW * scale));
  canvas.height = Math.max(1, Math.round(renderH * scale));
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    throw new Error('2D canvas context unavailable');
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.scale(scale, scale);
  ctx.drawImage(img, 0, 0);
  ctx.restore();

  return canvas;
}

async function renderPageFallbackViaHtml2Pdf(
  target: HTMLElement,
  filename: string,
  orientation: PaperOrientation,
  scale: number,
  nikoshDataUrl: string,
  nikoshBanDataUrl: string,
  useForeignObject: boolean
): Promise<HTMLCanvasElement> {
  const html2pdfModule = await import('html2pdf.js');
  const html2pdf = html2pdfModule.default;
  const pxW = getA4PixelWidth(orientation);

  const pinStyle = document.createElement('style');
  pinStyle.id = 'pdf-pin-left-style';
  pinStyle.textContent = `
    .html2pdf__overlay {
      position: fixed !important;
      left: 0 !important;
      right: auto !important;
      top: 0 !important;
      bottom: auto !important;
      width: ${pxW}px !important;
      margin: 0 !important;
      padding: 0 !important;
    }
    .html2pdf__container {
      position: static !important;
      left: 0 !important;
      right: auto !important;
      top: 0 !important;
      margin: 0 !important;
      padding: 0 !important;
      width: ${pxW}px !important;
      max-width: ${pxW}px !important;
    }
  `;
  document.head.appendChild(pinStyle);

  try {
    const worker = html2pdf().set({
      margin: [0, 0, 0, 0],
      filename,
      image: { type: 'jpeg', quality: 0.92 },
      html2canvas: {
        scale,
        useCORS: true,
        allowTaint: false,
        logging: false,
        imageTimeout: 4000,
        foreignObjectRendering: useForeignObject,
        backgroundColor: '#ffffff',
        x: 0,
        y: 0,
        scrollX: 0,
        scrollY: 0,
        width: pxW,
        windowWidth: pxW,
        onclone: (clonedDoc: Document) =>
          injectNikoshIntoClone(
            clonedDoc,
            orientation,
            nikoshDataUrl,
            nikoshBanDataUrl,
            !useForeignObject
          ),
      },
      jsPDF: {
        unit: 'mm',
        format: 'a4',
        orientation,
      },
      pagebreak: { mode: [] },
    } as Record<string, unknown>);

    const timeoutMs = useForeignObject ? 12000 : 18000;
    const canvas = await Promise.race<HTMLCanvasElement>([
      worker.from(target).toCanvas().get('canvas') as Promise<HTMLCanvasElement>,
      new Promise<HTMLCanvasElement>((_, reject) =>
        window.setTimeout(() => reject(new Error('PDF canvas timeout')), timeoutMs)
      ),
    ]);

    if (!canvas || canvas.width < 10 || canvas.height < 10) {
      throw new Error('Empty canvas rendered');
    }
    return canvas;
  } finally {
    pinStyle.remove();
  }
}

async function createJsPdfDocument(
  filename: string,
  orientation: PaperOrientation,
  a4Ratio: number
): Promise<MinimalJsPdf> {
  try {
    const jspdfMod = await loadJsPdfModule();
    const JsPDFCtor = jspdfMod.jsPDF || (jspdfMod as unknown as { default: typeof jspdfMod.jsPDF }).default;
    if (typeof JsPDFCtor === 'function') {
      return new JsPDFCtor({
        unit: 'mm',
        format: 'a4',
        orientation,
        compress: true,
      }) as unknown as MinimalJsPdf;
    }
  } catch {
    // Fall back to html2pdf seed document
  }

  const html2pdfModule = await import('html2pdf.js');
  const html2pdf = html2pdfModule.default;
  const seedCanvas = document.createElement('canvas');
  seedCanvas.width = 64;
  seedCanvas.height = Math.floor(64 * a4Ratio);
  const seedCtx = seedCanvas.getContext('2d');
  if (seedCtx) {
    seedCtx.fillStyle = '#ffffff';
    seedCtx.fillRect(0, 0, seedCanvas.width, seedCanvas.height);
  }

  return (await html2pdf()
    .set({
      margin: [0, 0, 0, 0],
      filename,
      image: { type: 'jpeg', quality: 0.92 },
      jsPDF: { unit: 'mm', format: 'a4', orientation },
      pagebreak: { mode: [] },
    } as Record<string, unknown>)
    .from(seedCanvas)
    .toPdf()
    .get('pdf')) as MinimalJsPdf;
}

export async function downloadNikoshPdf(
  element: HTMLElement,
  filename: string,
  orientation: PaperOrientation,
  options?: PdfExportOptions
): Promise<void> {
  // Yield one paint frame immediately so UI spinner/progress renders smoothly on click
  await new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve());
    } else {
      window.setTimeout(resolve, 0);
    }
  });

  const foundPages = Array.from(
    element.querySelectorAll<HTMLElement>('.a4-sheet-page')
  );
  const pageNodes = foundPages.length > 0 ? foundPages : [element];
  const totalPages = pageNodes.length;

  options?.onProgress?.({ done: 0, total: totalPages });

  const [{ nikoshDataUrl, nikoshBanDataUrl }, imgDataMap] = await Promise.all([
    ensureNikoshFontsReady(),
    buildExternalImageDataMap(pageNodes),
  ]);

  const encodedCssBlock = getEncodedPdfStyleBlock(
    orientation,
    nikoshDataUrl,
    nikoshBanDataUrl
  );

  const a4W = orientation === 'portrait' ? 210 : 297;
  const a4H = orientation === 'portrait' ? 297 : 210;
  const a4Ratio = a4H / a4W;

  // Adaptive crisp DPI & JPEG quality keeps large multi-page PDFs fast and lightweight
  const renderScale =
    totalPages <= 8 ? 2 : totalPages <= 22 ? 1.65 : 1.45;
  const jpegQuality = totalPages <= 8 ? 0.94 : totalPages <= 22 ? 0.91 : 0.89;

  const pdfPromise = createJsPdfDocument(filename, orientation, a4Ratio);

  const encodePageToSlices = async (
    pageEl: HTMLElement
  ): Promise<EncodedPageSlice[]> => {
    let pageCanvas: HTMLCanvasElement;
    try {
      pageCanvas = await renderPageDirectViaSvgCanvas(
        pageEl,
        orientation,
        renderScale,
        encodedCssBlock,
        imgDataMap
      );
    } catch {
      try {
        pageCanvas = await renderPageFallbackViaHtml2Pdf(
          pageEl,
          filename,
          orientation,
          renderScale,
          nikoshDataUrl,
          nikoshBanDataUrl,
          true
        );
      } catch {
        pageCanvas = await renderPageFallbackViaHtml2Pdf(
          pageEl,
          filename,
          orientation,
          renderScale,
          nikoshDataUrl,
          nikoshBanDataUrl,
          false
        );
      }
    }

    const canvasRatio = pageCanvas.height / pageCanvas.width;
    const isSinglePageLocked =
      pageEl.classList.contains('a4-verification-page') ||
      pageEl.classList.contains('a4-register-page') ||
      canvasRatio <= a4Ratio * 1.25;

    const slices: EncodedPageSlice[] = [];

    if (isSinglePageLocked) {
      const fitScale = Math.min(
        a4W / pageCanvas.width,
        a4H / pageCanvas.height
      );
      const drawW = pageCanvas.width * fitScale;
      const drawH = pageCanvas.height * fitScale;
      const offsetX = Math.max(0, (a4W - drawW) / 2);
      const bytes = await canvasToJpegBytes(pageCanvas, jpegQuality);
      slices.push({
        bytes,
        drawX: offsetX,
        drawY: 0,
        drawW,
        drawH,
      });
    } else {
      const slicePxHeight = Math.floor(pageCanvas.width * a4Ratio);
      const sliceCanvas = document.createElement('canvas');
      const sliceCtx = sliceCanvas.getContext('2d', { alpha: false });
      sliceCanvas.width = pageCanvas.width;

      for (let y = 0; y < pageCanvas.height; y += slicePxHeight) {
        const remaining = pageCanvas.height - y;
        if (remaining < 16 && slices.length > 0) break;
        const h = Math.min(slicePxHeight, remaining);
        sliceCanvas.height = h;
        if (sliceCtx) {
          sliceCtx.fillStyle = '#ffffff';
          sliceCtx.fillRect(0, 0, sliceCanvas.width, h);
          sliceCtx.drawImage(
            pageCanvas,
            0,
            y,
            pageCanvas.width,
            h,
            0,
            0,
            pageCanvas.width,
            h
          );
        }
        const drawH = (h * a4W) / pageCanvas.width;
        const bytes = await canvasToJpegBytes(sliceCanvas, jpegQuality);
        slices.push({
          bytes,
          drawX: 0,
          drawY: 0,
          drawW: a4W,
          drawH,
        });
      }
      sliceCanvas.width = 0;
      sliceCanvas.height = 0;
    }

    // Free large bitmap memory right away before queuing the next page
    pageCanvas.width = 0;
    pageCanvas.height = 0;

    return slices;
  };

  // Controlled concurrency pool keeps CPU saturated without stalling UI or spiking RAM
  const orderedSlices: EncodedPageSlice[][] = new Array(totalPages);
  const concurrency = Math.min(
    totalPages,
    isCapacitorRuntime() ? 2 : 3
  );
  let cursor = 0;
  let completed = 0;

  const runWorker = async () => {
    while (cursor < totalPages) {
      const idx = cursor++;
      orderedSlices[idx] = await encodePageToSlices(pageNodes[idx]);
      completed += 1;
      options?.onProgress?.({ done: completed, total: totalPages });
      // Brief yield so progress spinner/badge updates smoothly on main thread
      if (completed < totalPages) {
        await new Promise<void>((r) => window.setTimeout(r, 0));
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

  const pdf = await pdfPromise;
  let pdfPageCount = 0;
  for (const pageSlices of orderedSlices) {
    for (const s of pageSlices) {
      if (pdfPageCount > 0) {
        pdf.addPage('a4', orientation);
      }
      pdf.addImage(
        s.bytes,
        'JPEG',
        s.drawX,
        s.drawY,
        s.drawW,
        s.drawH,
        undefined,
        'FAST'
      );
      pdfPageCount += 1;
    }
  }

  if (isCapacitorRuntime()) {
    const pdfOutput = pdf.output('blob');
    const pdfBlob =
      pdfOutput instanceof Blob
        ? pdfOutput
        : new Blob([pdfOutput], { type: 'application/pdf' });
    await saveBlobFile(pdfBlob, filename, 'application/pdf');
    return;
  }

  pdf.save(filename);
}
