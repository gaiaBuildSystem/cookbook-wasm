#!/usr/bin/env node
// Copyright (c) 2026 MicroHobby
// SPDX-License-Identifier: MIT
// The WebSocket framing follows unkernel's test/ws-server.ts (MIT,
// Copyright (C) 2026 Pooya Parsa).

// Serve this folder for the web page, and be its guest's network (Node 18
// or later, no packages):
//
//   node serve.mjs [port] [--lan]     (default 8080) then open http://localhost:PORT/
//
// Files: the distro image is read with HTTP Range requests, which this
// answers (with the same ETag on 200 and 206, as unkernel's SDK checks);
// .wasm is served as application/wasm (compiled while it downloads), and the
// page is cross-origin isolated (COOP and COEP), which the SDK's worker
// mode needs.
//
// Network: a browser has no sockets, so the guest's TCP connections and UDP
// flows go over a WebSocket to a Wisp v1 server (the protocol of unkernel's
// wispBackend: https://github.com/MercuryWorkshop/wisp-protocol). This is
// one, at /wisp/ on the same port: it opens the connections from this
// machine. That makes it a proxy for whoever can reach it, so it answers
// this machine only; --lan answers every address (the page then works
// from other machines, and anyone who can reach the port can use this
// machine's network).

import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const lan = args.includes("--lan");
const port = Number(args.find((a) => /^\d+$/.test(a)) ?? 8080);
const types = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".wasm": "application/wasm",
};

// --- files -------------------------------------------------------------------

function serveFile (req, res) {
    let file;
    try {
        // the path part of the request target, without the query
        const target = (req.url ?? "/").split("?")[0].split("#")[0];
        file = path.join(root, path.normalize(decodeURIComponent(target)));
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
}

// --- WebSocket (RFC 6455, server side: binary messages, ping, close) ---------

function acceptWebSocket (req, socket, head, onMessage, onClose) {
    const accept = createHash("sha1")
        .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay(true);
    let buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    let frags = [];
    let closed = false;

    const frame = (op, payload) => {
        const n = payload.length;
        const h = n < 126 ? Buffer.from([0x80 | op, n])
            : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255])
            : Buffer.from([0x80 | op, 127, 0, 0, 0, 0, n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
        socket.write(h);
        if (n) socket.write(payload);
    };
    const ws = {
        send: (payload) => { if (!closed) frame(2, payload); },
        close: (code = 1000) => {
            if (closed) return;
            frame(8, Buffer.from([code >> 8, code & 255]));
            closed = true;
            socket.end();
        },
    };

    socket.on("data", (chunk) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        while (buf.length >= 2 && !closed) {
            const fin = buf[0] & 0x80;
            const op = buf[0] & 15;
            let len = buf[1] & 127;
            let off = 2;
            if (len === 126) {
                if (buf.length < 4) return;
                len = buf.readUInt16BE(2);
                off = 4;
            } else if (len === 127) {
                if (buf.length < 10) return;
                len = buf.readUInt32BE(6);
                off = 10;
            }
            if (buf.length < off + 4 + len) return;
            const mask = buf.subarray(off, off + 4);
            const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
            for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
            buf = buf.subarray(off + 4 + len);
            if (op === 8) { ws.close(); return; }
            if (op === 9) { frame(10, payload); continue; }
            if (op === 10) continue;
            if (op !== 0) frags = [];
            frags.push(payload);
            if (fin) {
                const msg = frags.length === 1 ? frags[0] : Buffer.concat(frags);
                frags = [];
                onMessage(msg);
            }
        }
    });
    socket.on("error", () => {});
    socket.on("close", () => { closed = true; onClose(); });
    return ws;
}

// --- Wisp v1 -----------------------------------------------------------------
// [type u8][stream id u32 LE][payload]: CONNECT 0x01 (type u8: 1 TCP, 2 UDP;
// port u16; host), DATA 0x02, CONTINUE 0x03 (credit u32, in packets),
// CLOSE 0x04 (reason u8). The server opens with CONTINUE on stream 0.

const CREDIT = 128;

function packet (type, id, payload) {
    const b = Buffer.alloc(5 + (payload?.length ?? 0));
    b[0] = type;
    b.writeUInt32LE(id, 1);
    if (payload) b.set(payload, 5);
    return b;
}

function closeReason (err) {
    switch (err?.code) {
    case "ECONNREFUSED": return 0x44;
    case "ETIMEDOUT": return 0x43;
    case "ENOTFOUND": case "EAI_AGAIN": case "EHOSTUNREACH": case "ENETUNREACH": return 0x42;
    default: return err ? 0x03 : 0x02;
    }
}

function serveWisp (req, socket, head) {
    const streams = new Map();
    const close = (id, reason) => {
        const s = streams.get(id);
        if (!s) return;
        streams.delete(id);
        s.end();
        ws.send(packet(0x04, id, [reason]));
    };

    const ws = acceptWebSocket(req, socket, head, (m) => {
        if (m.length < 5) return;
        const type = m[0];
        const id = m.readUInt32LE(1);
        if (type === 0x01 && m.length >= 8) {
            const kind = m[5];
            const port = m.readUInt16LE(6);
            const host = m.subarray(8).toString();
            if (kind === 0x01) {
                const sock = net.connect({ host, port });
                sock.setNoDelay(true);
                streams.set(id, {
                    write: (data) => {
                        // give the credit back once the data is on its way
                        if (sock.write(data)) ws.send(packet(0x03, id, u32(CREDIT)));
                        else sock.once("drain", () => ws.send(packet(0x03, id, u32(CREDIT))));
                    },
                    end: () => sock.destroy(),
                });
                sock.on("data", (d) => ws.send(packet(0x02, id, d)));
                sock.on("error", (err) => close(id, closeReason(err)));
                sock.on("close", () => close(id, 0x02));
            } else if (kind === 0x02) {
                const udp = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
                udp.on("message", (d) => ws.send(packet(0x02, id, d)));
                udp.on("error", (err) => close(id, closeReason(err)));
                streams.set(id, {
                    write: (data) => udp.send(data, port, host),
                    end: () => { try { udp.close(); } catch {} },
                });
            } else {
                ws.send(packet(0x04, id, [0x41]));
            }
        } else if (type === 0x02) {
            streams.get(id)?.write(m.subarray(5));
        } else if (type === 0x04) {
            const s = streams.get(id);
            streams.delete(id);
            s?.end();
        }
    }, () => {
        for (const s of streams.values()) s.end();
        streams.clear();
    });
    ws.send(packet(0x03, 0, u32(CREDIT)));
}

function u32 (n) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
}

// --- server ------------------------------------------------------------------

// without --lan, only this machine: the files and, above all, the proxy
const local = (sock) => /^(127\.|::1$|::ffff:127\.)/.test(sock.remoteAddress ?? "");

const server = http.createServer((req, res) => {
    if (!lan && !local(req.socket)) {
        res.writeHead(403).end("only from this machine (serve.mjs --lan serves others)");
        return;
    }
    serveFile(req, res);
});
server.on("upgrade", (req, socket, head) => {
    if (!lan && !local(socket)) {
        socket.destroy();
        return;
    }
    if ((req.url ?? "").split("?")[0] === "/wisp/" &&
        (req.headers.upgrade ?? "").toLowerCase() === "websocket") {
        serveWisp(req, socket, head);
    } else {
        socket.destroy();
    }
});
server.listen(port, () => {
    console.log(`serving ${root} at http://localhost:${port}/ (the guest's network: /wisp/)`);
    if (lan) console.log("--lan: listening on every interface; anyone who can reach this port can use this machine's network through /wisp/");
});
