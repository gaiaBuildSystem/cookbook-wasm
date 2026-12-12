#!/usr/bin/env node
// Copyright (c) 2026 MicroHobby
// SPDX-License-Identifier: MIT

// Serve this folder for the web page (Node 18 or later, no packages):
//
//   node serve.mjs [port]      (default 8080) then open http://localhost:PORT/
//
// The distro image is read with HTTP Range requests, which this answers
// (with the same ETag on 200 and 206, as unkernel's SDK checks). .wasm is
// served as application/wasm (compiled while it downloads), and the page is
// cross-origin isolated (COOP and COEP), which the SDK's worker mode needs.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.argv[2] ?? 8080);
const types = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".wasm": "application/wasm",
};

http.createServer((req, res) => {
    let file;
    try {
        file = path.join(root, path.normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)));
    } catch {
        res.writeHead(400).end();
        return;
    }
    if (file !== root && !file.startsWith(root + path.sep)) {
        res.writeHead(403).end();
        return;
    }
    if (file === root || file.endsWith(path.sep)) file = path.join(file, "index.html");
    fs.stat(file, (err, st) => {
        if (err || !st.isFile()) {
            res.writeHead(404).end("not found");
            return;
        }
        const headers = {
            "Content-Type": types[path.extname(file)] ?? "application/octet-stream",
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-cache",
            "ETag": `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
            "Last-Modified": st.mtime.toUTCString(),
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp",
        };
        let start = 0;
        let end = st.size - 1;
        let code = 200;
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
        if (range && (range[1] || range[2])) {
            if (range[1]) {
                start = Number(range[1]);
                if (range[2]) end = Math.min(Number(range[2]), end);
            } else {
                start = Math.max(0, st.size - Number(range[2]));
            }
            if (start > end || start >= st.size) {
                res.writeHead(416, { "Content-Range": `bytes */${st.size}` }).end();
                return;
            }
            code = 206;
            headers["Content-Range"] = `bytes ${start}-${end}/${st.size}`;
        }
        headers["Content-Length"] = end - start + 1;
        res.writeHead(code, headers);
        if (req.method === "HEAD") {
            res.end();
            return;
        }
        fs.createReadStream(file, { start, end }).pipe(res);
    });
}).listen(port, () => {
    console.log(`serving ${root} at http://localhost:${port}/`);
});
