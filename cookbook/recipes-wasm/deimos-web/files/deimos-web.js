// Copyright (c) 2026 MicroHobby
// SPDX-License-Identifier: MIT

// Boot the distro in this page with unkernel's browser SDK: the kernel,
// the initramfs and the distro image as separate files next to this page
// (deimos-web.json names them), and the persistent data disk in this
// browser's IndexedDB, made from the data disk template on first use.
//
// The framebuffer (kwfb, /dev/fb0) is the canvas at the top: black until a
// guest program draws on it (the kernel has no framebuffer console); it
// keeps the last picture after the program closes the device. Click
// it to give the guest the keyboard and the mouse (kwinput: /dev/input/*,
// while a guest program has them open). The console (hvc0, the login
// shell) is the terminal at the bottom.
//
// URL parameters:
//   ?display=WxH      the display's size (default 1024x768); 0: none
//   ?gpu=0            no virtio-gpu (/dev/dri/card0, 2D KMS; on by default
//                     with a display: its picture replaces kwfb's while a
//                     program has set a mode)
//   ?gl=1             the GPU's 3D side: guest OpenGL through virgl on this
//                     browser's WebGL2 (web/unkernel/virgl.*)
//   ?wisp=URL         the Wisp server for the guest's network (default: this
//                     page's server, serve.mjs, at /wisp/); 0: no network
//   ?data=0           no data disk: the root's changes stay in memory
//   ?append=...       the kernel command line instead of deimos-web.json's
//   ?mem=MiB          the guest's memory (default: the SDK's for this device)
//
// Needs JSPI (Chrome, Edge). The image is read with HTTP Range requests:
// serve this folder with a server that has them (serve.mjs does).

import {
    checkSupport, createKernel, domButtonToLinux, domCodeToLinux, openDataDisk, wispBackend,
} from "./web/unkernel/web.mjs";

const status = document.getElementById("status");
const say = (text, error = false) => {
    status.textContent = text;
    status.classList.toggle("error", error);
};

// The header's lights: state off, wait (breathing), ok or error, a short
// value, the details as the tooltip; flash() lights one up for activity
// (r: reads, received; w: writes, sent).
function led (id) {
    const el = document.getElementById(`led-${id}`);
    const value = el.querySelector(".value");
    let timer = 0;
    return {
        set (state, text, title) {
            el.dataset.state = state;
            if (text !== undefined) value.textContent = text;
            if (title !== undefined) el.title = title;
        },
        title (t) { el.title = t; },
        get state () { return el.dataset.state; },
        flash (kind) {
            el.dataset.act = kind;
            clearTimeout(timer);
            timer = setTimeout(() => { delete el.dataset.act; }, 90);
        },
    };
}
const leds = { kernel: led("kernel"), net: led("net"), disk: led("disk"), display: led("display") };

// The loading screen: one row per step (pending, active, done, error or
// skip), a progress bar for the kernel's and the initramfs's downloads;
// it fades out once the kernel prints on the console, and shows why when
// the boot fails.
const loader = (() => {
    const el = document.getElementById("loader");
    const err = document.getElementById("loader-error");
    const row = (id) => el.querySelector(`[data-step="${id}"]`);
    let finished = false;
    const api = {
        step (id, state, detail) {
            const r = row(id);
            if (!r || finished) return;
            // a step that starts ends the ones before it that are still open
            // (not a download: the kernel's and the initramfs's can overlap)
            if (state === "active") {
                for (const p of el.querySelectorAll("#loader-steps li")) {
                    if (p === r) break;
                    if (p.dataset.state === "active" && !p.querySelector(".bar")) p.dataset.state = "done";
                }
            }
            r.dataset.state = state;
            if (detail !== undefined) r.querySelector("em").textContent = detail;
        },
        bar (id, loaded, total) {
            const r = row(id);
            const bar = r?.querySelector(".bar");
            if (!bar) return;
            bar.classList.toggle("unknown", !total);
            bar.firstElementChild.style.width = total ? `${Math.min(100, (loaded / total) * 100)}%` : "";
            r.querySelector("em").textContent = total ? `${bytes(loaded)} / ${bytes(total)}` : bytes(loaded);
        },
        // the boot failed: the step that was running turns red, the reason below
        fail (message) {
            if (finished) return;
            // the step that was running, else the first one still to come
            const rows = [...el.querySelectorAll("#loader-steps li")];
            const at = rows.find((r) => r.dataset.state === "active") ??
                rows.find((r) => !["done", "skip"].includes(r.dataset.state));
            if (at) at.dataset.state = "error";
            el.classList.add("failed");
            err.textContent = message;
            err.hidden = false;
            finished = true;
        },
        done () {
            if (finished) return;
            for (const r of el.querySelectorAll("#loader-steps li")) {
                if (r.dataset.state === "active") r.dataset.state = "done";
            }
            finished = true;
            el.classList.add("gone");
            // the console gets the keys once the screen is gone
            setTimeout(() => term.focus(), 0);
        },
    };
    return api;
})();

const bytes = (n) => {
    const u = ["B", "KiB", "MiB", "GiB"];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
};
const duration = (ms) => {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
};

const params = new URLSearchParams(location.search);
const here = (file) => new URL(file, location.href);

// the display's size: ?display=WxH, 0 for none
function displaySize () {
    const p = params.get("display");
    if (p === "0") return null;
    const m = /^(\d+)x(\d+)$/.exec(p ?? "");
    return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1024, height: 768 };
}

const size = displaySize();
if (!size) document.body.classList.add("no-display");

const canvas = document.getElementById("display");
const note = document.getElementById("display-note");
const ctx = canvas.getContext("2d");

const term = new Terminal({
    cursorBlink: true,
    cursorStyle: "bar",
    cursorWidth: 2,
    fontFamily: '"JetBrains Mono", "Cascadia Mono", ui-monospace, Menlo, Consolas, monospace',
    fontSize: 13.5,
    lineHeight: 1.2,
    scrollback: 5000,
    // see-through, over the panel's glass
    allowTransparency: true,
    theme: {
        background: "rgba(0, 0, 0, 0)",
        foreground: "#e7e8ea",
        cursor: "#e7e8ea",
        cursorAccent: "#0d0e11",
        selectionBackground: "rgba(255, 255, 255, 0.18)",
        black: "#2a2d33", brightBlack: "#6b7079",
        red: "#ef8f86", brightRed: "#f5aca5",
        green: "#86d3a6", brightGreen: "#a8e2c0",
        yellow: "#e3c27d", brightYellow: "#ecd39f",
        blue: "#86a8d8", brightBlue: "#a8c1e6",
        magenta: "#c39bd3", brightMagenta: "#d4b6e0",
        cyan: "#7fc4c4", brightCyan: "#a3d6d6",
        white: "#d5d7db", brightWhite: "#ffffff",
    },
});
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.open(document.getElementById("terminal"));
fit.fit();
term.focus();

// draw the guest's latest frame on each animation frame
function showFrames (vm) {
    let buf;
    const draw = () => {
        const f = vm.frame(buf);
        if (f) {
            buf = f.data;
            if (canvas.width !== f.width || canvas.height !== f.height) {
                canvas.width = f.width;
                canvas.height = f.height;
            }
            ctx.putImageData(new ImageData(f.data, f.width, f.height), 0, 0);
        }
        // the last picture stays when the program closes the device
        if (f) note.hidden = true;
        requestAnimationFrame(draw);
    };
    requestAnimationFrame(draw);
}

// The last picture of a program that draws once and exits (ffmpeg -f fbdev,
// cat > /dev/fb0): kwfb drops the display at the last close, which can come
// before the next animation frame reads it. The kernel reports the close
// (wasm_driver_fb_attach(NULL), the SDK's onDisplay(null), synchronously)
// before it frees the pixels, so they are still at kwfb's address then:
// copy them onto the canvas. Needs the kernel on this thread (vm.kernel).
const fb = { vm: null, addr: 0, mode: null };

const FOURCC_ARGB8888 = 0x34325241;   // "AR24": kwfb.alpha=1; else XRGB8888 "XR24"

function onDisplayChange (mode) {
    const display = fb.vm?.kernel?.display;
    if (mode) {
        // kwfb's pixels (0 while a virtio-gpu scanout is shown instead)
        fb.addr = display?.addr ?? 0;
        fb.mode = fb.addr ? mode : null;
        return;
    }
    if (fb.addr && fb.mode && fb.vm?.kernel?.memory) {
        const { width, height, stride, format } = fb.mode;
        const src = new Uint8Array(fb.vm.kernel.memory.buffer, fb.addr, stride * height);
        const rgba = new Uint8ClampedArray(width * height * 4);
        const alpha = format === FOURCC_ARGB8888;
        for (let y = 0; y < height; y++) {
            let s = y * stride;
            let d = y * width * 4;
            for (let x = 0; x < width; x++, s += 4, d += 4) {
                // little endian B, G, R, X (or A)
                rgba[d] = src[s + 2];
                rgba[d + 1] = src[s + 1];
                rgba[d + 2] = src[s];
                rgba[d + 3] = alpha ? src[s + 3] : 255;
            }
        }
        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
        }
        ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
        note.hidden = true;
    }
    fb.addr = 0;
    fb.mode = null;
}

// keyboard and mouse to the guest's evdev devices while the canvas has focus
function forwardInput (vm) {
    const ev = vm.evdev;
    if (!ev) return;
    const key = (e, down) => {
        const code = domCodeToLinux(e.code);
        if (code === undefined || !ev.keyboardOpen) return;
        e.preventDefault();
        ev.key(code, down);
    };
    canvas.addEventListener("keydown", (e) => key(e, true));
    canvas.addEventListener("keyup", (e) => key(e, false));
    // The pointer: the tablet (absolute) where a program has it open (X,
    // libinput), else the relative mouse. A finger on the tablet is direct
    // (touch to point and press); on the relative mouse it is a touchpad
    // (drag to move, tap to click). Captured, so a drag that leaves the
    // canvas still ends in it.
    const at = (e) => {
        const r = canvas.getBoundingClientRect();
        return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
    };
    const last = new Map();      // pointerId -> { x, y, t, sx, sy, moved }
    const press = (b, down) => (ev.tabletOpen ? ev.tabletButton(b, down) : ev.button(b, down));

    canvas.addEventListener("pointerdown", (e) => {
        canvas.focus();
        canvas.setPointerCapture(e.pointerId);
        last.set(e.pointerId, { x: e.clientX, y: e.clientY, t: e.timeStamp, sx: e.clientX, sy: e.clientY });
        const b = domButtonToLinux(e.button);
        if (b === undefined) return;
        if (ev.tabletOpen) {
            ev.moveTo(...at(e));
            ev.tabletButton(b, true);
        } else if (e.pointerType !== "touch") {
            ev.button(b, true);
        }
        e.preventDefault();
    });
    canvas.addEventListener("pointermove", (e) => {
        const p = last.get(e.pointerId);
        if (ev.tabletOpen) {
            ev.moveTo(...at(e));
        } else if (ev.mouseOpen) {
            // the change since the last event (movementX is not there for every touch)
            const dx = p ? e.clientX - p.x : e.movementX;
            const dy = p ? e.clientY - p.y : e.movementY;
            if (dx || dy) ev.move(dx, dy);
        }
        if (p) {
            p.x = e.clientX;
            p.y = e.clientY;
        }
    });
    const up = (e, cancelled) => {
        const p = last.get(e.pointerId);
        last.delete(e.pointerId);
        const b = domButtonToLinux(e.button);
        if (b === undefined) return;
        if (ev.tabletOpen || e.pointerType !== "touch") {
            press(b, false);
        } else if (!cancelled && p && e.timeStamp - p.t < 300 &&
                   Math.hypot(e.clientX - p.sx, e.clientY - p.sy) < 10) {
            // a tap on the touchpad: a click
            ev.button(b, true);
            ev.button(b, false);
        }
    };
    canvas.addEventListener("pointerup", (e) => up(e, false));
    canvas.addEventListener("pointercancel", (e) => up(e, true));
    canvas.addEventListener("wheel", (e) => {
        if (!e.deltaY) return;
        e.preventDefault();
        const clicks = e.deltaY < 0 ? 1 : -1;
        if (ev.tabletOpen) ev.tabletWheel(clicks);
        else ev.wheel(clicks);
    }, { passive: false });
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    canvas.addEventListener("blur", () => ev.releaseAll());
}

// Whether the Wisp server answers: a connection of our own that waits for
// the server's first packet (CONTINUE on stream 0), then closes. The
// guest's own connection is made on its first use (wispBackend's log says
// when).
function probeWisp (url) {
    return new Promise((resolve) => {
        let ws;
        try { ws = new WebSocket(url); } catch { resolve(false); return; }
        const done = (ok) => { clearTimeout(t); ws.onclose = ws.onmessage = null; ws.close(); resolve(ok); };
        const t = setTimeout(() => done(false), 5000);
        ws.binaryType = "arraybuffer";
        ws.onmessage = () => done(true);
        ws.onerror = () => done(false);
        ws.onclose = () => done(false);
    });
}

// The lights from the kernel's counters, a few times a second: the disk
// flashes for block reads (r) and writes (w), the network for packets
// received (r) and sent (w); the tooltips have the totals.
function watch (vm, info) {
    let prev = null;
    const tick = () => {
        let s;
        try { s = vm.stats(); } catch { return; }
        const b = s.block, n = s.net;
        if (prev) {
            if (b.writes > prev.b.writes) leds.disk.flash("w");
            else if (b.reads > prev.b.reads) leds.disk.flash("r");
            if (n && prev.n) {
                if (n.tx > prev.n.tx) leds.net.flash("w");
                else if (n.rx > prev.n.rx) leds.net.flash("r");
            }
        }
        prev = { b: { ...b }, n: n && { ...n } };
        leds.kernel.set("ok", `up ${duration(s.uptimeMs)}`,
            `running for ${duration(s.uptimeMs)}\n${vm.memoryMiB} MiB of memory, ${s.cpus} CPU${s.cpus > 1 ? "s" : ""}\n` +
            `JIT ${params.get("jit") === "0" ? "off" : "on"}`);
        leds.disk.title(`${info.disk}\nread ${bytes(b.bytesRead)} (${b.reads} requests)\n` +
            `written ${bytes(b.bytesWritten)} (${b.writes} requests), ${b.flushes} flushes`);
        if (n) {
            leds.net.title(`${info.net}\n${n.rx} packets received, ${n.tx} sent\n` +
                `${n.tcpOpened} TCP connections, ${n.udpOpened} UDP flows, ${n.dns} DNS lookups`);
        }
    };
    const timer = setInterval(tick, 120);
    vm.exited.then(() => clearInterval(timer));
}

async function boot () {
    loader.step("files", "active");
    const support = await checkSupport();
    if (!support.ok) {
        leds.kernel.set("error", "unsupported");
        const m = `This browser cannot run it: ${support.problems.join("; ")}. Use Chrome or Edge.`;
        say(m, true);
        loader.fail(m);
        return;
    }

    const cfgRes = await fetch(here("deimos-web.json"));
    if (!cfgRes.ok) {
        leds.kernel.set("error", "missing files");
        say(`deimos-web.json: HTTP ${cfgRes.status}`, true);
        loader.fail(`deimos-web.json: HTTP ${cfgRes.status}`);
        return;
    }
    const cfg = await cfgRes.json();

    // every file it boots must be there (and the image readable in ranges)
    say("Checking the files ...");
    const missing = [];
    for (const k of ["kernel", "initrd", "distro", "datadisk"]) {
        const r = await fetch(here(cfg[k]), { method: "HEAD" }).catch(() => null);
        if (!r?.ok) missing.push(`${cfg[k]} (${r ? `HTTP ${r.status}` : "no response"})`);
        else if (k === "distro" && r.headers.get("accept-ranges") !== "bytes") {
            missing.push(`${cfg[k]} (the server does not answer Range requests)`);
        }
    }
    if (missing.length) {
        leds.kernel.set("error", "missing files");
        say(`Cannot boot, missing next to this page: ${missing.join(", ")}`, true);
        loader.fail(`Missing next to this page: ${missing.join(", ")}`);
        return;
    }
    loader.step("files", "done", "ok");

    // the data disk: IndexedDB "kwdisk:<name>-v1", its own, not unkernel's page's
    const info = { disk: "", net: "" };
    const disks = [];
    if (params.get("data") !== "0") {
        say("Opening the data disk ...");
        loader.step("disk", "active", "opening");
        leds.disk.set("wait", "opening");
        const template = new Uint8Array(await (await fetch(here(cfg.datadisk))).arrayBuffer());
        const data = await openDataDisk({
            template, name: cfg.name, log: (m) => console.log(m),
            onError: (e) => {
                console.error(e);
                leds.disk.set("error", "error", `the data disk failed: ${e?.message ?? e}`);
            },
        });
        if (data.notice) {
            console.warn(data.notice);
            info.disk = `data disk ${data.notice}: changes are lost on reload`;
            leds.disk.set("wait", "memory", info.disk);
            loader.step("disk", "done", "in memory");
        } else {
            info.disk = `data disk saved in this browser (IndexedDB kwdisk:${cfg.name}-v1)`;
            leds.disk.set("ok", "saved", info.disk);
            loader.step("disk", "done", "saved");
        }
        disks.push(data);
    } else {
        info.disk = "no data disk (?data=0): changes are lost on reload";
        leds.disk.set("wait", "memory", info.disk);
        loader.step("disk", "skip", "off");
    }

    // the network: a Wisp server, by default this page's own (serve.mjs)
    const wispParam = params.get("wisp");
    const wisp = wispParam === "0" ? null
        : wispParam || `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/wisp/`;
    if (wisp) {
        info.net = `Wisp server ${wisp}`;
        leds.net.set("wait", "checking", info.net);
        probeWisp(wisp).then((ok) => {
            if (leds.net.state !== "wait") return;
            if (ok) leds.net.set("ok", "online", info.net);
            else leds.net.set("error", "no server", `${info.net} does not answer`);
        });
    } else {
        info.net = "no network (?wisp=0)";
        leds.net.set("off", "off", info.net);
    }
    // the guest's connection to it, from wispBackend's log
    const netLog = (m) => {
        console.log(m);
        if (/wisp connected/.test(m)) leds.net.set("ok", "online");
        else if (/unavailable/.test(m)) leds.net.set("error", "no server");
        else if (/connection closed/.test(m)) leds.net.set("wait", "reconnect");
    };
    const mem = Number(params.get("mem")) || undefined;
    const running = wisp ? "Running" : "Running, without network";
    const gpu = !!size && params.get("gpu") !== "0";
    const gl = gpu && params.get("gl") === "1";
    const screenInfo = document.getElementById("screen-info");
    if (size) leds.display.set("off", "idle", `fb0${gpu ? ", virtio-gpu" : ""}${gl ? " with GL" : ""}: nothing shown yet`);
    else leds.display.set("off", "none", "no display (?display=0)");

    say("Booting ...");
    leds.kernel.set("wait", "booting");
    const vm = await createKernel({
        kernel: here(cfg.kernel),
        initrd: here(cfg.initrd),
        cmdline: params.get("append") ?? cfg.cmdline,
        distro: here(cfg.distro).href,
        disks,
        net: wisp ? wispBackend(wisp, { log: netLog }) : undefined,
        memoryMiB: mem,
        display: size ?? false,
        gpu,
        gl,
        onDisplay: (mode) => {
            onDisplayChange(mode);
            const what = `fb0${gpu ? ", virtio-gpu" : ""}${gl ? " with GL" : ""}`;
            if (mode) {
                leds.display.set("ok", `${mode.width}x${mode.height}`, `${what}: a program is drawing`);
                screenInfo.textContent = `${mode.width}x${mode.height}`;
            } else {
                leds.display.set("off", "idle", `${what}: the last picture stays`);
            }
            say(mode ? `${running}; display ${mode.width}x${mode.height}` : running);
        },
        consoleSize: { cols: term.cols, rows: term.rows },
        onOutput: (out) => {
            term.write(out);
            loader.done();
        },
        onProgress: (p) => {
            leds.kernel.set("wait", p.stage);
            say(`Booting: ${p.stage} ...`);
            loaderProgress(p);
        },
        log: (m) => console.log(m),
    });

    fb.vm = vm;
    say(running);
    watch(vm, info);
    // a kernel that is quiet on the console still gets the page
    setTimeout(() => loader.done(), 5000);
    term.onData((d) => vm.write(d));
    addEventListener("resize", () => {
        fit.fit();
        vm.resize(term.cols, term.rows);
    });
    if (size) {
        showFrames(vm);
        forwardInput(vm);
    }
    // flush the data disk when the page goes away
    addEventListener("pagehide", () => { vm.sync?.(); });

    const r = await vm.exited;
    leds.kernel.set(r.code === 0 ? "off" : "error", "stopped", `${r.reason} (${r.code})`);
    if (leds.net.state !== "off") leds.net.set("off", "off");
    say(`Stopped: ${r.reason} (${r.code}); reload to boot again`, r.code !== 0);
    loader.fail(`The kernel stopped before it started: ${r.reason} (${r.code})`);
}

// the SDK's boot stages on the loading screen
function loaderProgress (p) {
    switch (p.stage) {
    case "download":
        if (p.done) {
            loader.step(p.what, "done", bytes(p.loaded));
        } else {
            loader.step(p.what, "active");
            loader.bar(p.what, p.loaded, p.total);
        }
        break;
    case "compile":
        loader.step("compile", "active");
        break;
    case "compiled":
        loader.step("compile", "done", `${(p.ms / 1000).toFixed(1)} s`);
        break;
    case "memory":
    case "instantiate":
    case "start":
        loader.step("start", "active", p.stage);
        break;
    }
}

boot().catch((e) => {
    console.error(e);
    leds.kernel.set("error", "failed", e?.message ?? String(e));
    say(`Boot failed: ${e?.message ?? e}`, true);
    loader.fail(`Boot failed: ${e?.message ?? e}`);
});
