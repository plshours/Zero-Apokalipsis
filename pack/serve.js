#!/usr/bin/env node
// ============================================================================
// pack/serve.js — локальная эмуляция CDN для проверки лаунчера
//   Range (206), HEAD, CORS, без листинга каталогов — как боевой хостинг.
//   node pack/serve.js <dir> [port]
// ============================================================================
const http = require("http");
const fs = require("fs");
const path = require("path");

const root = path.resolve(process.argv[2] || ".");
const port = parseInt(process.argv[3] || "8099", 10);

const mime = {
  ".json": "application/json; charset=utf-8",
  ".zip": "application/zip",
  ".exe": "application/octet-stream",
  ".dll": "application/octet-stream",
  ".html": "text/html; charset=utf-8"
};

http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  const rel = urlPath.replace(/^\/+/, "");
  const abs = path.normalize(path.join(root, rel));
  const headersBase = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length",
    "Cache-Control": "no-store"
  };

  if (req.method === "OPTIONS") {
    res.writeHead(204, { ...headersBase, "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS" });
    return res.end();
  }
  if (!abs.startsWith(root)) { res.writeHead(403); return res.end("forbidden"); }

  let st;
  try { st = fs.statSync(abs); } catch (_) { res.writeHead(404, headersBase); return res.end("not found"); }
  if (st.isDirectory()) { res.writeHead(403, headersBase); return res.end("listing disabled"); }

  const type = mime[path.extname(abs).toLowerCase()] || "application/octet-stream";
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!m) { res.writeHead(416, { ...headersBase, "Content-Range": `bytes */${st.size}` }); return res.end(); }
    const start = parseInt(m[1], 10);
    const end = m[2] ? Math.min(parseInt(m[2], 10), st.size - 1) : st.size - 1;
    if (start >= st.size) { res.writeHead(416, { ...headersBase, "Content-Range": `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, {
      ...headersBase,
      "Content-Type": type,
      "Content-Range": `bytes ${start}-${end}/${st.size}`,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1
    });
    return fs.createReadStream(abs, { start, end }).pipe(res);
  }

  res.writeHead(200, { ...headersBase, "Content-Type": type, "Accept-Ranges": "bytes", "Content-Length": st.size });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(abs).pipe(res);
}).listen(port, "127.0.0.1", () => console.log(`CDN-эмуляция: http://127.0.0.1:${port}/  →  ${root}`));
