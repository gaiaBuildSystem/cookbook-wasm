# Cookbook Wasm

<p align="center">
    <img
        src=".assets/cover.png"
        alt="Cookbook Wasm Logo"
        width="400" />
</p>

Recipes to build DeimOS for WebAssembly with the Gaia project. The kernel
is Linux with `arch/wasm` from [unkernel](https://github.com/pithings/unkernel),
compiled to a single wasm module that runs in Node 24 or a browser with
JSPI. User space is unmodified aarch64 Linux, run by kwemu, a software CPU
linked into the kernel, so the machine's `arch` is `linux/arm64` and the
rootfs is DeimOS's arm64 Debian.

## Supported Machines

| Target                         | Gaia Machine Name |
|--------------------------------|-------------------|
| WebAssembly (Node 24, browser) | wasm              |

## Prerequisites

- [Gaia Core](https://github.com/gaiaBuildSystem/gaia), cloned next to this
  repository, with its dependencies installed (`./gaia/scripts/deps`).

Everything is built in the `docker.io/pergamos/bsp-builder` image: clang/lld
22, Zig 0.16, Node 24, and the Wasm kernel's toolchain in `/opt/unkernel`
(the `fake-llvm` Kbuild wrapper and `wasm-ld` with unkernel's LLVM patches:
stock `wasm-ld` has no linker scripts) and Binaryen's `wasm-opt`.

## Build

From the folder where Gaia and this cookbook are cloned:

```sh
./gaia/bitcook \
    --buildPath /home/$USER/workdir \
    --distro ./cookbook-wasm/distro-ref-wasm.json \
    --noCache \
    --installHostDeps
```

The outputs are in `build-DeimOS-Reference/tmp/wasm/deploy/`:

| File                                     | What it is                                                     |
|------------------------------------------|----------------------------------------------------------------|
| `vmlinux32.wasm`                         | the kernel, its memory lowered to 32 bits (runs on every engine) |
| `vmlinux.wasm`                           | the kernel, wasm64                                             |
| `initramfs.cpio.gz`                      | the initramfs: Gaia's `initramfs-busybox` with this cookbook's steps and unkernel's kw layer |
| `DeimOS-Reference-wasm-0-4-0.erofs`      | DeimOS: the root file system, read-only erofs labelled `kwroot` |
| `kwdata.kwsparse.gz`                     | the data disk template (empty ext4 labelled `kwdata`)          |
| `vmlinux-smp.wasm`, `vmlinux32-smp.wasm` | the SMP kernel (`UNKERNEL_SMP`, on by default)                 |
| `web-assets/`                            | the web page that boots DeimOS in a browser, with everything it loads (below) |
| `DeimOS-Reference-wasm-0-4-0.img`        | the disk image Gaia builds the rootfs in; not used to boot     |

Boot DeimOS with unkernel's CLI, from an unkernel checkout (Node 24.20 or
later):

```sh
D=/home/$USER/workdir/build-DeimOS-Reference/tmp/wasm/deploy
node js/cli.ts --kernel $D/vmlinux32.wasm --initrd $D/initramfs.cpio.gz \
    --distro $D/DeimOS-Reference-wasm-0-4-0.erofs
```

The command line is then `console=hvc0 rdinit=/init` (`--append` replaces
it). `--data disk.img --data-template $D/kwdata.kwsparse.gz` keeps the
root's changes between boots on a data disk (made from the template when
`disk.img` does not exist); without it they stay in memory. The SMP kernel:
`--kernel $D/vmlinux32-smp.wasm --cpus N`.

### In a browser

`deploy/web-assets/` is a web page that boots DeimOS (the `deimos-web`
recipe), with everything it loads: serve it with a server that answers
HTTP Range requests and open it in Chrome or Edge (JSPI). The folder
stands on its own, so it can be copied to any web server:

```sh
node /home/$USER/workdir/build-DeimOS-Reference/tmp/wasm/deploy/web-assets/serve.mjs 8080
# Node 18 or later, no packages; --lan for other machines
```

For other machines, serve HTTPS: `--cert=FILE --key=FILE` (PEM, e.g.
Let's Encrypt's `fullchain.pem` and `privkey.pem`). Only a secure page
(HTTPS, or `localhost`) gets shared memory and OPFS, so over plain HTTP the
kernel runs on one CPU and the data disk only in memory. `kill -HUP` the
server after a renewal: it reads the two files again without a restart.
Put the TLS in `serve.mjs` itself, not in a reverse proxy (see the aqui
notes below).

then http://localhost:8080/. The page boots the same separate files as the
CLI (`vmlinux32-smp.wasm`, or `vmlinux32.wasm` for one CPU,
`initramfs.cpio.gz`, the `.erofs` image) with unkernel's browser SDK, and
keeps the data disk in the browser's IndexedDB (`kwdisk:deimos-v1`), made
from `kwdata.kwsparse.gz` on first use. The kernel runs in a worker (the
SDK's worker mode), with half of the machine's CPUs (at most 16), each in a
thread of its own; that needs the page cross-origin isolated, which
`serve.mjs` makes (COOP and COEP headers; another server must send them
too, else the kernel gets one CPU).
The framebuffer (`/dev/fb0`) is the canvas at the top, the console (the
login shell) the terminal at the bottom. The canvas stays black until a
guest program draws on it (the kernel has no framebuffer console) and keeps
the last picture after the program closes the device, also of one that
draws once and exits (`ffmpeg -f fbdev`). Click it to give the guest the
keyboard and the pointer (`/dev/input/*`, while a guest program has them
open): the absolute pointer where a program opened it (X, libinput), else
the relative mouse; a finger is a touchscreen on the first and a touchpad
(drag to move, tap to click) on the second. No on-screen keyboard.

On a first visit the two cards are side by side, Serial (the console)
taking 80% of the width: the boot's messages and the splash on the
display are both in view. The menu changes that (below).

While it loads, a loading screen with Gaia's logo lists the steps: the
file check, the root file system's download, the data disk, the kernel's
and the initramfs's downloads (with progress bars), booting the kernel,
and its start. The root file system (the `.erofs` image) is downloaded
whole before the first boot and kept in the browser (the Cache API,
`deimos-distro-v1`, next to the data disk's IndexedDB), so the next boots
read it from there with no download, and the guest never waits on the
network for its files. A new image on the server (another ETag or size)
replaces the one kept on the next load. Where the Cache API is missing
(plain http other than `localhost`) or cannot keep it, each boot
downloads the image into memory instead; if that fails too, or with
`?lazy=1`, the guest reads it in ranges as it needs them. It fades out
when the kernel first prints on the console, and on a failure it stays,
with the failed step in red and the reason below it.

The header's lights show the state of each part; hover one for details:

| Light   | Green | Amber | Red | Flashes |
|---------|-------|-------|-----|---------|
| Kernel  | running (uptime) | loading, booting | the browser cannot run it, files missing, boot failed | |
| Network | the Wisp server answers | checking, reconnecting | no server | packets received, sent |
| Disk    | the data disk is saved in this browser | changes stay in memory (`?data=0`, or a disk that cannot be saved) | a disk error | block reads, writes |
| Display | a program is drawing (its mode) | | | |

A gray light is off: no network (`?wisp=0`), no display, or nothing
drawing.

The menu at the right of the header (`⋯`) chooses the layout, kept in the
browser for the next loads:

- **Automatic**: the display above the console, as large as the window
  allows (the console keeps at least about 9 lines), up to its full size;
  where that would show it less than 1024 pixels wide (its full size if
  it is narrower), tabs instead. Checked again when the window or the
  framebuffer's mode changes.
- **Tabs**: Display and Serial one at a time over the whole page (Serial
  first).
- **Split horizontal** (the first visit's): Display and Serial side by
  side, centred.
- **Split vertical**: Display above Serial, centred, never tabs.

In a split, the gap between the two cards is a divider: drag it (or focus
it and use the arrow keys) to share the space between Display and Serial,
and double-click it to go back to the default (Serial 80% of the width
side by side, the layout's own sizes otherwise). The share is
kept in the browser, one for each orientation; in **Automatic** it does
not decide between split and tabs, the layout's own sizes do.

It also cleans what the page keeps in the browser, each after a
confirmation, then reloads:

- **Clean base disk** deletes the saved root file system (the Cache API
  copy), which the reload downloads again. The data disk is synced first,
  so the user's changes stay.
- **Clean storage** deletes the data disk (`kwdisk:deimos-v1`), which the
  reload makes again from its template: every change the user made (the
  root's overlay, home, installed packages) is gone.

Each runs at the start of the reload, before anything opens the disks.
Close other tabs of the page first: one still running keeps using the
disk it had open.

A browser has no sockets, so the guest's network is a Wisp server
(unkernel's `wispBackend`): `serve.mjs` is one, at `/wisp/`, and opens the
guest's TCP connections and UDP flows from the machine it runs on. It is a
proxy for whoever reaches it, so it answers this machine only; `--lan`
answers others too. No ICMP (no `ping`), and names resolve on the server.

With `--lan` the guests reach the internet only. Wisp connections to the
server itself (loopback and its own addresses), private networks (RFC 1918,
CGNAT, IPv6 ULA), link-local (169.254.0.0/16, where a cloud's metadata
service hands out the machine's credentials), multicast and TCP port 25
are refused (Wisp close reason 0x48). Names are checked as they resolve,
and the connection goes to the address that was checked. `--allow-private`
lifts this, for a LAN of your own; without `--lan` nothing is refused.

Also with `--lan`, per client address: at most `--tabs` WebSockets
(default 4; another gets HTTP 429), 64 streams on each (another is closed
with 0x49), and `--rate` KiB/s each way on the connections out (default
1024, `0` no limit; a guest that sends past its Wisp credit is closed with
0x49). Connections into a guest (`ssh`, deploys) are not limited. Always, a
WebSocket from a page of another site is refused (its `Origin` isn't this
server's), so no site can use its visitors' browsers to reach this
server's network. A client that isn't a browser sends no `Origin` and is
let in: anyone can still use `/wisp/` to reach the internet, within the
limits.

Nothing can connect to a browser tab, and unkernel drops broadcasts, so
the guest's aqui beacon and sshd go through `serve.mjs` too. It answers
the name `aqui.internal` itself:

- The aqui beacon goes to it: the image sets
  `AQUI_TARGET=aqui.internal` in a drop-in.
- `kw-reach.service` keeps a connection open to it. `serve.mjs` then
  listens on a port from `--ports` (default `2200-2299`) for that guest,
  and joins each connection made to that port to the guest's sshd.
- `GET /aqui` lists the running guests as
  `[{"hostname", "model", "host", "port", "seen"}]`, and
  `ssh -p PORT USER@HOST` reaches one.

Those ports listen on the server's own machine only, unless you pass
`--lan`. On a cloud server (EC2) run it with `--lan` and open the HTTP
port and the `--ports` range in the security group.

A tab is reachable only from the address its page connected from: its
browser's public address, usually the whole LAN behind its NAT, as aqui
works on a board. A connection to the tab's port from any other address
is refused, and that address's `GET /aqui` doesn't list the tab. Some
limits:

- Everyone behind the same NAT shares that address (an office, a café,
  carrier-grade NAT), and can reach the tab's sshd. Don't keep the image
  user's default password.
- If the browser reached the server over IPv6 and `ssh` uses IPv4 (or the
  other way round), the addresses differ, so connect over the same
  protocol.
- `serve.mjs` must take the connections itself. Behind a reverse proxy
  every page would have the proxy's address, so nothing would be
  reachable.

Parameters: `?display=WxH` the display's size (default 1280x720, `0`
none), `?gpu=0` no virtio-gpu (`/dev/dri/card0`, 2D KMS, on by default with
a display; its picture replaces the framebuffer's while a program has set a
mode), `?gl=1` its 3D side (guest OpenGL through virgl on the browser's
WebGL2), `?wisp=URL` another Wisp server (`0`: no network), `?data=0` no data
disk, `?append=...` another command line, `?mem=MiB`, `?cpus=N` the
guest's CPUs, `?lazy=1` the root file system read in ranges instead of
fetched before the boot.

## How it works

The recipes, in build order (`buildDependencies`):

### kwemu: `recipes-wasm/kwemu`

kwemu is the aarch64 CPU the kernel links in, from unkernel.

- `fetch.xsh` clones unkernel at the recipe's `ref` to `tmp/wasm/unkernel`.
  That ref must be the unkernel commit the kernel's patches came from: the
  kernel and kwemu share an ABI (`kw_emu.h`); `linux-wasm` refuses to build
  when the two copies differ. `unkernel-guest` builds from the same
  checkout.
- `build.xsh` runs `zig build` (with the JIT tier) into
  `tmp/wasm/kwemu/up/lib/libkwemu.a`, and with `UNKERNEL_SMP=true` also the
  SMP kernel's (wasm atomics) into `tmp/wasm/kwemu/smp/`.

### Kernel: `recipes-kernel/linux-wasm`

Replaces Gaia Core's `linux` recipe, which the distro excludes
(`recipes-kernel/linux/`): the Wasm kernel shares none of its steps.

- `ref` pins a commit of the `wasm` branch of
  [gaiaBuildSystem/linux](https://github.com/gaiaBuildSystem/linux): Linux
  7.3.8 with unkernel's patch series (`kernel/patches/linux`) applied.
- `fetch.xsh` checks it out at `tmp/wasm/linux`, a worktree of the clone in
  `.common-fetch` that Gaia Core's kernel recipe shares too.
- `build.xsh` writes `wasm/wasm_defconfig.template` as
  `arch/wasm/configs/wasm_defconfig` and runs, out of tree in
  `tmp/wasm/linux-build/up`,
  `make ARCH=wasm LLVM=/opt/unkernel/fake-llvm/ REAL_LLVM=/opt/unkernel/toolchain/bin/ KWEMU=libkwemu.a`
  (`wasm_defconfig`, then `vmlinux`), checks that `.config` has every option
  the defconfig sets (Kconfig drops one whose dependencies are not met
  without a word), and lowers `vmlinux` to `vmlinux32.wasm` with
  `wasm-opt`. With `UNKERNEL_SMP=true` it builds the SMP kernel too
  (`wasm_defconfig` plus the tree's `kw_smp.config`) in `linux-build/smp`.
- `deploy.xsh` copies the kernels to the deploy folder.

`wasm/wasm_defconfig.template` is the whole kernel configuration (a copy
of unkernel's `kw_defconfig` plus `CONFIG_LOCALVERSION`); compare it with
the tree's `kw_defconfig` when bumping the kernel.

`UNKERNEL_SMP` (default `true`, set in `kwemu.json`; or in the shell with
`--overrideEnv`) builds the SMP kernel too in `kwemu` and `linux-wasm`,
which the page boots for more than one CPU (`kernelSmp` in
`deimos-web.json`); `false` builds the single-CPU kernel only, and the page
runs on one CPU.

### unkernel's guest side and the distro image: `recipes-wasm/unkernel-guest`

- `build.xsh` builds, in `tmp/wasm/unkernel-build`, unkernel's base
  (`guest/build.sh base`: its static busybox and the kw layer, the guest
  tools and runtime that the initramfs takes) and the data disk template
  (`kernel/build.sh datadisk`). Neither builds nor bundles a kernel.
  `deploy-datadisk.xsh` copies the template to the deploy folder.
- `deploy.xsh` makes the rootfs boot under unkernel with systemd as PID 1
  (Gaia Core's `systemd` recipe). What unkernel's own `kw-init` does on its
  Debian image becomes units, from `files/`:
  - `kw-rc.service`: the kw layer's early boot (`/usr/lib/kw/rc`).
  - `kw-net.service`: DHCP on `eth0` with busybox `udhcpc`, before
    `network-online.target`. NetworkManager leaves `eth0` and
    `resolv.conf` alone (`conf.d/90-kw.conf`), and udev keeps the name
    `eth0`.
  - `kw-tty.service`: `kwtty serve`, the host's sessions and the SDK's
    `exec()`.
  - `kw-welcome.service`: the welcome line, with the initramfs's
    safe-mode and update messages (`/usr/libexec/kw-welcome`, this
    recipe's, in place of the kw layer's, whose line names unkernel).
  - `kw-console.service`: the console (`hvc0`) logged in as the user
    through `agetty --autologin`, which gives a logind session.
    `serial-getty@hvc0` is masked: it waits for `dev-hvc0.device`.
  - `system-shutdown/kw-data-stop`: leaves `/data` clean before the
    final `reboot(2)`.
  - `binfmt.d/kw-x86.conf`: x86_64 and i386 binaries through box64.

  `systemd-timesyncd` and `systemd-time-wait-sync` are masked, because the
  guest's clock is the host's. `deploy.xsh` also gives the user
  passwordless `sudo` and the `audio`, `video` and `input` groups.
- `erofs.xsh` (bundle step) writes `/usr/lib/kw-distro` (`deimos`, from
  `GAIA_DISTRO`, or `UNKERNEL_DISTRO_NAME`) and `/usr/lib/kw-image` (an id
  per build), and makes the erofs image (`UNKERNEL_EROFS_OPTS`, default
  `-zzstd,level=15 -C131072 -Efragments`, unkernel's own: lz4 needs a
  contiguous buffer as large as an extent in this kernel, which a busy
  guest cannot always get) from what `UNKERNEL_EROFS_SOURCE` names: `rootfs`
  (the default) or `ota`, the root partition of an OTA distro's OTA disk
  image, the OSTree sysroot (cookbook-phobos's `ostree` recipe makes it in
  its bundle step, before this one, and leaves it mounted at
  `tmp/MACHINE/mnt/root-ota`); then the two files are at the sysroot's
  top.

### Initramfs: `recipes-init/initramfs-busybox`

Overrides Gaia Core's `initramfs-busybox` (`merge: true`) without
replacing its `/init`. Core's `init.sh.template` runs as on every other
machine: the essential mounts, the kernel command line as variables
(`kw.root=base` is `$kw_root`), `shell` for a debug shell, each executable
in `/scripts` as a process of its own, then `exec switch_root /mnt/root
/sbin/init`. This recipe only supplies the steps, and its `90-root.sh`
takes the place of core's (an ext4 root by `LABEL=`):

- `10-kw-sysctl.sh`: ASLR off (`kw.aslr=1`: on), and swap on zram
  (`kw.zram=`).
- `20-kw-data.sh`: the data disk (`LABEL=kwdata`) at `/data`, and a swap
  file (`kw.swapfile=`).
- `30-kw-distro.sh`: the distro image (`LABEL=kwroot`) at `/kw/distro`.
- `40-kw-overlay.sh`: the root at `/mnt/root`, an overlay of the kw layer
  and the image, with its changes in `/data/distros/NAME` or in memory, and
  safe mode. Without a distro (or `kw.root=base`), the root is the base
  shell instead: busybox init with `files/base/`.
- `90-root.sh`: moves into the root what must outlive `switch_root`, which
  deletes the initramfs's files: `/dev`, `/proc`, `/sys`, `/run` (with
  `/run/kw-base`, the boot's state), `/data`, and `/kw/lower` as
  `/run/kw-lower`. That's a read-only tmpfs holding unkernel's busybox,
  which the kw layer's scripts run as `/run/kw-lower/bin/busybox`, and the
  kw layer itself, a lower layer of the root.

The steps share state through `/run/kw-boot.env` and their functions
through `lib/boot.sh` (`/kw/lib/boot.sh`).

Another recipe can change how the root is put together: `boot.sh` sources
each `/kw/lib/root.d/*.sh` last, which may redefine `overlay LOWER UPPER
WORK` (mount the root at `/mnt/root` from the image's mount and the upper
layer; `overlay_plain` is the kw layer on top of the image), `unroot`
(undo it) and `preswitch` (what else the root needs, from `90-root.sh`
before the switch). cookbook-phobos's `ostree` recipe adds one for an
OSTree sysroot image: the deployment that OSTree's `uEnv.txt` names
becomes the root, as u-boot and `ostree-prepare-root` do on a device.

`kw.xsh` (`afterDeployInitramfsRecipes`, after every recipe's
`initramfsRecipes`) installs the steps, `boot.sh`, the base shell's root
(`/kw/base`, `{{MACHINE}}` replaced), the kw layer (`/kw/layer`),
`/dev/console` and `/dev/null`. It replaces core's busybox (Debian's)
with unkernel's, its applets as relative links. Other recipes' steps and
programs (`drm-splash`'s `10-splash.sh`, `drmi`) stay. It leaves out the
`clear` link: core's `/init` makes it, and core's `trap on_error ERR`
would stop the boot in a debug shell if that `ln` failed.

The header of `90-root.sh` lists what unkernel's kw layer needs from the
initramfs; keep those when changing it.

### Web page: `recipes-wasm/deimos-web`

- `fetch.xsh` downloads, checked against their pinned SHA-256
  (`customData.downloads`): unkernel's npm package of the release built
  from the kernel's unkernel commit (its browser SDK; the kernel's host
  imports are the SDK's, so bump it with `kwemu`'s ref), and xterm.js with
  its fit add-on.
- `deploy.xsh` (after the bundle step) puts in `deploy/web-assets/` the
  page (`files/`: `index.html`, `deimos-web.js`, `deimos-web.css`,
  `serve.mjs`), `deimos-web.json` (the files it boots, the command line,
  the data disk's name), the SDK's `web.mjs` and its chunks in
  `web/unkernel/`, xterm.js in `web/xterm/`, and the files it boots
  (`vmlinux32.wasm`, `initramfs.cpio.gz`, the `.erofs` image,
  `kwdata.kwsparse.gz`): hard links to the deploy folder's, copies where
  the file system has none.

When the guest reboots (an orderly restart, as an OTA update ends), the
page syncs the data disk and loads again, which boots again.

### What changes from the other machines

- `distro-ref-wasm.json` leaves out the bootloaders (`recipes-bsp`), Gaia
  Core's `linux` (`linux-wasm` instead), `initramfs-php`, firmware, `fstab` (the overlay root is set up by the
  initramfs), `resize-helper`, `simple-splash` (`fbi -T 1` needs a VT, and
  the kernel has none; the other machines leave it out too) and `neofetch`
  (fastfetch links its name to itself, as on the other machines).
  `drm-splash` stays: its `drmi` draws through virtio-gpu's KMS
  (`/dev/dri/card0`, a dumb buffer), which the page shows like the
  framebuffer, from the initramfs until `drm-splash.service` stops it.
  Without a GPU (`?gpu=0`, the CLI without one) it finds no card and
  draws nothing.
- `recipes-common/userlogin` names the user `user`: unkernel's console and
  its SDK's `exec()` run as the account `user` (`kw.user=NAME` on the
  kernel command line picks another, the CLI's `--user`).

## License

This project is licensed under the MIT License. See the `LICENSE` file for
more details. The initramfs's `/init`, its scripts and the base shell's
files are GPL-2.0-or-later, based on unkernel's.
