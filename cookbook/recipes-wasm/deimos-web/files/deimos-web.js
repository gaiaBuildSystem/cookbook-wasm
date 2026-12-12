// Copyright (c) 2026 MicroHobby
// SPDX-License-Identifier: MIT

// Boot the distro in this page with unkernel's browser SDK: the kernel,
// the initramfs and the distro image as separate files next to this page
// (deimos-web.json names them), and the persistent data disk in this
// browser's IndexedDB, made from the data disk template on first use.
//
// The framebuffer (kwfb, /dev/fb0) is the canvas at the top: black until a
// guest program draws on it (the kernel has no framebuffer console). Click
// it to give the guest the keyboard and the mouse (kwinput: /dev/input/*,
// while a guest program has them open). The console (hvc0, the login
// shell) is the terminal at the bottom.
//
// URL parameters:
//   ?display=WxH      the framebuffer's size (default 1024x768); 0: none
//   ?wisp=wss://...   a Wisp server for the guest's network (default: none)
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
        note.hidden = !!f;
        requestAnimationFrame(draw);
    };
    requestAnimationFrame(draw);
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
    canvas.addEventListener("pointermove", (e) => {
        if (ev.tabletOpen) {
            const r = canvas.getBoundingClientRect();
            ev.moveTo((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
        } else if (ev.mouseOpen) {
            ev.move(e.movementX, e.movementY);
        }
    });
    const button = (e, down) => {
        const b = domButtonToLinux(e.button);
        if (b === undefined) return;
        if (down) canvas.focus();
        if (ev.tabletOpen) ev.tabletButton(b, down);
        else ev.button(b, down);
    };
    canvas.addEventListener("pointerdown", (e) => button(e, true));
    canvas.addEventListener("pointerup", (e) => button(e, false));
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

    const cfg = await (await fetch(here("deimos-web.json"))).json();

    // the data disk: IndexedDB "kwdisk:<name>-v1", its own, not unkernel's page's
    const disks = [];
    if (params.get("data") !== "0") {
        say("Opening the data disk ...");
        const template = new Uint8Array(await (await fetch(here(cfg.datadisk))).arrayBuffer());
        const data = await openDataDisk({ template, name: cfg.name, log: (m) => console.log(m) });
        if (data.notice) console.warn(data.notice);
        disks.push(data);
    }

    const wisp = params.get("wisp");
    const mem = Number(params.get("mem")) || undefined;
    const running = wisp ? "Running" : "Running, without network (?wisp=wss://... adds one)";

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
        onDisplay: (mode) => say(mode ? `${running}; display ${mode.width}x${mode.height}` : running),
        consoleSize: { cols: term.cols, rows: term.rows },
        onOutput: (bytes) => term.write(bytes),
        onProgress: (p) => say(`Booting: ${p.stage} ...`),
        log: (m) => console.log(m),
    });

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
