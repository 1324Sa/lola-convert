# Lola Convert

Convert files on my phone and computer: PDF, Word, Excel, PowerPoint and images.

- **On the device** (files never leave it): images ↔ PDF, JPG/PNG/WebP, merge / split / pick pages / rotate PDFs, PDF → images.
- **Private cloud converter** (`server/`, a Render.com free web service with LibreOffice): Word/Excel/PowerPoint → PDF, PDF → editable Word, compress PDF, Excel ↔ CSV and more. Only my signed-in account (the Lola Chat account) is accepted; files are deleted right after conversion.

## Install
- **Android:** https://github.com/1324Sa/lola-convert/releases/latest/download/LolaConvert.apk (sign in to GitHub first; this repo is private)
- **Windows:** https://1324sa.github.io/lola-convert/ in Edge or Chrome → Install

## Build
- App: Vite + TypeScript, packaged for Android with Capacitor. GitHub Actions builds the APK on every push.
- Web: `npm run build`, then copy `dist/` to the 1324Sa.github.io repo under `lola-convert/`.
- Server: `server/` (Dockerfile, app.py) is deployed on Render (lola-convert.onrender.com, root directory `server`, Docker, Free plan).
