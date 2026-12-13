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
    fontFamily: "ui-monospace, Menlo, Consolas, monospace",
    fontSize: 14,
    theme: { background: "#101014" },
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

async function boot () {
    const support = await checkSupport();
    if (!support.ok) {
        say(`This browser cannot run it: ${support.problems.join("; ")}`, true);
        return;
    }

    const cfgRes = await fetch(here("deimos-web.json"));
    if (!cfgRes.ok) {
        say(`deimos-web.json: HTTP ${cfgRes.status}`, true);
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
        say(`Cannot boot, missing next to this page: ${missing.join(", ")}`, true);
        return;
    }

    // the data disk: IndexedDB "kwdisk:<name>-v1", its own, not unkernel's page's
    const disks = [];
    if (params.get("data") !== "0") {
        say("Opening the data disk ...");
        const template = new Uint8Array(await (await fetch(here(cfg.datadisk))).arrayBuffer());
        const data = await openDataDisk({ template, name: cfg.name, log: (m) => console.log(m) });
        if (data.notice) console.warn(data.notice);
        disks.push(data);
    }

    // the network: a Wisp server, by default this page's own (serve.mjs)
    const wispParam = params.get("wisp");
    const wisp = wispParam === "0" ? null
        : wispParam || `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/wisp/`;
    const mem = Number(params.get("mem")) || undefined;
    const running = wisp ? "Running" : "Running, without network";

    say("Booting ...");
    const vm = await createKernel({
        kernel: here(cfg.kernel),
        initrd: here(cfg.initrd),
        cmdline: params.get("append") ?? cfg.cmdline,
        distro: here(cfg.distro).href,
        disks,
        net: wisp ? wispBackend(wisp) : undefined,
        memoryMiB: mem,
        display: size ?? false,
        gpu: !!size && params.get("gpu") !== "0",
        gl: !!size && params.get("gpu") !== "0" && params.get("gl") === "1",
        onDisplay: (mode) => {
            onDisplayChange(mode);
            say(mode ? `${running}; display ${mode.width}x${mode.height}` : running);
        },
        consoleSize: { cols: term.cols, rows: term.rows },
        onOutput: (bytes) => term.write(bytes),
        onProgress: (p) => say(`Booting: ${p.stage} ...`),
        log: (m) => console.log(m),
    });

    fb.vm = vm;
    say(running);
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
    say(`Stopped: ${r.reason} (${r.code}); reload to boot again`, r.code !== 0);
}

boot().catch((e) => {
    console.error(e);
    say(`Boot failed: ${e?.message ?? e}`, true);
});
