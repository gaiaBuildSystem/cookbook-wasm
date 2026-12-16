// Copyright (c) 2026 MicroHobby
// SPDX-License-Identifier: MIT

// Boot the distro in this page with unkernel's browser SDK: the kernel,
// the initramfs and the distro image as separate files next to this page
// (deimos-web.json names them), and the persistent data disk in this
// browser's OPFS (the directory kwdisk/<name>-v1 of this origin's private
// file system), made from the data disk template on first use. Without
// OPFS (plain http other than localhost, a private window) the SDK runs it
// in memory and says why.
//
// The framebuffer (kwfb, /dev/fb0) is the canvas at the top: black until a
// guest program draws on it (the kernel has no framebuffer console); it
// keeps the last picture after the program closes the device. Click
// it to give the guest the keyboard and the mouse (kwinput: /dev/input/*,
// while a guest program has them open). The console (hvc0, the login
// shell) is the terminal at the bottom.
//
// URL parameters:
//   ?display=WxH      the display's size (default 1280x720); 0: none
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
//   ?cpus=N           the guest's CPUs (default: half of this machine's,
//                     at most 16; more than one needs deimos-web.json's
//                     kernelSmp and a cross-origin isolated page, which
//                     serve.mjs makes)
//   ?lazy=1           do not fetch the distro image before the boot: read it
//                     in ranges as the guest needs them
//
// Needs JSPI (Chrome, Edge). The kernel runs in a worker (the SDK's worker
// mode), each CPU in a thread of its own, so the page stays responsive;
// the disks and the network cross to it as specs. The distro image is
// fetched whole before the first boot and kept in this browser (the Cache
// API, "deimos-distro-v1"), which the next boots read it from (the worker
// reads the kept copy through a blob: URL, with Range requests); a new
// image on the server (another ETag or size) replaces it. Where the Cache
// API is missing (plain http other than localhost) or cannot keep it, and
// with ?lazy=1, the guest reads it from the server with HTTP Range
// requests: serve this folder with a server that has them (serve.mjs
// does).

import {
    checkSupport, createKernel, dataDiskInfo, domButtonToLinux, domCodeToLinux, opfsBlocker,
    resetDataDisk,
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
// skip), a progress bar for each download (the distro image, the kernel,
// the initramfs);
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
            // (not a download: downloads overlap the other steps)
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
    return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1280, height: 720 };
}

const size = displaySize();
if (!size) document.body.classList.add("no-display");

const canvas = document.getElementById("display");
// the configured size until a program sets a mode
if (size) {
    canvas.width = size.width;
    canvas.height = size.height;
}
const note = document.getElementById("display-note");
const ctx = canvas.getContext("2d");

const term = new Terminal({
    cursorBlink: true,
    cursorStyle: "bar",
    cursorWidth: 2,
    fontFamily: '"Cascadia Mono", "Cascadia Code", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace',
    fontSize: 13.5,
    lineHeight: 1.2,
    scrollback: 5000,
    // see-through, over the panel's black
    allowTransparency: true,
    theme: {
        background: "rgba(0, 0, 0, 0)",
        foreground: "#e7e8ea",
        cursor: "#f2f2f2",
        cursorAccent: "#000000",
        selectionBackground: "rgba(0, 146, 255, 0.35)",
        black: "#2a2d33", brightBlack: "#6b7079",
        red: "#ef8f86", brightRed: "#f5aca5",
        green: "#86d3a6", brightGreen: "#a8e2c0",
        yellow: "#e3c27d", brightYellow: "#ecd39f",
        blue: "#4fa8ff", brightBlue: "#8cc8ff",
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

// The terminal fits its card whenever the card's size changes (the
// window, the layout, its tab shown), and the guest's console follows.
function refit () {
    if (!document.getElementById("terminal").offsetParent) return;   // its tab is hidden
    fit.fit();
    fb.vm?.resize(term.cols, term.rows);
}
new ResizeObserver(refit).observe(document.querySelector(".term-body"));

// The layout, chosen in the menu (kept in localStorage): "rows", the
// display above the console; "columns", side by side; "tabs", one card at
// a time (the console's first); "auto", rows while the display has room
// for the framebuffer at least TAB_WIDTH pixels wide (its full size if it
// is narrower, its aspect kept), else tabs, checked when the window or the
// framebuffer's size changes. A first visit gets "columns", the console
// DEFAULT_SHARE of the width: the boot's messages and the splash both in
// view.
const TAB_WIDTH = 1024;
const LAYOUT_KEY = "deimos-layout";
const LAYOUTS = ["auto", "tabs", "columns", "rows"];
const DEFAULT_LAYOUT = "columns";
const DEFAULT_SHARE = { columns: 0.8 };
const tabs = (() => {
    const body = document.body;
    const room = document.querySelector(".screen-body");
    const list = document.getElementById("tabs");
    const buttons = [...list.querySelectorAll("[role=tab]")];
    let layout = localStorage.getItem(LAYOUT_KEY);
    if (!LAYOUTS.includes(layout)) layout = DEFAULT_LAYOUT;
    const api = {
        get layout () { return layout; },
        set layout (v) {
            layout = LAYOUTS.includes(v) ? v : DEFAULT_LAYOUT;
            localStorage.setItem(LAYOUT_KEY, layout);
            api.check();
        },
        show (id, focus = false) {
            body.dataset.tab = id;
            for (const b of buttons) {
                const on = b.dataset.tab === id;
                b.setAttribute("aria-selected", String(on));
                b.tabIndex = on ? 0 : -1;
            }
            if (focus) (id === "console" ? term : canvas).focus();
        },
        // the display's room in the two cards' layout at its own sizes (not
        // the divider's: dragging must not end in tabs, where there is no
        // divider to drag back), measured with it on and put back before
        // anything is painted
        check () {
            if (!size) return;
            body.classList.toggle("columns", layout === "columns");
            body.classList.toggle("tabs", layout === "tabs");
            split?.apply();
            if (layout !== "auto") return;
            const set = body.classList.contains("split-set");
            body.classList.remove("tabs", "split-set");
            const cs = getComputedStyle(room);
            const w = room.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
            const h = room.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
            body.classList.toggle("split-set", set);
            const scale = Math.min(1, TAB_WIDTH / canvas.width);
            body.classList.toggle("tabs", w < canvas.width * scale || h < canvas.height * scale);
        },
    };
    for (const b of buttons) b.addEventListener("click", () => api.show(b.dataset.tab, true));
    list.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        const i = buttons.indexOf(document.activeElement);
        const next = buttons[(i + (e.key === "ArrowRight" ? 1 : buttons.length - 1)) % buttons.length];
        api.show(next.dataset.tab);
        next.focus();
        e.preventDefault();
    });
    api.show("console");
    new ResizeObserver(() => api.check()).observe(document.querySelector("main"));
    return api;
})();

// The divider between the two cards in a split: dragged (or moved with the
// arrow keys), it sets the console's share of the page, kept for each
// orientation in localStorage; a double click goes back to the default
// (DEFAULT_SHARE, else the layout's own sizes).
const split = (() => {
    const body = document.body;
    const main = document.querySelector("main");
    const bar = document.getElementById("splitter");
    const KEY = (o) => `deimos-split-${o}`;
    const MIN = 0.12, MAX = 0.88;
    // "columns": side by side, the share of the width; else of the height
    const orientation = () => (body.classList.contains("columns") ? "columns" : "rows");
    const saved = (o) => {
        const v = Number(localStorage.getItem(KEY(o)) ?? NaN);
        return v >= MIN && v <= MAX ? v : DEFAULT_SHARE[o] ?? null;
    };
    const apply = () => {
        const o = orientation();
        const v = saved(o);
        body.classList.toggle("split-set", v !== null);
        if (v !== null) body.style.setProperty("--serial-share", `${(v * 100).toFixed(2)}%`);
        bar.setAttribute("aria-orientation", o === "columns" ? "vertical" : "horizontal");
        bar.setAttribute("aria-valuenow", String(Math.round((v ?? share()) * 100)));
    };
    // main's content box along the split, and the console's share of it now
    const extent = () => {
        const cs = getComputedStyle(main);
        return orientation() === "columns"
            ? { from: main.getBoundingClientRect().left + parseFloat(cs.paddingLeft), size: main.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) }
            : { from: main.getBoundingClientRect().top + parseFloat(cs.paddingTop), size: main.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) };
    };
    const share = () => {
        const r = document.getElementById("console").getBoundingClientRect();
        return (orientation() === "columns" ? r.width : r.height) / Math.max(1, extent().size);
    };
    const set = (v) => {
        localStorage.setItem(KEY(orientation()), String(Math.min(MAX, Math.max(MIN, v))));
        apply();
    };
    bar.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        bar.setPointerCapture(e.pointerId);
        body.classList.add("dragging");
        const { from, size } = extent();
        const half = (orientation() === "columns" ? bar.offsetWidth : bar.offsetHeight) / 2;
        const move = (ev) => {
            const at = (orientation() === "columns" ? ev.clientX : ev.clientY) - from;
            set((size - at - half) / size);
        };
        const up = () => {
            body.classList.remove("dragging");
            bar.removeEventListener("pointermove", move);
            bar.removeEventListener("pointerup", up);
            bar.removeEventListener("pointercancel", up);
            tabs.check();
        };
        bar.addEventListener("pointermove", move);
        bar.addEventListener("pointerup", up);
        bar.addEventListener("pointercancel", up);
    });
    bar.addEventListener("dblclick", () => {
        localStorage.removeItem(KEY(orientation()));
        apply();
        tabs.check();
    });
    bar.addEventListener("keydown", (e) => {
        const o = orientation();
        const grow = o === "columns" ? "ArrowLeft" : "ArrowUp";
        const shrink = o === "columns" ? "ArrowRight" : "ArrowDown";
        if (e.key !== grow && e.key !== shrink) return;
        e.preventDefault();
        set((saved(o) ?? share()) + (e.key === grow ? 0.02 : -0.02));
    });
    return { apply };
})();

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
                tabs.check();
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
// copy them onto the canvas. Needs the kernel on this thread (vm.kernel),
// so not in worker mode, where the last frame the worker sent stays.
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
            tabs.check();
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

// The distro image as createKernel's `distro`, a disk spec the kernel's
// worker opens: the copy kept in this browser (downloaded first if it has
// none, or an older one) through a blob: URL, read in ranges from the
// browser's storage; else, and with ?lazy=1, the image on the server, read
// in ranges as the guest needs them.
async function prepareDistro (url, head) {
    const server = { kind: "http", url, readOnly: true, prefetch: false };
    if (params.get("lazy") === "1") {
        loader.step("distro", "skip", "on demand");
        return server;
    }
    loader.step("distro", "active");
    try {
        const kept = await keptDistro(url, head);
        if (kept) return kept;
    } catch (e) {
        console.warn(`the root file system cannot be kept in this browser (${e?.message ?? e}): reading it from the server`);
    }
    loader.step("distro", "done", "on demand");
    return server;
}

// The distro image kept in the Cache API, one at a time, under its URL,
// marked with the server's ETag (else Last-Modified) and size: a disk
// spec that reads it from there (a blob: URL of it, which the worker reads
// in ranges, as from a server without validators), after downloading it if
// the one kept is another (or none). Null without the Cache API or a way
// to tell images apart.
const DISTRO_CACHE = "deimos-distro-v1";
async function keptDistro (url, head) {
    if (typeof caches === "undefined" || !head?.ok) return null;
    const size = Number(head.headers.get("content-length"));
    const tag = head.headers.get("etag") ?? head.headers.get("last-modified");
    if (!size || !tag) return null;
    const mark = `${tag} ${size}`;
    // kept even when the browser is short of space, where it allows that
    navigator.storage?.persist?.().catch(() => {});
    const cache = await caches.open(DISTRO_CACHE);
    let res = await cache.match(url);
    let detail = "saved";
    if (res?.headers.get("x-deimos-image") !== mark) {
        // another image, or none: drop what is kept, then download it whole
        for (const k of await cache.keys()) await cache.delete(k);
        say("Downloading the root file system ...");
        const r = await fetch(url, { cache: "no-store" });
        if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
        const got = r.headers.get("etag") ?? r.headers.get("last-modified");
        if (got !== tag) throw new Error("the image changed during the download");
        let loaded = 0;
        const counted = r.body.pipeThrough(new TransformStream({
            transform (chunk, out) {
                loaded += chunk.length;
                loader.bar("distro", loaded, size);
                out.enqueue(chunk);
            },
        }));
        try {
            await cache.put(url, new Response(counted, {
                headers: { "content-type": "application/octet-stream", "x-deimos-image": mark },
            }));
        } catch (e) {
            await cache.delete(url).catch(() => {});
            throw e;
        }
        res = await cache.match(url);
        detail = `${bytes(size)}, saved`;
    }
    const blob = await res?.blob();
    if (blob?.size !== size) {
        await cache.delete(url);
        throw new Error("the copy kept is incomplete");
    }
    loader.step("distro", "done", detail);
    return { kind: "http", url: URL.createObjectURL(blob), readOnly: true, prefetch: false, ignoreValidator: true, cacheTurns: false };
}

// ---- the storage menu: clean the base disk or the data disk ----
//
// Each runs at the start of the next load (cleanPending), before anything
// opens the disks: the item marks it in sessionStorage, then reloads.
// "base": the kept root file system (the Cache API), downloaded again;
// the data disk is synced first, so the user's changes stay. "storage":
// the data disk (OPFS kwdisk/<name>-v1), made again from its template:
// the user's changes, the root's overlay among them, are gone.

const CLEAN_KEY = "deimos-clean";
let config = null;

async function cleanPending (name) {
    const what = sessionStorage.getItem(CLEAN_KEY);
    if (!what) return;
    sessionStorage.removeItem(CLEAN_KEY);
    if (what === "base" && typeof caches !== "undefined") {
        say("Deleting the saved root file system ...");
        await caches.delete(DISTRO_CACHE);
    } else if (what === "storage") {
        say("Deleting the data disk ...");
        if (!opfsBlocker()) await resetDataDisk({ name, backend: "opfs" });
    }
}

const CLEAN = {
    base: {
        title: "Clean base disk?",
        text: "The root file system saved in this browser is deleted, and the page reloads and downloads it again. Your changes on the data disk are kept.",
        ok: "Delete and download",
    },
    storage: {
        title: "Clean storage?",
        text: "The data disk is deleted: everything you changed in the system (files, installed packages, settings) is lost, and it starts again from new. The page reloads.",
        ok: "Delete my changes",
    },
};

(() => {
    const button = document.getElementById("menu-button");
    const menu = document.getElementById("menu");
    const dialog = document.getElementById("confirm");
    const open = (on) => {
        menu.hidden = !on;
        button.setAttribute("aria-expanded", String(on));
        if (on) {
            sizes();
            (menu.querySelector("[role=menuitemradio][aria-checked=true]") ??
                menu.querySelector("[role^=menuitem]")).focus();
        }
    };
    button.addEventListener("click", () => open(menu.hidden));
    document.addEventListener("pointerdown", (e) => {
        if (!menu.hidden && !e.target.closest(".menu")) open(false);
    });
    menu.addEventListener("keydown", (e) => {
        const items = [...menu.querySelectorAll("[role^=menuitem]")].filter((b) => b.offsetParent);
        const i = items.indexOf(document.activeElement);
        if (e.key === "Escape") { open(false); button.focus(); }
        else if (e.key === "ArrowDown") items[(i + 1) % items.length].focus();
        else if (e.key === "ArrowUp") items[(i + items.length - 1) % items.length].focus();
        else return;
        e.preventDefault();
    });
    // the layout: the one in use checked
    const radios = [...menu.querySelectorAll("[data-layout]")];
    const checked = () => {
        for (const r of radios) r.setAttribute("aria-checked", String(r.dataset.layout === tabs.layout));
    };
    checked();
    if (!size) menu.querySelector(".menu-layout").hidden = true;   // no display: the console only
    for (const r of radios) {
        r.addEventListener("click", () => {
            tabs.layout = r.dataset.layout;
            checked();
            open(false);
            button.focus();
        });
    }
    for (const item of menu.querySelectorAll("[data-clean]")) {
        item.addEventListener("click", async () => {
            const what = item.dataset.clean;
            open(false);
            const c = CLEAN[what];
            dialog.querySelector("h2").textContent = c.title;
            dialog.querySelector("p").textContent = c.text;
            dialog.querySelector(".primary").textContent = c.ok;
            dialog.returnValue = "";
            dialog.showModal();
            dialog.querySelector("[value=cancel]").focus();
            await new Promise((r) => dialog.addEventListener("close", r, { once: true }));
            if (dialog.returnValue !== "ok") return;
            if (what === "base" && fb.vm) {
                say("Saving the data disk ...");
                await fb.vm.sync?.({ timeout: 5000 }).catch(() => {});
            }
            sessionStorage.setItem(CLEAN_KEY, what);
            location.reload();
        });
    }
    // what each one holds, for the menu
    async function sizes () {
        const show = (k, n) => { menu.querySelector(`[data-size=${k}]`).textContent = n ? bytes(n) : ""; };
        try {
            const res = typeof caches !== "undefined" &&
                await (await caches.open(DISTRO_CACHE)).match(here(config?.distro ?? "").href);
            show("base", res ? Number((await res.blob()).size) : 0);
        } catch { show("base", 0); }
        try {
            const info = config && await dataDiskInfo({ name: config.name, backend: "opfs", bytes: true });
            show("storage", info?.exists ? info.bytes : 0);
        } catch { show("storage", 0); }
    }
})();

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
    config = cfg;

    // a clean-up asked for in the menu, before anything opens the disks
    await cleanPending(cfg.name);

    // every file it boots must be there (and the image readable in ranges)
    say("Checking the files ...");
    const missing = [];
    const heads = {};
    // the CPUs: ?cpus=N, else half of this machine's; more than one needs
    // the SMP kernel (kernelSmp) and a cross-origin isolated page
    const cpus = Math.min(16, Math.max(1, Number(params.get("cpus")) ||
        Math.floor((navigator.hardwareConcurrency || 2) / 2)));
    const smp = cpus > 1 && !!cfg.kernelSmp;
    if (cpus > 1 && !cfg.kernelSmp) console.warn(`deimos-web.json has no kernelSmp: one CPU instead of ${cpus}`);
    if (smp && !crossOriginIsolated) console.warn("the page is not cross-origin isolated: the kernel gets one CPU (serve it with COOP and COEP, as serve.mjs does)");
    const kernelFile = smp ? cfg.kernelSmp : cfg.kernel;
    for (const k of [smp ? "kernelSmp" : "kernel", "initrd", "distro", "datadisk"]) {
        const r = await fetch(here(cfg[k]), { method: "HEAD", cache: "no-store" }).catch(() => null);
        heads[k] = r;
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

    // the distro image, while the data disk opens; the boot waits for it
    const distroReady = prepareDistro(here(cfg.distro).href, heads.distro);
    distroReady.catch(() => {});   // reported where it is awaited

    // the data disk: OPFS "kwdisk/<name>-v1", its own, not unkernel's page's;
    // a spec the kernel's worker opens (an OPFS disk runs only there: its
    // synchronous file handles); whether it is kept is known once the
    // kernel started: vm.disks, below
    const info = { disk: "", net: "" };
    const disks = [];
    if (params.get("data") !== "0") {
        say("Getting the data disk ...");
        loader.step("disk", "active", "template");
        leds.disk.set("wait", "opening");
        const template = new Uint8Array(await (await fetch(here(cfg.datadisk))).arrayBuffer());
        disks.push({ kind: "data", template, name: cfg.name, backend: "opfs" });
        loader.step("disk", "done", "ready");
    } else {
        info.disk = "no data disk (?data=0): changes are lost on reload";
        leds.disk.set("wait", "memory", info.disk);
        loader.step("disk", "skip", "off");
    }

    const distro = await distroReady;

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
    // the guest's connection to it, from the worker's log (wispBackend's lines)
    const log = (m) => {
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

    say(`Booting with ${cpus} CPU${cpus > 1 ? "s" : ""} ...`);
    leds.kernel.set("wait", "booting");
    const vm = await createKernel({
        worker: true,
        cpus: smp ? cpus : 1,
        kernel: here(kernelFile),
        initrd: here(cfg.initrd),
        cmdline: params.get("append") ?? cfg.cmdline,
        distro,
        disks,
        net: wisp ? { kind: "net", backend: { kind: "wisp", servers: wisp } } : undefined,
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
        onDiskError: (index, e) => {
            console.error(e);
            leds.disk.set("error", "error", `the data disk failed: ${e?.message ?? e}`);
        },
        log,
    });

    fb.vm = vm;
    // once the worker started: the data disk as it opened it (kept, or in
    // memory and why), and the CPUs it got
    vm.started.then(() => {
        const data = vm.disks.find((d) => d.kind === "data");
        if (data?.notice) {
            console.warn(data.notice);
            info.disk = `data disk ${data.notice}: changes are lost on reload`;
            leds.disk.set("wait", "memory", info.disk);
        } else if (data) {
            info.disk = `data disk saved in this browser (OPFS kwdisk/${cfg.name}-v1)`;
            leds.disk.set("ok", "saved", info.disk);
        }
        const st = vm.stats();
        if (st.cpus < cpus) console.warn(`${st.cpus} CPU${st.cpus > 1 ? "s" : ""} of ${cpus} asked for${st.cpuLimit ? `: ${st.cpuLimit}` : ""}`);
    }, () => {});
    say(running);
    watch(vm, info);
    // a kernel that is quiet on the console still gets the page
    setTimeout(() => loader.done(), 5000);
    term.onData((d) => vm.write(d));
    if (size) {
        showFrames(vm);
        forwardInput(vm);
    }
    // flush the data disk when the page goes away
    // (not when the data disk is deleted on the way out: nothing to keep)
    addEventListener("pagehide", () => { if (sessionStorage.getItem(CLEAN_KEY) !== "storage") vm.sync?.(); });

    const r = await vm.exited;
    // a reboot (an orderly restart: an OTA update ends with one) boots
    // again: this page loads afresh, once the data disk has its last writes
    if (r.kind === "halt" && r.code === 2) {
        leds.kernel.set("wait", "rebooting");
        say("Rebooting ...");
        await vm.sync?.({ timeout: 5000 }).catch(() => {});
        location.reload();
        return;
    }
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
