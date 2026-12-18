#!/usr/bin/env node
// Copyright (c) 2026 MicroHobby
// SPDX-License-Identifier: MIT
// The WebSocket framing follows unkernel's test/ws-server.ts (MIT,
// Copyright (C) 2026 Pooya Parsa).

// Serve this folder for the web page, and be its guest's network (Node 18
// or later, no packages):
//
//   node serve.mjs [port] [--lan] [--ports=FIRST-LAST] [--cert=FILE --key=FILE]
//                  [--allow-private] [--tabs=N] [--rate=KIB]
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
// machine's network). With --lan the guests reach the internet only: not
// this machine, its private networks or link-local (a cloud's metadata
// service), nor TCP port 25; --allow-private lifts that (a LAN of your own).
// Also with --lan, per client address: at most --tabs WebSockets (default
// 4), 64 streams on each, and --rate KiB/s (default 1024, 0 none) each way
// on their connections out; connections into a guest (ssh) are not limited.
// Always: a WebSocket from a page of another site is refused (its Origin
// isn't this server's), so no site can use its visitors' browsers to reach
// this server's network; one without an Origin (no browser) is let in.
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
import dns from "node:dns";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const lan = args.includes("--lan");
// with --lan, guests may not connect to this machine nor its private networks
// (see "where the guests may connect"); --allow-private lets them
const filter = lan && !args.includes("--allow-private");
// with --lan, per client address: its pages' WebSockets (--tabs) and the
// bandwidth of their connections out, each way (--rate KiB/s, 0: no limit)
const numArg = (name, def) => {
    const a = args.find((x) => x.startsWith(`--${name}=`));
    if (a === undefined) return def;
    const n = /^\d+$/.test(a.slice(name.length + 3)) ? Number(a.slice(name.length + 3)) : NaN;
    if (!Number.isSafeInteger(n)) {
        console.error(`--${name}=N: a whole number, e.g. --${name}=${def}`);
        process.exit(2);
    }
    return n;
};
const tabsMax = numArg("tabs", 4);
const rateKiB = numArg("rate", 1024);
if (tabsMax < 1) {
    console.error("--tabs=N: at least 1");
    process.exit(2);
}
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

// --- where the guests may connect ---------------------------------------------
// With --lan anyone who reaches /wisp/ opens connections from this machine,
// so they may not go where only this machine can: its loopback, its own
// addresses, the private networks around it (a cloud's VPC), link-local
// (169.254.169.254, a cloud's metadata service, which hands out the
// machine's credentials), nor TCP port 25 (spam from this address). Names
// are checked as they resolve, and the connection goes to the address that
// was checked, so a second answer from DNS can't change it. Off without
// --lan (only this machine uses it) and with --allow-private.

const blocked = new net.BlockList();
for (const [a, bits] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
    ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
    ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
    ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) blocked.addSubnet(a, bits, "ipv4");
for (const [a, bits] of [
    // NAT64 carries an IPv4 address, 6to4 and Teredo tunnel to one; IPv4-mapped
    // (::ffff:0:0/96) is checked as its IPv4 address by isBlocked: as a rule
    // here it would match every IPv4 address (BlockList maps them to it)
    ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["100::", 64],
    ["2001::", 32], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10],
    ["ff00::", 8],
]) blocked.addSubnet(a, bits, "ipv6");
// this machine's own addresses: a public one on an interface (IPv6 on a
// cloud) reaches every service listening on it, past the cloud's firewall
for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list ?? []) {
        blocked.addAddress(i.address.replace(/%.*$/, ""), net.isIPv6(i.address) ? "ipv6" : "ipv4");
    }
}
const BLOCKED_TCP_PORTS = new Set([25]);

const isBlocked = (address) => {
    const family = net.isIP(address);
    if (family === 4) return blocked.check(address, "ipv4");
    if (family !== 6) return true;
    // the canonical form, where an IPv4-mapped address is ::ffff:hhhh:hhhh
    const v6 = new URL(`http://[${address.replace(/%.*$/, "")}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
    if (mapped) {
        const [hi, lo] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
        return blocked.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, "ipv4");
    }
    return blocked.check(v6, "ipv6");
};
const blockedError = (what) => Object.assign(new Error(`${what}: not reachable from here`), { code: "EBLOCKED" });

// dns.lookup, keeping only the addresses allowed (net.connect's lookup)
function allowedLookup (hostname, options, callback) {
    dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
        if (err) return callback(err);
        const ok = addrs.filter((a) => !isBlocked(a.address));
        if (!ok.length) return callback(blockedError(hostname));
        if (options.all) callback(null, ok);
        else callback(null, ok[0].address, ok[0].family);
    });
}

// --- the clients' limits (--lan) ----------------------------------------------

const STREAMS_MAX = 64;      // open streams on one WebSocket

// a token bucket of bytes: rate per second, as much again at once
class Bucket {
    constructor (rate) {
        this.rate = rate;
        this.tokens = rate;
        this.at = Date.now();
    }

    refill () {
        const now = Date.now();
        this.tokens = Math.min(this.rate, this.tokens + (now - this.at) * this.rate / 1000);
        this.at = now;
    }

    // takes n (in debt if need be): how long, in ms, before taking more
    take (n) {
        this.refill();
        this.tokens -= n;
        return this.tokens >= 0 ? 0 : Math.ceil(-this.tokens * 1000 / this.rate);
    }

    // takes n only if not in debt (a datagram: sent, or dropped)
    allow (n) {
        this.refill();
        if (this.tokens < 0) return false;
        this.tokens -= n;
        return true;
    }
}

// per client address (addressOf): its WebSockets and its two buckets
const clients = new Map();

function clientOf (addr) {
    let c = clients.get(addr);
    if (!c) {
        c = {
            tabs: 0,
            up: rateKiB ? new Bucket(rateKiB * 1024) : null,     // guest -> out
            down: rateKiB ? new Bucket(rateKiB * 1024) : null,   // out -> guest
        };
        clients.set(addr, c);
    }
    return c;
}

// a WebSocket from a page must come from a page of this server: a browser
// sends the page's Origin and no page can change it. None: not a browser
function sameOrigin (req) {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    try {
        return new URL(origin).origin === new URL(`${tls ? "https" : "http"}://${req.headers.host}`).origin;
    } catch {
        return false;
    }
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
    case "EBLOCKED": return 0x48;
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
    // with --lan, this address's limits (shared by its WebSockets)
    const client = lan ? clientOf(guest.addr) : null;
    if (client) client.tabs++;
    const up = client?.up ?? null;
    const down = client?.down ?? null;
    const close = (id, reason) => {
        const s = streams.get(id);
        if (!s) return;
        streams.delete(id);
        s.end();
        ws.send(packet(0x04, id, [reason]));
    };
    const refuse = (id) => ws.send(packet(0x04, id, [0x44]));

    // a TCP stream on a socket: an outgoing connection, or one made to the
    // guest's port (paused until now: nothing it sent is lost); out: an
    // outgoing one, which the address's buckets slow down (--rate)
    const bridge = (id, sock, out = false) => {
        sock.setNoDelay(true);
        const sockUp = out ? up : null;
        const sockDown = out ? down : null;
        let resume = null;
        // limited: the data waits here for the bucket, and the credit the
        // guest gets is the room left (Wisp's flow control); one that sends
        // past it is closed (0x49), so the wait is the server's, not the guest's
        let queued = 0;
        let tail = Promise.resolve();
        const sleepUntil = (at) => new Promise((r) => setTimeout(r, Math.max(0, at - Date.now())));
        const written = (data) => new Promise((r) => (sock.write(data) ? r() : sock.once("drain", r)));
        streams.set(id, {
            write: (data) => {
                if (!sockUp) {
                    // give the credit back once the data is on its way
                    if (sock.write(data)) ws.send(packet(0x03, id, u32(CREDIT)));
                    else sock.once("drain", () => ws.send(packet(0x03, id, u32(CREDIT))));
                    return;
                }
                if (++queued > CREDIT) {
                    close(id, 0x49);
                    return;
                }
                const at = Date.now() + sockUp.take(data.length);
                tail = tail.then(() => sleepUntil(at)).then(() => written(data)).then(() => {
                    queued--;
                    if (streams.has(id)) ws.send(packet(0x03, id, u32(CREDIT - queued)));
                });
            },
            end: () => {
                clearTimeout(resume);
                sock.destroy();
            },
        });
        sock.on("data", (d) => {
            ws.send(packet(0x02, id, d));
            const wait = sockDown ? sockDown.take(d.length) : 0;
            if (wait) {
                sock.pause();
                clearTimeout(resume);
                resume = setTimeout(() => sock.resume(), wait);
            }
        });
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
            } else if (client && streams.size >= STREAMS_MAX) {
                ws.send(packet(0x04, id, [0x49]));
            } else if (host.toLowerCase().replace(/\.$/, "") === AQUI_HOST) {
                aqui(id, kind, port);
            } else if (filter && (
                (net.isIP(host) && isBlocked(host)) ||
                (kind === 0x01 && BLOCKED_TCP_PORTS.has(port)))) {
                console.log(`wisp: blocked ${kind === 0x01 ? "TCP" : "UDP"} ${host} port ${port}`);
                ws.send(packet(0x04, id, [0x48]));
            } else if (kind === 0x01) {
                // a name: allowedLookup checks what it resolves to
                bridge(id, net.connect(filter ? { host, port, lookup: allowedLookup } : { host, port }), true);
            } else if (kind === 0x02) {
                // a name is resolved (and checked) once: datagrams sent
                // before that are dropped, as UDP may
                let to = net.isIP(host) || !filter ? host : null;
                const udp = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
                // over the bucket (--rate) a datagram is dropped
                udp.on("message", (d) => {
                    if (!down || down.allow(d.length)) ws.send(packet(0x02, id, d));
                });
                udp.on("error", (err) => close(id, closeReason(err)));
                streams.set(id, {
                    write: (data) => {
                        if (to && (!up || up.allow(data.length))) udp.send(data, port, to);
                    },
                    end: () => { try { udp.close(); } catch {} },
                });
                if (!to) {
                    allowedLookup(host, { family: 4 }, (err, address) => {
                        if (err) {
                            if (err.code === "EBLOCKED") console.log(`wisp: blocked UDP ${host} port ${port}`);
                            close(id, closeReason(err));
                        } else {
                            to = address;
                        }
                    });
                }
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
        if (client && --client.tabs === 0) {
            // forgotten once its buckets are full again, so closing and
            // opening a WebSocket doesn't clear a debt
            const idle = Math.max(client.up?.take(0) ?? 0, client.down?.take(0) ?? 0) + 1000;
            setTimeout(() => {
                if (client.tabs === 0 && clients.get(guest.addr) === client) clients.delete(guest.addr);
            }, idle);
        }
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
        if (!sameOrigin(req)) {
            console.log(`wisp: refused ${socket.remoteAddress}, a page of ${req.headers.origin}`);
            socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
            return;
        }
        if (lan && clientOf(addressOf(socket)).tabs >= tabsMax) {
            console.log(`wisp: refused ${socket.remoteAddress}, already ${tabsMax} (--tabs)`);
            socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
            return;
        }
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
    if (filter) console.log("--lan: /wisp/ reaches the internet only (not this machine, private networks, link-local, TCP 25); --allow-private lifts that");
    else if (lan) console.log("--allow-private: /wisp/ reaches this machine and its private networks too");
    if (lan) console.log(`--lan: per address at most ${tabsMax} WebSockets (--tabs), ${STREAMS_MAX} streams on each, ${rateKiB ? `${rateKiB} KiB/s each way out` : "no bandwidth limit"} (--rate)`);
});
