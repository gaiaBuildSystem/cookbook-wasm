# Cookbook Wasm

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
| `initramfs.cpio.gz`                      | the initramfs: Gaia's `initramfs-busybox` with this cookbook's `/init` and unkernel's kw layer |
| `DeimOS-Reference-wasm-0-4-0.erofs`      | DeimOS: the root file system, read-only erofs labelled `kwroot` |
| `kwdata.kwsparse.gz`                     | the data disk template (empty ext4 labelled `kwdata`)          |
| `vmlinux-smp.wasm`, `vmlinux32-smp.wasm` | the SMP kernel, with `UNKERNEL_SMP=true`                       |
| `index.html`, `deimos-web.*`, `web/`, `serve.mjs` | the web page that boots DeimOS in a browser (below)   |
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

The deploy folder is also a web page (the `deimos-web` recipe): serve it
with a server that answers HTTP Range requests and open it in Chrome or
Edge (JSPI):

```sh
cd /home/$USER/workdir/build-DeimOS-Reference/tmp/wasm/deploy
node serve.mjs 8080          # Node 18 or later, no packages
```

then http://localhost:8080/. The page boots the same separate files as the
CLI (`vmlinux32.wasm`, `initramfs.cpio.gz`, the `.erofs` image) with
unkernel's browser SDK, and keeps the data disk in the browser's IndexedDB
(`kwdisk:deimos-v1`), made from `kwdata.kwsparse.gz` on first use.
The framebuffer (`/dev/fb0`) is the canvas at the top, the console (the
login shell) the terminal at the bottom. The canvas stays black until a
guest program draws on it (the kernel has no framebuffer console); click it
to give the guest the keyboard and mouse (`/dev/input/*`). Parameters:
`?display=WxH` the framebuffer's size (default 1024x768, `0` none),
`?wisp=wss://...` a Wisp server for the network (none by default: a
browser has no host sockets), `?data=0` no data disk, `?append=...`
another command line, `?mem=MiB`.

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

`UNKERNEL_SMP` (default `false`, set in `kwemu.json`; or in the shell with
`--overrideEnv`) turns the SMP kernel on in `kwemu` and `linux-wasm`.

### unkernel's guest side and the distro image: `recipes-wasm/unkernel-guest`

- `build.xsh` builds, in `tmp/wasm/unkernel-build`, unkernel's base
  (`guest/build.sh base`: its static busybox and the kw layer, the guest
  tools and runtime that the initramfs takes) and the data disk template
  (`kernel/build.sh datadisk`). Neither builds nor bundles a kernel.
  `deploy-datadisk.xsh` copies the template to the deploy folder.
- `deploy.xsh` installs unkernel's `kw-init` in the rootfs as PID 1 (from
  the unkernel checkout, as unkernel's Debian image has it): the kw layer's
  early boot, DHCP network, a login shell on the console (`hvc0`) and
  `kwtty serve` for the host's sessions; `poweroff`, `halt` and `reboot`
  signal it. systemd does not come up as PID 1 under unkernel, so it is
  installed only as far as other packages pull it in, and no services
  start at boot. It also gives the user passwordless `sudo` and the
  `audio`, `video` and `input` groups.
- `erofs.xsh` (bundle step) writes `/usr/lib/kw-distro` (`deimos`, from
  `GAIA_DISTRO`, or `UNKERNEL_DISTRO_NAME`) and `/usr/lib/kw-image` (an id
  per build), and makes the erofs image from the rootfs
  (`UNKERNEL_EROFS_OPTS`, default `-zlz4hc -C131072`).

### Initramfs: `recipes-init/initramfs-busybox`

Overrides Gaia Core's `initramfs-busybox` (`merge: true`): core's
`deploy.ts` still builds the tree (`/init` from the highest priority
`init.sh.template`, which is this recipe's; busybox; `/scripts`) and Gaia
Core packs it into `initramfs.cpio.gz` (`useInitramfs`). Core's own init
mounts an ext4 root and `switch_root`s into systemd; under unkernel the
root is an overlay of the erofs image and the kw layer, which lives in the
initramfs (`switch_root` would empty it).

- `init.sh.template` is `/init`: the essential mounts, the kernel command
  line (`shell` gives a debug shell first), then the steps in `/scripts`,
  sourced in order in the same shell, then the pivot into the root and the
  distro's init (`kw-init`, else `/sbin/init`). Without a distro to boot it
  starts the base shell (busybox init with `files/etc/inittab`).
- `scripts/`: `10-kw-sysctl.sh` ASLR off (`kw.aslr=1`: on) and swap on zram
  (`kw.zram=`); `20-kw-data.sh` the data disk at `/data` and a swap file
  (`kw.swapfile=`); `30-kw-distro.sh` the distro image at `/kw/distro`;
  `40-kw-overlay.sh` the overlay root at `/mnt`, its changes in
  `/data/distros/NAME` or in memory, with safe mode.
- `files/` has the base shell's `/etc/inittab`, `/etc/profile` and
  `/kw/lib/sysinit`.
- `kw.xsh` (`afterDeployInitramfsRecipes`, after core's `deploy.ts`) puts
  `scripts/` in `/scripts` instead of core's `90-root.sh`, adds the base
  shell (`{{MACHINE}}` replaced), `/kw/layer` and `/dev/console` and
  `/dev/null`, and replaces core's busybox (Debian's) with unkernel's and
  its applets as relative links: the kw layer runs them as
  `/run/kw-lower/bin/*` after the pivot, where links to `/bin/busybox`
  would point into the distro.

The header of `init.sh.template` lists what unkernel's kw layer needs from
the init (`/kw/layer`, `/run/kw-lower`, `/run/kw-base`, the message files,
the state under `/data/distros`); keep those when changing it.

### Web page: `recipes-wasm/deimos-web`

- `fetch.xsh` downloads, checked against their pinned SHA-256
  (`customData.downloads`): unkernel's npm package of the release built
  from the kernel's unkernel commit (its browser SDK; the kernel's host
  imports are the SDK's, so bump it with `kwemu`'s ref), and xterm.js with
  its fit add-on.
- `deploy.xsh` (after the bundle step) puts in the deploy folder the page
  (`files/`: `index.html`, `deimos-web.js`, `deimos-web.css`, `serve.mjs`),
  `deimos-web.json` (the files it boots, the command line, the data disk's
  name), the SDK's `web.mjs` and its chunks in `web/unkernel/`, and xterm.js
  in `web/xterm/`.

### What changes from the other machines

- `distro-ref-wasm.json` leaves out the bootloaders (`recipes-bsp`), Gaia
  Core's `linux` (`linux-wasm` instead), `initramfs-php`, firmware, `systemd`, `fstab` (the overlay root is set up by the
  initramfs), `resize-helper`, the splash screens and `neofetch` (fastfetch links its
  name to itself, as on the other machines).
- `recipes-common/userlogin` names the user `user`: unkernel's console and
  its SDK's `exec()` run as the account `user` (`kw.user=NAME` on the
  kernel command line picks another, the CLI's `--user`).

## License

This project is licensed under the MIT License. See the `LICENSE` file for
more details. The initramfs's `/init`, its scripts and the base shell's
files are GPL-2.0-or-later, based on unkernel's.
