import "./style.css";
import { Capacitor } from "@capacitor/core";
import { Filesystem, Directory } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import { App as CapApp } from "@capacitor/app";
import type { User } from "firebase/auth";
import { login, logout, watchAuth } from "./auth";
import { cloudCompress, cloudConvert, wakeServer } from "./cloud";
import type { OutFile } from "./local";

// The conversion engine (pdf-lib, pdf.js, JSZip) loads only when first needed,
// so the app always opens even on older phones.
let localMod: Promise<typeof import("./local")> | null = null;
const L = () => (localMod ??= import("./local"));
const extOf = (name: string) => (name.match(/\.([^.]+)$/)?.[1] || "").toLowerCase();
const stem = (name: string) => name.replace(/\.[^.]+$/, "") || "file";

const isNative = Capacitor.isNativePlatform();
const $app = document.getElementById("app")!;
const MAX_CLOUD_MB = 60;

// ------------------------------------------------------------- helpers ---
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, any> = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "class") el.className = v;
    else if (k === "html") el.innerHTML = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c != null && c !== false) el.append(c as any);
  return el;
}

function fmtSize(n = 0) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

let toastTimer: number | undefined;
function toast(msg: string) {
  document.querySelector(".toast")?.remove();
  const t = h("div", { class: "toast" }, msg);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.remove(), 3500);
}

function errText(e: any): string {
  const code = String(e?.code || "");
  const map: Record<string, string> = {
    "auth/invalid-credential": "Wrong email or password.",
    "auth/wrong-password": "Wrong email or password.",
    "auth/user-not-found": "No account with that email.",
    "auth/invalid-email": "That email address isn't valid.",
    "auth/network-request-failed": "No internet connection.",
    "auth/too-many-requests": "Too many attempts. Wait a few minutes.",
  };
  return map[code] || e?.message || String(e);
}

// ------------------------------------------------------------ file types ---
type Kind = "image" | "pdf" | "word" | "excel" | "ppt" | "other";
const KINDS: Record<Exclude<Kind, "other">, string[]> = {
  image: ["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif", "svg", "ico"],
  pdf: ["pdf"],
  word: ["doc", "docx", "odt", "rtf", "txt", "html", "htm"],
  excel: ["xls", "xlsx", "ods", "csv"],
  ppt: ["ppt", "pptx", "odp", "pps", "ppsx"],
};
function kindOf(f: File): Kind {
  const e = extOf(f.name);
  for (const [k, list] of Object.entries(KINDS)) if (list.includes(e)) return k as Kind;
  if (f.type.startsWith("image/")) return "image";
  return "other";
}
const KIND_ICON: Record<Kind, string> = { image: "🖼️", pdf: "📕", word: "📄", excel: "📊", ppt: "📽️", other: "📁" };

// ---------------------------------------------------------------- state ---
let files: File[] = [];
const results: OutFile[] = [];

interface Ctx {
  progress: (text: string, p?: number) => void;
}
interface Action {
  id: string;
  label: string;
  where: "device" | "cloud";
  run: (fs: File[], ctx: Ctx) => Promise<OutFile[]>;
}

function cloudProgress(ctx: Ctx, label: string) {
  return (phase: "wake" | "upload" | "convert", p: number) => {
    if (phase === "wake") ctx.progress(`Starting the converter… ${p}s (first use after a while takes up to 1–2 min)`);
    else if (phase === "upload") ctx.progress(`Uploading ${label}…`, p);
    else ctx.progress(`Converting ${label}…`);
  };
}

function eachCloud(to: string): Action["run"] {
  return async (fs, ctx) => {
    const out: OutFile[] = [];
    for (const [i, f] of fs.entries()) {
      if (f.size > MAX_CLOUD_MB * 1024 * 1024) throw new Error(`${f.name} is larger than ${MAX_CLOUD_MB} MB.`);
      const label = fs.length > 1 ? `${f.name} (${i + 1}/${fs.length})` : f.name;
      out.push(await cloudConvert(f, f.name, to, cloudProgress(ctx, label)));
    }
    return out;
  };
}

function eachLocal(fn: (f: File, ctx: Ctx) => Promise<OutFile>): Action["run"] {
  return async (fs, ctx) => {
    const out: OutFile[] = [];
    for (const [i, f] of fs.entries()) {
      ctx.progress(`Working on ${f.name}${fs.length > 1 ? ` (${i + 1}/${fs.length})` : ""}…`, i / fs.length);
      out.push(await fn(f, ctx));
    }
    return out;
  };
}

/** Converts any supported file to a PDF blob (locally for images/PDFs, in the cloud for Office files). */
async function toPdf(f: File, ctx: Ctx, label: string): Promise<OutFile> {
  const k = kindOf(f);
  if (k === "pdf") return { name: f.name, blob: f };
  if (k === "image") return (await L()).imagesToPdf([f], stem(f.name));
  return cloudConvert(f, f.name, "pdf", cloudProgress(ctx, label));
}

function actionsFor(fs: File[]): Action[] {
  if (!fs.length) return [];
  const kinds = new Set(fs.map(kindOf));
  const one = fs.length === 1;
  const only = (k: Kind) => kinds.size === 1 && kinds.has(k);
  const exts = new Set(fs.map((f) => extOf(f.name)));
  const acts: Action[] = [];

  if (kinds.has("other")) return acts;

  if (only("image")) {
    acts.push({
      id: "img-pdf",
      label: one ? "To PDF" : `All ${fs.length} images → one PDF`,
      where: "device",
      run: async (fs, ctx) => {
        ctx.progress("Building the PDF…");
        return [await (await L()).imagesToPdf(fs, one ? stem(fs[0].name) : "images")];
      },
    });
    for (const to of ["jpg", "png", "webp"] as const) {
      if (exts.size === 1 && (exts.has(to) || (to === "jpg" && exts.has("jpeg")))) continue;
      acts.push({ id: `img-${to}`, label: `To ${to.toUpperCase()}`, where: "device", run: eachLocal(async (f) => (await L()).convertImage(f, to)) });
    }
  }

  if (only("pdf")) {
    acts.push({ id: "pdf-docx", label: "To Word (editable)", where: "cloud", run: eachCloud("docx") });
    acts.push({
      id: "pdf-jpg",
      label: "To JPG images",
      where: "device",
      run: eachLocal(async (f, ctx) => (await L()).pdfToImages(f, "jpg", 2, (d, t) => ctx.progress(`Page ${d} of ${t}…`, d / t))),
    });
    acts.push({
      id: "pdf-png",
      label: "To PNG images",
      where: "device",
      run: eachLocal(async (f, ctx) => (await L()).pdfToImages(f, "png", 2, (d, t) => ctx.progress(`Page ${d} of ${t}…`, d / t))),
    });
    if (!one)
      acts.push({
        id: "pdf-merge",
        label: `Merge ${fs.length} PDFs into one`,
        where: "device",
        run: async (fs, ctx) => {
          ctx.progress("Merging…");
          return [await (await L()).mergePdfs(fs.map((f) => ({ name: f.name, blob: f })), "merged")];
        },
      });
    if (one) {
      acts.push({
        id: "pdf-extract",
        label: "Pick pages",
        where: "device",
        run: async (fs) => {
          const total = await (await L()).pageCount(fs[0]);
          const text = await ask(`Which pages? (1–${total})`, "Example: 1-3, 5, 8-", "1-" + Math.min(total, 3));
          if (text == null) return [];
          return [await (await L()).extractPages(fs[0], (await L()).parseRanges(text, total))];
        },
      });
      acts.push({ id: "pdf-split", label: "Split every page", where: "device", run: async (fs) => [await (await L()).splitAll(fs[0])] });
    }
    acts.push({ id: "pdf-rotate", label: "Rotate 90°", where: "device", run: eachLocal(async (f) => (await L()).rotatePdf(f, 90)) });
    acts.push({
      id: "pdf-compress",
      label: "Make smaller (compress)",
      where: "cloud",
      run: async (fs, ctx) => {
        const level = await choose("How much smaller?", [
          ["medium", "Balanced (recommended)"],
          ["strong", "Smallest (lower image quality)"],
          ["light", "Light (best quality)"],
        ]);
        if (!level) return [];
        const out: OutFile[] = [];
        for (const f of fs) {
          const r = await cloudCompress(f, level as any, cloudProgress(ctx, f.name));
          out.push(r);
          toast(`${f.name}: ${fmtSize(f.size)} → ${fmtSize(r.blob.size)}`);
        }
        return out;
      },
    });
    acts.push({ id: "pdf-txt", label: "To plain text", where: "cloud", run: eachCloud("txt") });
  }

  if (only("word")) {
    acts.push({ id: "w-pdf", label: "To PDF", where: "cloud", run: eachCloud("pdf") });
    if (!(exts.size === 1 && exts.has("docx"))) acts.push({ id: "w-docx", label: "To Word (.docx)", where: "cloud", run: eachCloud("docx") });
    if (![...exts].every((e) => e === "txt" || e === "html" || e === "htm"))
      acts.push({ id: "w-txt", label: "To plain text", where: "cloud", run: eachCloud("txt") });
  }

  if (only("excel")) {
    acts.push({ id: "x-pdf", label: "To PDF", where: "cloud", run: eachCloud("pdf") });
    if (!(exts.size === 1 && exts.has("xlsx"))) acts.push({ id: "x-xlsx", label: "To Excel (.xlsx)", where: "cloud", run: eachCloud("xlsx") });
    if (!(exts.size === 1 && exts.has("csv"))) acts.push({ id: "x-csv", label: "To CSV", where: "cloud", run: eachCloud("csv") });
  }

  if (only("ppt")) {
    acts.push({ id: "p-pdf", label: "To PDF", where: "cloud", run: eachCloud("pdf") });
    if (!(exts.size === 1 && exts.has("pptx"))) acts.push({ id: "p-pptx", label: "To PowerPoint (.pptx)", where: "cloud", run: eachCloud("pptx") });
  }

  // Mixed selections (or several files): combine everything into one PDF.
  if (fs.length > 1 && !(only("pdf") || only("image"))) {
    acts.unshift({
      id: "mix-merge",
      label: `Combine all ${fs.length} files into one PDF`,
      where: [...kinds].some((k) => k !== "pdf" && k !== "image") ? "cloud" : "device",
      run: async (fs, ctx) => {
        const parts: OutFile[] = [];
        for (const [i, f] of fs.entries()) parts.push(await toPdf(f, ctx, `${f.name} (${i + 1}/${fs.length})`));
        ctx.progress("Merging…");
        return [await (await L()).mergePdfs(parts, "combined")];
      },
    });
    if (kinds.size > 1)
      acts.push({
        id: "mix-each",
        label: "Each file to PDF",
        where: "cloud",
        run: async (fs, ctx) => {
          const out: OutFile[] = [];
          for (const [i, f] of fs.entries()) {
            const r = await toPdf(f, ctx, `${f.name} (${i + 1}/${fs.length})`);
            out.push(kindOf(f) === "pdf" ? { name: f.name, blob: f } : { ...r, name: r.name.endsWith(".pdf") ? r.name : `${stem(f.name)}.pdf` });
          }
          return out;
        },
      });
  }
  return acts;
}

// ------------------------------------------------------------- dialogs ---
function ask(title: string, hint: string, value = ""): Promise<string | null> {
  return new Promise((resolve) => {
    const input = h("input", { value, placeholder: hint });
    const close = (v: string | null) => {
      bg.remove();
      resolve(v);
    };
    const bg = h(
      "div",
      { class: "sheet-bg" },
      h(
        "form",
        {
          class: "sheet",
          onsubmit: (e: Event) => {
            e.preventDefault();
            close(input.value.trim());
          },
        },
        h("b", {}, title),
        h("small", { class: "muted" }, hint),
        input,
        h("button", { class: "primary", type: "submit" }, "OK"),
        h("button", { type: "button", onclick: () => close(null) }, "Cancel"),
      ),
    );
    document.body.append(bg);
    input.focus();
  });
}

function choose(title: string, options: [string, string][]): Promise<string | null> {
  return new Promise((resolve) => {
    const close = (v: string | null) => {
      bg.remove();
      resolve(v);
    };
    const bg = h(
      "div",
      { class: "sheet-bg", onclick: (e: Event) => e.target === bg && close(null) },
      h(
        "div",
        { class: "sheet" },
        h("b", {}, title),
        ...options.map(([v, label], i) => h("button", { class: i === 0 ? "primary" : "", onclick: () => close(v) }, label)),
        h("button", { onclick: () => close(null) }, "Cancel"),
      ),
    );
    document.body.append(bg);
  });
}

// ---------------------------------------------------------- save/share ---
async function blobToB64(b: Blob): Promise<string> {
  const buf = new Uint8Array(await b.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

async function saveFile(r: OutFile) {
  if (!isNative) {
    const url = URL.createObjectURL(r.blob);
    const a = h("a", { href: url, download: r.name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return;
  }
  const data = await blobToB64(r.blob);
  try {
    await Filesystem.writeFile({ path: `Lola Convert/${r.name}`, data, directory: Directory.Documents, recursive: true });
    toast(`Saved to Documents › Lola Convert`);
  } catch {
    // Some phones don't allow writing to Documents: offer the share sheet instead.
    await shareFile(r);
  }
}

async function shareFile(r: OutFile) {
  try {
    if (!isNative) {
      const file = new File([r.blob], r.name, { type: r.blob.type });
      if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: r.name });
      else await saveFile(r);
      return;
    }
    const res = await Filesystem.writeFile({ path: r.name, data: await blobToB64(r.blob), directory: Directory.Cache });
    await Share.share({ title: r.name, files: [res.uri] });
  } catch (e: any) {
    if (!/cancel|abort/i.test(String(e?.message || e?.name))) toast(errText(e));
  }
}

// ------------------------------------------------------------- screens ---
function screen(...children: Node[]) {
  $app.setAttribute("data-started", "1");
  $app.replaceChildren(...children);
}

function brand(sub?: string) {
  return h(
    "div",
    { class: "brand" },
    h("img", { src: import.meta.env.BASE_URL + "icon-192.png", alt: "" }),
    h("h1", {}, "Lola Convert"),
    sub ? h("p", { class: "muted" }, sub) : null,
  );
}

function showLoading() {
  screen(h("div", { class: "center" }, brand(), h("div", { class: "spinner" })));
}

function showLogin() {
  const email = h("input", { type: "email", placeholder: "Email", autocomplete: "username", required: true });
  const pw = h("input", { type: "password", placeholder: "Password", autocomplete: "current-password", required: true });
  const err = h("div", { class: "error hidden" });
  const btn = h("button", { type: "submit", class: "primary" }, "Sign in");
  const form = h(
    "form",
    {
      class: "card narrow",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        btn.disabled = true;
        err.classList.add("hidden");
        try {
          await login(email.value.trim(), pw.value);
        } catch (x) {
          err.textContent = errText(x);
          err.classList.remove("hidden");
        } finally {
          btn.disabled = false;
        }
      },
    },
    h("p", { class: "muted small" }, "Use your Lola Chat email and password."),
    email,
    pw,
    btn,
    err,
  );
  screen(h("div", { class: "center" }, brand("Convert your files: PDF, Word, Excel, PowerPoint, images."), form));
}

let fileListEl: HTMLElement;
let actionsEl: HTMLElement;
let resultsEl: HTMLElement;
let progressEl: HTMLElement;
let picker: HTMLInputElement;
let pasteHooked = false;

function showMain(user: User) {
  picker = h("input", { type: "file", multiple: true, class: "hidden" });
  picker.addEventListener("change", () => {
    addFiles([...(picker.files ?? [])]);
    picker.value = "";
  });
  fileListEl = h("div", { class: "files" });
  actionsEl = h("div", { class: "actions" });
  progressEl = h("div", { class: "progress hidden" });
  resultsEl = h("div", { class: "results" });

  const drop = h(
    "button",
    { class: "drop", onclick: () => picker.click() },
    h("span", { class: "big" }, "＋"),
    h("b", {}, "Choose files"),
    h("small", { class: "muted" }, isNative ? "PDF, Word, Excel, PowerPoint, photos…" : "or drag & drop them here"),
  );

  const main = h(
    "div",
    { class: "page" },
    h(
      "header",
      {},
      h("img", { src: import.meta.env.BASE_URL + "icon-192.png", alt: "", class: "logo" }),
      h("div", { class: "htext" }, h("b", {}, "Lola Convert"), h("small", { class: "muted" }, user.email || "")),
      h("button", { class: "link", onclick: showGuide }, "Guide"),
      h(
        "button",
        {
          class: "link",
          onclick: async () => {
            if (confirm("Sign out of Lola Convert on this device?")) await logout();
          },
        },
        "Sign out",
      ),
    ),
    h("main", {}, drop, picker, fileListEl, actionsEl, progressEl, resultsEl),
  );

  main.addEventListener("dragover", (e) => {
    e.preventDefault();
    main.classList.add("dragging");
  });
  main.addEventListener("dragleave", () => main.classList.remove("dragging"));
  main.addEventListener("drop", (e) => {
    e.preventDefault();
    main.classList.remove("dragging");
    addFiles([...(e.dataTransfer?.files ?? [])]);
  });
  if (!pasteHooked) {
    pasteHooked = true;
    document.addEventListener("paste", (e) => {
      const fs = [...(e.clipboardData?.files ?? [])];
      if (fs.length && fileListEl?.isConnected) addFiles(fs);
    });
  }

  screen(main);
  renderFiles();
  renderResults();
  // Wake the free server in the background so the first conversion is faster.
  wakeServer().catch(() => {});
}

function addFiles(fs: File[]) {
  files.push(...fs);
  renderFiles();
}

function renderFiles() {
  fileListEl.replaceChildren(
    ...files.map((f, i) =>
      h(
        "div",
        { class: "file" },
        h("span", { class: "ficon" }, KIND_ICON[kindOf(f)]),
        h("span", { class: "fname" }, h("b", { dir: "auto" }, f.name), h("small", { class: "muted" }, fmtSize(f.size))),
        files.length > 1
          ? h(
              "span",
              { class: "order" },
              h("button", { class: "mini", title: "Move up", disabled: i === 0, onclick: () => move(i, -1) }, "↑"),
              h("button", { class: "mini", title: "Move down", disabled: i === files.length - 1, onclick: () => move(i, 1) }, "↓"),
            )
          : null,
        h("button", { class: "mini", title: "Remove", onclick: () => (files.splice(i, 1), renderFiles()) }, "✕"),
      ),
    ),
  );
  if (files.length > 1) fileListEl.append(h("button", { class: "link small", onclick: () => ((files = []), renderFiles()) }, "Clear all"));

  const acts = actionsFor(files);
  actionsEl.replaceChildren();
  if (!files.length) return;
  if (!acts.length) {
    actionsEl.append(h("p", { class: "muted small" }, "These file types aren't supported. Try PDF, Word, Excel, PowerPoint or images."));
    return;
  }
  actionsEl.append(
    h("h3", {}, "Convert to"),
    h(
      "div",
      { class: "grid" },
      ...acts.map((a) =>
        h(
          "button",
          { class: "act", onclick: () => runAction(a) },
          h("b", {}, a.label),
          h("small", {}, a.where === "device" ? "On this device" : "Private cloud converter"),
        ),
      ),
    ),
  );
}

function move(i: number, d: number) {
  const [f] = files.splice(i, 1);
  files.splice(i + d, 0, f);
  renderFiles();
}

let busy = false;
async function runAction(a: Action) {
  if (busy) return;
  busy = true;
  actionsEl.querySelectorAll("button").forEach((b) => (b.disabled = true));
  const text = h("div", {}, "Starting…");
  const bar = h("div", { class: "bar" }, h("div"));
  progressEl.replaceChildren(text, bar);
  progressEl.classList.remove("hidden");
  bar.classList.add("indet");
  const ctx: Ctx = {
    progress: (t, p) => {
      text.textContent = t;
      if (p == null) bar.classList.add("indet");
      else {
        bar.classList.remove("indet");
        (bar.firstChild as HTMLElement).style.width = `${Math.round(p * 100)}%`;
      }
    },
  };
  try {
    const out = await a.run([...files], ctx);
    if (out.length) {
      results.unshift(...out);
      renderResults();
      toast(out.length === 1 ? "Done ✓" : `Done ✓ ${out.length} files`);
      resultsEl.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  } catch (e) {
    toast(errText(e));
  } finally {
    busy = false;
    progressEl.classList.add("hidden");
    renderFiles();
  }
}

function renderResults() {
  resultsEl.replaceChildren();
  if (!results.length) return;
  resultsEl.append(
    h(
      "div",
      { class: "rhead" },
      h("h3", {}, "Ready"),
      results.length > 1
        ? h("button", { class: "link small", onclick: async () => { for (const r of results) await saveFile(r); } }, isNative ? "Save all" : "Download all")
        : null,
    ),
    ...results.map((r, i) =>
      h(
        "div",
        { class: "file result" },
        h("span", { class: "ficon" }, "✅"),
        h("span", { class: "fname" }, h("b", { dir: "auto" }, r.name), h("small", { class: "muted" }, fmtSize(r.blob.size))),
        h("button", { class: "primary mini2", onclick: () => saveFile(r) }, isNative ? "Save" : "Download"),
        h("button", { class: "mini2", onclick: () => shareFile(r) }, "Share"),
        h("button", { class: "mini", title: "Remove", onclick: () => (results.splice(i, 1), renderResults()) }, "✕"),
      ),
    ),
  );
}

function showGuide() {
  const bg = h(
    "div",
    { class: "sheet-bg", onclick: (e: Event) => e.target === bg && bg.remove() },
    h(
      "div",
      { class: "sheet guide" },
      h("b", {}, "How Lola Convert works"),
      h("p", {}, "1. Tap Choose files (pick one or several). 2. Tap what you want: To PDF, To Word, Merge… 3. Tap Save or Share."),
      h("p", {}, h("b", {}, "On this device: "), "images ↔ PDF, JPG/PNG/WebP, merge, split, pick pages, rotate. Files never leave your phone or computer."),
      h("p", {}, h("b", {}, "Private cloud converter: "), "Word/Excel/PowerPoint → PDF, PDF → Word, compress. Only your account can use it, and files are deleted right after converting. The first conversion after a while can take 1–2 minutes while it starts."),
      h("p", {}, h("b", {}, "Saved files: "), isNative ? "Documents › Lola Convert (or wherever you choose with Share)." : "your Downloads folder."),
      h("p", { class: "muted small" }, `Files up to ${MAX_CLOUD_MB} MB for cloud conversions.`),
      h("button", { class: "primary", onclick: () => bg.remove() }, "OK"),
    ),
  );
  document.body.append(bg);
}

// --------------------------------------------------------------- start ---
showLoading();
if ("serviceWorker" in navigator && !isNative) {
  navigator.serviceWorker.register(import.meta.env.BASE_URL + "sw.js", { scope: import.meta.env.BASE_URL }).catch(() => {});
}
if (isNative) {
  CapApp.addListener("backButton", () => {
    const top = document.querySelector(".sheet-bg");
    if (top) top.remove();
    else CapApp.minimizeApp();
  });
}
watchAuth((u) => (u ? showMain(u) : showLogin()));
