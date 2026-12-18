#!/usr/bin/env node
// Copyright (c) 2026 MicroHobby
// SPDX-License-Identifier: MIT
// The WebSocket framing follows unkernel's test/ws-server.ts (MIT,
// Copyright (C) 2026 Pooya Parsa).

// Serve this folder for the web page, and be its guest's network (Node 18
// or later, no packages):
//
//   node serve.mjs [port] [--lan] [--ports=FIRST-LAST] [--cert=FILE --key=FILE]
//
// (default 8080) then open http://localhost:PORT/
//
// HTTPS: --cert and --key (PEM, e.g. Let's Encrypt's fullchain.pem and
// privkey.pem) serve HTTPS, and the page's WebSocket is then wss. Any
// address but localhost wants it: only a secure page gets shared memory
// (the browser honors COOP and COEP only there) and OPFS, so over plain
// HTTP the kernel runs on one CPU and the data disk only in memory (lost
// with the tab). SIGHUP reads the two files again (after a renewal), with
// no restart. TLS is here, not in a reverse proxy, so the clients'
// addresses stay the sockets' (see "Same address only" below).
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
//
// aqui: a browser tab is on no network a LAN can see, so the guest's aqui
// beacon and sshd are this server's. The guest's Wisp CONNECTs to the
// name aqui.internal are answered here, never on the network (unkernel's
// wispBackend sends the name, not an address):
//
//   UDP 9999  aqui's beacons (AQUI_TARGET=aqui.internal), kept per guest
//   TCP 9999  the guest's control connection (kw-reach): this server
//             listens on a port of --ports (default 2200-2299) for it,
//             writes "PORT n\n", then "OPEN\n" for each connection made
//             to that port
//   TCP 9998  the guest's answer to an OPEN: paired with the connection
//             that waits, the guest joins it to its own sshd
//
// GET /aqui lists the guests: [{hostname, model, host, port, seen}], where
// `ssh -p PORT USER@HOST` reaches one. The ports listen on this machine
// only; with --lan on every interface, as the page does.
//
// Same address only: a guest's port takes connections, and GET /aqui lists
// the guest, only from the address its page connected from (the browser's
// public address: its LAN, behind a NAT, as aqui on a board). Anyone else
// gets a refused connection and an empty list. The address is the socket's:
// behind a reverse proxy every page would be the proxy's, which no one
// connects from, so nothing is reachable. All loopback addresses are one.

import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const lan = args.includes("--lan");
const port = Number(args.find((a) => /^\d+$/.test(a)) ?? 8080);
const portsArg = /^--ports=(\d+)-(\d+)$/.exec(args.find((a) => a.startsWith("--ports")) ?? "--ports=2200-2299");
const reachPorts = portsArg ? [Number(portsArg[1]), Number(portsArg[2])] : [];
if (!portsArg || reachPorts[0] < 1 || reachPorts[0] > reachPorts[1] || reachPorts[1] > 65535) {
    console.error("--ports=FIRST-LAST: the ports the guests' sshd are reached at, e.g. --ports=2200-2299");
    process.exit(2);
}
const fileArg = (name) => {
    const a = args.find((x) => x === `--${name}` || x.startsWith(`--${name}=`));
    return a === undefined ? undefined : a.slice(name.length + 3);
};
const certFile = fileArg("cert");
const keyFile = fileArg("key");
if ((certFile === undefined) !== (keyFile === undefined) || certFile === "" || keyFile === "") {
    console.error("--cert=FILE --key=FILE: both, the certificate and its private key (PEM), e.g. --cert=fullchain.pem --key=privkey.pem");
    process.exit(2);
}
const tls = certFile !== undefined;
// read on start and on SIGHUP; a file that can't be read is fatal on start only
const readTls = () => ({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) });
let tlsFiles;
if (tls) {
    try {
        tlsFiles = readTls();
    } catch (e) {
        console.error(`--cert/--key: ${e.message}`);
        process.exit(2);
    }
}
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
    // this guest, for GET /aqui: its last beacon and the port it is reached at
    // the address its page connected from: the only one it is reached from
    const guest = { addr: addressOf(socket), beacon: null, seen: 0, port: null, control: null };
    guests.add(guest);
    const close = (id, reason) => {
        const s = streams.get(id);
        if (!s) return;
        streams.delete(id);
        s.end();
        ws.send(packet(0x04, id, [reason]));
    };
    const refuse = (id) => ws.send(packet(0x04, id, [0x44]));

    // a TCP stream on a socket: an outgoing connection, or one made to the
    // guest's port (paused until now: nothing it sent is lost)
    const bridge = (id, sock) => {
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
        sock.resume();
    };

    // aqui.internal, answered here (see the top of this file)
    const aqui = (id, kind, port) => {
        if (kind === 0x02 && port === AQUI_PORT) {
            streams.set(id, {
                write: (data) => {
                    const b = parseBeacon(data);
                    if (b) Object.assign(guest, { beacon: b, seen: Date.now() });
                },
                end: () => {},
            });
        } else if (kind === 0x01 && port === AQUI_PORT && !guest.control) {
            const ctl = { server: null, pending: [], dead: false };
            guest.control = ctl;
            streams.set(id, {
                write: () => ws.send(packet(0x03, id, u32(CREDIT))),
                end: () => {
                    ctl.dead = true;
                    guest.control = null;
                    guest.port = null;
                    ctl.server?.close();
                    for (const p of ctl.pending.splice(0)) {
                        clearTimeout(p.timer);
                        p.sock.destroy();
                    }
                },
            });
            listenFree((sock) => {
                sock.on("error", () => {});
                if (addressOf(sock) !== guest.addr) {
                    console.log(`aqui: refused ${sock.remoteAddress} on port ${guest.port} (not the page's address)`);
                    sock.destroy();
                    return;
                }
                if (ctl.dead || ctl.pending.length >= PENDING_MAX) {
                    sock.destroy();
                    return;
                }
                // the guest answers with a connection to AQUI_DATA, or this goes
                const p = { sock, timer: null };
                p.timer = setTimeout(() => {
                    ctl.pending = ctl.pending.filter((q) => q !== p);
                    sock.destroy();
                }, PENDING_MS);
                ctl.pending.push(p);
                ws.send(packet(0x02, id, Buffer.from("OPEN\n")));
            }).then((srv) => {
                if (ctl.dead) {
                    srv?.close();
                } else if (!srv) {
                    console.log(`aqui: no free port in ${reachPorts.join("-")} for a guest`);
                    close(id, 0x44);
                } else {
                    ctl.server = srv;
                    guest.port = srv.address().port;
                    ws.send(packet(0x02, id, Buffer.from(`PORT ${guest.port}\n`)));
                }
            });
        } else if (kind === 0x01 && port === AQUI_DATA && guest.control?.pending.length) {
            const p = guest.control.pending.shift();
            clearTimeout(p.timer);
            bridge(id, p.sock);
        } else {
            refuse(id);
        }
    };

    const ws = acceptWebSocket(req, socket, head, (m) => {
        if (m.length < 5) return;
        const type = m[0];
        const id = m.readUInt32LE(1);
        if (type === 0x01 && m.length >= 8) {
            const kind = m[5];
            const port = m.readUInt16LE(6);
            const host = m.subarray(8).toString();
            if (streams.has(id)) {
                refuse(id);
            } else if (host.toLowerCase().replace(/\.$/, "") === AQUI_HOST) {
                aqui(id, kind, port);
            } else if (kind === 0x01) {
                bridge(id, net.connect({ host, port }));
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
        guests.delete(guest);
    });
    ws.send(packet(0x03, 0, u32(CREDIT)));
}

function u32 (n) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
}

// --- aqui --------------------------------------------------------------------

const AQUI_HOST = "aqui.internal";
const AQUI_PORT = 9999;      // UDP: aqui's beacons; TCP: kw-reach's control
const AQUI_DATA = 9998;      // TCP: kw-reach's answer to an OPEN
const PENDING_MAX = 16;      // connections to a guest's port waiting for it
const PENDING_MS = 10000;    // ... and how long each waits for the guest
const guests = new Set();    // one per Wisp connection

// "aqui {json}" (cookbook-phobos recipes-dev/aqui): the fields worth showing;
// its "ip" is the guest's own network's (10.0.2.15), so not those
function parseBeacon (data) {
    if (data.length > 4096) return null;
    const m = /^aqui (\{.*\})$/s.exec(data.toString());
    if (!m) return null;
    try {
        const o = JSON.parse(m[1]);
        const str = (v) => (typeof v === "string" ? v.slice(0, 256) : undefined);
        return { hostname: str(o?.hostname), model: str(o?.model) };
    } catch {
        return null;
    }
}

// a server on the first free port of --ports (null: none free); paused
// connections, so nothing is read before the guest answers
function listenFree (onConnection) {
    const bind = lan ? undefined : "127.0.0.1";
    return new Promise((resolve) => {
        const attempt = (p) => {
            if (p > reachPorts[1]) {
                resolve(null);
                return;
            }
            const srv = net.createServer({ pauseOnConnect: true }, onConnection);
            srv.once("error", () => attempt(p + 1));
            srv.listen(p, bind, () => {
                srv.removeAllListeners("error");
                srv.on("error", () => {});
                resolve(srv);
            });
        };
        attempt(reachPorts[0]);
    });
}

// a socket's peer address, to compare: IPv4 without its ::ffff: prefix, and
// every loopback address one (a page on ::1, ssh to 127.0.0.1)
function addressOf (sock) {
    const a = (sock.remoteAddress ?? "").replace(/^::ffff:(?=\d+\.)/, "");
    return /^(127\.|::1$)/.test(a) ? "loopback" : a;
}

// GET /aqui: the guests of the client's address, the host as it named this server
function serveAqui (req, res) {
    let host = "";
    try {
        host = new URL(`http://${req.headers.host}`).hostname;
    } catch {}
    const from = addressOf(req.socket);
    const list = [...guests].filter((g) => g.addr === from && (g.beacon || g.port)).map((g) => ({
        hostname: g.beacon?.hostname,
        model: g.beacon?.model,
        host: g.port ? host : undefined,
        port: g.port ?? undefined,
        seen: g.seen ? new Date(g.seen).toISOString() : undefined,
    }));
    res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
    }).end(JSON.stringify(list) + "\n");
}

// --- server ------------------------------------------------------------------

// without --lan, only this machine: the files and, above all, the proxy
const local = (sock) => /^(127\.|::1$|::ffff:127\.)/.test(sock.remoteAddress ?? "");

const onRequest = (req, res) => {
    if (!lan && !local(req.socket)) {
        res.writeHead(403).end("only from this machine (serve.mjs --lan serves others)");
        return;
    }
    if ((req.url ?? "").split("?")[0] === "/aqui") serveAqui(req, res);
    else serveFile(req, res);
};
const server = tls ? https.createServer(tlsFiles, onRequest) : http.createServer(onRequest);
if (tls) {
    // after a renewal: kill -HUP <pid> (certbot's --deploy-hook, or
    // docker kill -s HUP); new connections get the new certificate
    process.on("SIGHUP", () => {
        try {
            server.setSecureContext(readTls());
            console.log(`SIGHUP: read ${certFile} and ${keyFile} again`);
        } catch (e) {
            console.error(`SIGHUP: kept the old certificate: ${e.message}`);
        }
    });
}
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
    const scheme = tls ? "https" : "http";
    console.log(`serving ${root} at ${scheme}://localhost:${port}/ (the guest's network: /wisp/)`);
    console.log(`the guests: ${scheme}://localhost:${port}/aqui, their sshd on ports ${reachPorts.join("-")}`);
    if (!tls && lan) console.log("no --cert/--key: other machines get plain HTTP: one CPU, and the data disk only in memory (lost with the tab)");
    if (lan) console.log("--lan: listening on every interface; anyone who can reach this port can use this machine's network through /wisp/");
});
