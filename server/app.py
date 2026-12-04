"""
Lola Convert - private conversion server.

Runs on Render.com (Docker, free web service). Converts office documents with
LibreOffice, PDFs to editable Word with pdf2docx, and compresses PDFs with
Ghostscript. Only Saleh's Firebase account can use it: every request must
carry a valid Firebase ID token for the allowed user ID.

Files are processed in a temporary folder and deleted right after the
response is sent. Nothing is stored or logged.
"""

import os
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from starlette.background import BackgroundTask
import google.auth.transport.requests
from google.oauth2 import id_token

PROJECT_ID = os.environ.get("FIREBASE_PROJECT_ID", "lola-chat-aded7")
ALLOWED_UIDS = {u.strip() for u in os.environ.get("ALLOWED_UIDS", "MtXlCnlO07PaYjX7eytW94M66Yp2").split(",") if u.strip()}
MAX_BYTES = int(os.environ.get("MAX_MB", "60")) * 1024 * 1024
TIMEOUT = 240

app = FastAPI(title="Lola Convert", docs_url=None, redoc_url=None)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["https://1324sa.github.io", "https://localhost", "http://localhost", "capacitor://localhost"],
    allow_origin_regex=r"http://localhost:\d+",
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
    expose_headers=["Content-Disposition", "X-Filename"],
    max_age=86400,
)

_req = google.auth.transport.requests.Request()
_soffice_lock = threading.Lock()  # LibreOffice runs one conversion at a time

# What each output format can be made from.
OFFICE_IN = {
    "doc", "docx", "odt", "rtf", "txt", "html", "htm",
    "xls", "xlsx", "ods", "csv",
    "ppt", "pptx", "odp", "pps", "ppsx",
}
TARGETS = {
    "pdf": OFFICE_IN,
    "docx": {"pdf", "doc", "odt", "rtf", "txt", "html", "htm"},
    "odt": {"doc", "docx", "rtf", "txt"},
    "xlsx": {"xls", "ods", "csv"},
    "csv": {"xls", "xlsx", "ods"},
    "pptx": {"ppt", "odp", "pps", "ppsx"},
    "txt": {"doc", "docx", "odt", "rtf", "pdf"},
}


def check_user(authorization: str | None) -> str:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(401, "Sign in first.")
    try:
        claims = id_token.verify_firebase_token(authorization.split(" ", 1)[1], _req, audience=PROJECT_ID)
    except Exception:
        raise HTTPException(401, "Your sign-in expired. Open the app again.")
    uid = (claims or {}).get("user_id") or (claims or {}).get("sub")
    if uid not in ALLOWED_UIDS:
        raise HTTPException(403, "This account isn't allowed to use Lola Convert.")
    return uid


async def save_upload(f: UploadFile, folder: Path) -> Path:
    name = Path(f.filename or "file").name.replace("/", "_") or "file"
    dest = folder / name
    size = 0
    with dest.open("wb") as out:
        while chunk := await f.read(1024 * 1024):
            size += len(chunk)
            if size > MAX_BYTES:
                raise HTTPException(413, f"File is larger than {MAX_BYTES // 1024 // 1024} MB.")
            out.write(chunk)
    return dest


def run(cmd: list[str], cwd: Path):
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=TIMEOUT)
    if r.returncode != 0:
        raise HTTPException(500, (r.stderr or r.stdout or "Conversion failed").strip()[-400:])


def soffice(src: Path, target: str, out: Path) -> Path:
    filt = target
    if target == "txt":
        filt = "txt:Text (encoded):UTF8"
    elif target == "csv":
        filt = "csv:Text - txt - csv (StarCalc):44,34,76,1"
    profile = Path(tempfile.gettempdir()) / "lo-profile"
    with _soffice_lock:
        run(
            ["soffice", f"-env:UserInstallation=file://{profile}", "--headless", "--norestore",
             "--convert-to", filt, "--outdir", str(out), str(src)],
            cwd=out,
        )
    produced = [p for p in out.iterdir() if p.suffix.lower() == f".{target}"]
    if not produced:
        raise HTTPException(500, "LibreOffice didn't produce a file.")
    return produced[0]


def pdf_to_docx(src: Path, out: Path) -> Path:
    from pdf2docx import Converter
    dest = out / (src.stem + ".docx")
    cv = Converter(str(src))
    try:
        cv.convert(str(dest), multi_processing=False)
    finally:
        cv.close()
    return dest


def pdf_to_txt(src: Path, out: Path) -> Path:
    import fitz  # PyMuPDF, installed with pdf2docx
    dest = out / (src.stem + ".txt")
    with fitz.open(str(src)) as doc:
        dest.write_text("\n\n".join(p.get_text() for p in doc), encoding="utf-8")
    return dest


def compress_pdf(src: Path, out: Path, level: str) -> Path:
    setting = {"strong": "/screen", "medium": "/ebook", "light": "/printer"}.get(level, "/ebook")
    dest = out / (src.stem + "-compressed.pdf")
    run(
        ["gs", "-sDEVICE=pdfwrite", "-dCompatibilityLevel=1.5", f"-dPDFSETTINGS={setting}",
         "-dNOPAUSE", "-dQUIET", "-dBATCH", f"-sOutputFile={dest}", str(src)],
        cwd=out,
    )
    # Never hand back a "compressed" file that got bigger.
    if dest.stat().st_size >= src.stat().st_size:
        shutil.copy(src, dest)
    return dest


def send(path: Path, workdir: Path):
    return FileResponse(
        path,
        filename=path.name,
        headers={"X-Filename": path.name, "Cache-Control": "no-store"},
        background=BackgroundTask(shutil.rmtree, workdir, ignore_errors=True),
    )


@app.get("/")
def health():
    return {"ok": True, "service": "Lola Convert", "targets": {k: sorted(v) for k, v in TARGETS.items()}}


@app.post("/convert")
async def convert(
    file: UploadFile = File(...),
    to: str = Form(...),
    authorization: str | None = Header(None),
):
    check_user(authorization)
    to = to.lower().strip(".")
    work = Path(tempfile.mkdtemp(prefix="lola-"))
    try:
        src = await save_upload(file, work)
        ext = src.suffix.lower().strip(".")
        if to not in TARGETS or ext not in TARGETS[to]:
            raise HTTPException(400, f"Can't convert .{ext} to .{to}.")
        out = work / "out"
        out.mkdir()
        if ext == "pdf" and to == "docx":
            result = pdf_to_docx(src, out)
        elif ext == "pdf" and to == "txt":
            result = pdf_to_txt(src, out)
        else:
            result = soffice(src, to, out)
        return send(result, work)
    except HTTPException:
        shutil.rmtree(work, ignore_errors=True)
        raise
    except subprocess.TimeoutExpired:
        shutil.rmtree(work, ignore_errors=True)
        raise HTTPException(504, "The conversion took too long.")
    except Exception as e:  # noqa: BLE001
        shutil.rmtree(work, ignore_errors=True)
        raise HTTPException(500, f"Conversion failed: {e}"[:400])


@app.post("/compress")
async def compress(
    file: UploadFile = File(...),
    level: str = Form("medium"),
    authorization: str | None = Header(None),
):
    check_user(authorization)
    work = Path(tempfile.mkdtemp(prefix="lola-"))
    try:
        src = await save_upload(file, work)
        if src.suffix.lower() != ".pdf":
            raise HTTPException(400, "Only PDF files can be compressed here.")
        out = work / "out"
        out.mkdir()
        return send(compress_pdf(src, out, level), work)
    except HTTPException:
        shutil.rmtree(work, ignore_errors=True)
        raise
    except Exception as e:  # noqa: BLE001
        shutil.rmtree(work, ignore_errors=True)
        raise HTTPException(500, f"Compression failed: {e}"[:400])


@app.exception_handler(HTTPException)
async def http_error(_, exc: HTTPException):
    return JSONResponse({"error": exc.detail}, status_code=exc.status_code)


# Remove any leftovers older than 10 minutes (e.g. after a crash).
def _janitor():
    while True:
        time.sleep(300)
        cutoff = time.time() - 600
        for p in Path(tempfile.gettempdir()).glob("lola-*"):
            try:
                if p.stat().st_mtime < cutoff:
                    shutil.rmtree(p, ignore_errors=True)
            except OSError:
                pass


threading.Thread(target=_janitor, daemon=True).start()
