// Conversions done by your private Lola Convert server (LibreOffice, pdf2docx, Ghostscript).
// Every request carries your sign-in token; the server rejects anyone else.
import { auth } from "./auth";
import { CONVERTER_URL } from "./config";
import type { OutFile } from "./local";

let awake = 0;

/** The free server sleeps when unused; this wakes it (can take up to ~1-2 minutes). */
export async function wakeServer(onWait?: (seconds: number) => void): Promise<void> {
  if (Date.now() - awake < 5 * 60 * 1000) return;
  if (!CONVERTER_URL || CONVERTER_URL === "REPLACE_ME") throw new Error("The converter server isn't set up yet.");
  const start = Date.now();
  for (;;) {
    try {
      const r = await fetch(CONVERTER_URL + "/", { cache: "no-store" });
      if (r.ok && (r.headers.get("content-type") || "").includes("json")) {
        awake = Date.now();
        return;
      }
    } catch {
      /* still starting */
    }
    const waited = Math.round((Date.now() - start) / 1000);
    if (waited > 240) throw new Error("The converter didn't start. Try again in a minute.");
    onWait?.(waited);
    await new Promise((r) => setTimeout(r, 4000));
  }
}

function upload(
  path: string,
  form: FormData,
  token: string,
  onProgress?: (phase: "upload" | "convert", p: number) => void,
): Promise<OutFile> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("POST", CONVERTER_URL + path);
    x.responseType = "blob";
    x.setRequestHeader("Authorization", `Bearer ${token}`);
    x.upload.onprogress = (e) => e.lengthComputable && onProgress?.("upload", e.loaded / e.total);
    x.upload.onload = () => onProgress?.("convert", 0);
    x.onload = async () => {
      if (x.status === 200) {
        let name = x.getResponseHeader("X-Filename") || "";
        if (!name) {
          const cd = x.getResponseHeader("Content-Disposition") || "";
          const m = cd.match(/filename\*=UTF-8''([^;]+)/i) || cd.match(/filename="?([^";]+)"?/i);
          name = m ? decodeURIComponent(m[1]) : "converted";
        }
        resolve({ name, blob: x.response as Blob });
      } else {
        let msg = `Server error ${x.status}`;
        try {
          msg = JSON.parse(await (x.response as Blob).text()).error || msg;
        } catch {
          /* not JSON */
        }
        if (x.status === 503) msg = "The converter is waking up. Try again in a moment.";
        reject(new Error(msg));
      }
    };
    x.onerror = () => reject(new Error("Couldn't reach the converter. Check your internet connection."));
    x.ontimeout = () => reject(new Error("The conversion took too long."));
    x.timeout = 5 * 60 * 1000;
    x.send(form);
  });
}

async function token(): Promise<string> {
  const u = auth.currentUser;
  if (!u) throw new Error("Sign in first.");
  return u.getIdToken();
}

export async function cloudConvert(
  file: Blob,
  name: string,
  to: string,
  onProgress?: (phase: "wake" | "upload" | "convert", p: number) => void,
): Promise<OutFile> {
  await wakeServer((s) => onProgress?.("wake", s));
  const form = new FormData();
  form.append("file", file, name);
  form.append("to", to);
  return upload("/convert", form, await token(), onProgress);
}

export async function cloudCompress(
  file: File,
  level: "light" | "medium" | "strong",
  onProgress?: (phase: "wake" | "upload" | "convert", p: number) => void,
): Promise<OutFile> {
  await wakeServer((s) => onProgress?.("wake", s));
  const form = new FormData();
  form.append("file", file, file.name);
  form.append("level", level);
  return upload("/compress", form, await token(), onProgress);
}
