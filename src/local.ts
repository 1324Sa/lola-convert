// Conversions that run entirely on the phone / computer. Files never leave the device.
import { PDFDocument, degrees } from "pdf-lib";
// The "legacy" build includes fallbacks for older Android WebViews.
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import JSZip from "jszip";

// Served from public/ as .js (see scripts/copy-worker.mjs).
pdfjs.GlobalWorkerOptions.workerSrc = new URL(import.meta.env.BASE_URL + "pdf.worker.min.js", document.baseURI).href;

export interface OutFile {
  name: string;
  blob: Blob;
}

export const stem = (name: string) => name.replace(/\.[^.]+$/, "") || "file";
export const extOf = (name: string) => (name.match(/\.([^.]+)$/)?.[1] || "").toLowerCase();

const IMAGE_MIME: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

async function loadImage(file: Blob): Promise<ImageBitmap | HTMLImageElement> {
  try {
    return await createImageBitmap(file);
  } catch {
    // Some formats (e.g. SVG, some BMP/ICO) only decode through <img>
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }
}

function canvasToBlob(c: HTMLCanvasElement, type: string, quality = 0.92): Promise<Blob> {
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("This image format isn't supported here."))), type, quality));
}

/** JPG / PNG / WebP conversion. */
export async function convertImage(file: File, to: "jpg" | "png" | "webp", quality = 0.92): Promise<OutFile> {
  const img = await loadImage(file);
  const c = document.createElement("canvas");
  c.width = img.width;
  c.height = img.height;
  const ctx = c.getContext("2d")!;
  if (to === "jpg") {
    ctx.fillStyle = "#fff"; // JPG has no transparency
    ctx.fillRect(0, 0, c.width, c.height);
  }
  ctx.drawImage(img, 0, 0);
  const blob = await canvasToBlob(c, IMAGE_MIME[to], quality);
  if (blob.type !== IMAGE_MIME[to]) throw new Error(`This device can't create ${to.toUpperCase()} files.`);
  return { name: `${stem(file.name)}.${to}`, blob };
}

async function imageAsJpegBytes(file: Blob): Promise<{ bytes: Uint8Array; w: number; h: number; png: boolean }> {
  const t = file.type;
  if (t === "image/jpeg" || t === "image/png") {
    const img = await loadImage(file);
    return { bytes: new Uint8Array(await file.arrayBuffer()), w: img.width, h: img.height, png: t === "image/png" };
  }
  const img = await loadImage(file);
  const c = document.createElement("canvas");
  c.width = img.width;
  c.height = img.height;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0);
  const b = await canvasToBlob(c, "image/jpeg", 0.92);
  return { bytes: new Uint8Array(await b.arrayBuffer()), w: img.width, h: img.height, png: false };
}

/** Puts images into one PDF, one image per A4 page (portrait or landscape to fit). */
export async function imagesToPdf(files: Blob[], name: string, fit: "a4" | "original" = "a4"): Promise<OutFile> {
  const pdf = await PDFDocument.create();
  const A4: [number, number] = [595.28, 841.89];
  for (const f of files) {
    const im = await imageAsJpegBytes(f);
    const emb = im.png ? await pdf.embedPng(im.bytes) : await pdf.embedJpg(im.bytes);
    if (fit === "original") {
      const page = pdf.addPage([emb.width, emb.height]);
      page.drawImage(emb, { x: 0, y: 0, width: emb.width, height: emb.height });
      continue;
    }
    const landscape = emb.width > emb.height;
    const [pw, ph] = landscape ? [A4[1], A4[0]] : A4;
    const margin = 24;
    const s = Math.min((pw - margin * 2) / emb.width, (ph - margin * 2) / emb.height, 1.5);
    const w = emb.width * s;
    const h = emb.height * s;
    const page = pdf.addPage([pw, ph]);
    page.drawImage(emb, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
  }
  return { name: `${name}.pdf`, blob: new Blob([(await pdf.save()) as BlobPart], { type: "application/pdf" }) };
}

/** Merges PDFs (in the given order) into one. */
export async function mergePdfs(files: { name: string; blob: Blob }[], name: string): Promise<OutFile> {
  const out = await PDFDocument.create();
  for (const f of files) {
    const src = await PDFDocument.load(await f.blob.arrayBuffer(), { ignoreEncryption: true });
    const pages = await out.copyPages(src, src.getPageIndices());
    pages.forEach((p) => out.addPage(p));
  }
  return { name: `${name}.pdf`, blob: new Blob([(await out.save()) as BlobPart], { type: "application/pdf" }) };
}

export async function pageCount(file: Blob): Promise<number> {
  const d = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
  return d.getPageCount();
}

/** "1-3, 5, 8-" → zero-based page indexes. */
export function parseRanges(text: string, total: number): number[] {
  const out: number[] = [];
  for (const part of text.split(/[,،\s]+/).filter(Boolean)) {
    const m = part.match(/^(\d*)\s*-\s*(\d*)$/);
    let a: number, b: number;
    if (m) {
      a = m[1] ? +m[1] : 1;
      b = m[2] ? +m[2] : total;
    } else if (/^\d+$/.test(part)) {
      a = b = +part;
    } else throw new Error(`"${part}" isn't a page number or range (example: 1-3, 5).`);
    if (a < 1 || b > total || a > b) throw new Error(`Pages must be between 1 and ${total}.`);
    for (let i = a; i <= b; i++) out.push(i - 1);
  }
  if (!out.length) throw new Error("Type the pages you want, for example 1-3, 5.");
  return out;
}

/** Makes a new PDF with only the chosen pages. */
export async function extractPages(file: File, pages: number[], suffix = "pages"): Promise<OutFile> {
  const src = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
  const out = await PDFDocument.create();
  (await out.copyPages(src, pages)).forEach((p) => out.addPage(p));
  return { name: `${stem(file.name)}-${suffix}.pdf`, blob: new Blob([(await out.save()) as BlobPart], { type: "application/pdf" }) };
}

/** Every page as its own PDF, zipped. */
export async function splitAll(file: File): Promise<OutFile> {
  const src = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
  const zip = new JSZip();
  const n = src.getPageCount();
  const pad = String(n).length;
  for (let i = 0; i < n; i++) {
    const out = await PDFDocument.create();
    const [p] = await out.copyPages(src, [i]);
    out.addPage(p);
    zip.file(`${stem(file.name)}-page-${String(i + 1).padStart(pad, "0")}.pdf`, await out.save());
  }
  return { name: `${stem(file.name)}-pages.zip`, blob: await zip.generateAsync({ type: "blob" }) };
}

/** Rotates every page by the given angle. */
export async function rotatePdf(file: File, angle: 90 | 180 | 270): Promise<OutFile> {
  const doc = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
  doc.getPages().forEach((p) => p.setRotation(degrees((p.getRotation().angle + angle) % 360)));
  return { name: `${stem(file.name)}-rotated.pdf`, blob: new Blob([(await doc.save()) as BlobPart], { type: "application/pdf" }) };
}

/** Renders PDF pages to images. One page → image; several → ZIP. */
export async function pdfToImages(
  file: File,
  to: "jpg" | "png",
  scale = 2,
  onProgress?: (done: number, total: number) => void,
): Promise<OutFile> {
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
  const doc = await task.promise;
  const outs: OutFile[] = [];
  const pad = String(doc.numPages).length;
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, viewport }).promise;
    const blob = await canvasToBlob(canvas, IMAGE_MIME[to], 0.92);
    outs.push({ name: `${stem(file.name)}-page-${String(i).padStart(pad, "0")}.${to}`, blob });
    page.cleanup();
    onProgress?.(i, doc.numPages);
  }
  await task.destroy();
  if (outs.length === 1) return { name: `${stem(file.name)}.${to}`, blob: outs[0].blob };
  const zip = new JSZip();
  outs.forEach((o) => zip.file(o.name, o.blob));
  return { name: `${stem(file.name)}-images.zip`, blob: await zip.generateAsync({ type: "blob" }) };
}
