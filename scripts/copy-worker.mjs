// Copies the pdf.js worker into public/ with a .js extension: Android's in-app
// web server doesn't always serve .mjs files as JavaScript.
import { copyFileSync } from "node:fs";
copyFileSync("node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs", "public/pdf.worker.min.js");
console.log("pdf.js worker copied");
