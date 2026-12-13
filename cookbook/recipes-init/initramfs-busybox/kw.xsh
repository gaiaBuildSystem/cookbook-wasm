#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# Gaia Core's initramfs-busybox, for unkernel. Core's deploy.ts has
# installed core's /init (init.sh.template: the essential mounts, the
# kernel command line as variables, the steps in /scripts, each as a
# process of its own, then "exec switch_root /mnt/root /sbin/init"),
# Debian's busybox and core's /scripts; other recipes have added theirs
# (initramfsRecipes: drm-splash). This runs after them
# (afterDeployInitramfsRecipes) and makes the initramfs boot the distro
# image under unkernel:
#
#   /scripts/               this recipe's steps (scripts/): 10-kw-sysctl.sh,
#                           20-kw-data.sh, 30-kw-distro.sh,
#                           40-kw-overlay.sh, and 90-root.sh in place of
#                           core's (an ext4 root by LABEL=); other
#                           recipes' steps stay
#   /kw/lib/boot.sh         what the steps share (lib/boot.sh)
#   /bin/busybox, /bin/*    unkernel's static busybox and its applets as
#                           relative links, instead of core's busybox: the
#                           kw layer's scripts run them as
#                           /run/kw-lower/bin/* after the switch. Other
#                           recipes' programs in /bin stay. No clear link:
#                           core's /init makes it, and its ERR trap would
#                           stop the boot in a debug shell if that failed
#   /kw/layer/              unkernel's kw layer, the top layer of the root:
#                           the guest tools (kwbox: kwtty, kw9p, kwvsock,
#                           ...), the runtime a distro's init calls
#                           (/usr/lib/kw: rc, net, welcome, shutdown,
#                           data-stop), kw-overlay, guest Vulkan's and
#                           VA-API's drivers
#   /kw/base/               the base shell's root, for a boot without a
#                           distro (files/base/: busybox init's inittab,
#                           the profile, sysinit)
#
# busybox and the kw layer come from unkernel's base, which the
# unkernel-guest recipe builds (unkernel-build/initramfs/base-root). The
# files are owned by root, and /dev/console and /dev/null are nodes (the
# kernel opens the console before /init runs). Gaia Core then packs it
# (deploy/initramfs.cpio.gz).

# use the xonsh environment to update the OS environment
$UPDATE_OS_ENVIRON = True
# always return if a cmd fails
$XONSH_SUBPROC_CMD_RAISE_ERROR = True
$XONSH_SHOW_TRACEBACK = True

import os
import os.path
from torizon_templates_utils.colors import print,BgColor,Color
from torizon_templates_utils.errors import Error_Out,Error

# get the common variables
_MACHINE = os.environ.get('MACHINE')
_BUILD_PATH = os.environ.get('BUILD_PATH')
_INITRAMFS_PATH = os.environ.get('INITRAMFS_PATH')

# get the actual script path, not the process.cwd
_path = os.path.dirname(os.path.abspath(__file__))

_BASE_ROOT = f"{_BUILD_PATH}/tmp/{_MACHINE}/unkernel-build/initramfs/base-root"
_I = _INITRAMFS_PATH

print("adding unkernel's kw layer to the initramfs ...", color=Color.WHITE, bg_color=BgColor.GREEN)

for _p in ["bin/busybox", "kw/layer/usr/bin/kwbox", "kw/layer/usr/lib/kw/rc"]:
    if not os.path.exists(f"{_BASE_ROOT}/{_p}"):
        Error_Out(f"{_BASE_ROOT}/{_p} not found (the unkernel-guest recipe builds unkernel's base)", Error.ENOENT)


def install(src, dest, mode):
    # a text file of this recipe, with {{MACHINE}} replaced
    with open(src) as f:
        _text = f.read().replace("{{MACHINE}}", _MACHINE)
    echo -n @(_text) | sudo -k tee @(dest) > /dev/null
    sudo -k chmod @(mode) @(dest)


# the steps: this recipe's, with its 90-root.sh in place of core's; the
# other recipes' steps (drm-splash's 10-splash.sh) stay
for _s in sorted(os.listdir(f"{_path}/scripts")):
    install(f"{_path}/scripts/{_s}", f"{_I}/scripts/{_s}", "755")
sudo -k mkdir -p @(f"{_I}/kw/lib")
install(f"{_path}/lib/boot.sh", f"{_I}/kw/lib/boot.sh", "644")

# unkernel's busybox with its applets instead of core's busybox, and the kw
# layer; the other recipes' programs in /bin (drm-splash's drmi, drmset)
# stay, unless an applet has their name
sudo -k rm -rf @(f"{_I}/bin/busybox") @(f"{_I}/kw/layer") @(f"{_I}/kw/base")
sudo -k sh -c @(f'cd "{_BASE_ROOT}/bin" && for f in *; do rm -rf "{_I}/bin/$f"; done')
sudo -k mkdir -p @(f"{_I}/bin")
sudo -k cp -a --no-preserve=ownership @(f"{_BASE_ROOT}/bin/.") @(f"{_I}/bin/")
sudo -k rm -f @(f"{_I}/bin/clear")
sudo -k cp -a --no-preserve=ownership @(f"{_BASE_ROOT}/kw/layer") @(f"{_I}/kw/layer")

# the base shell's root (its bin/ is /bin, copied at boot)
_B = f"{_I}/kw/base"
for _d in ["etc", "kw/lib", "sbin", "root", "data", "dev", "proc", "sys", "run", "tmp"]:
    sudo -k mkdir -p @(f"{_B}/{_d}")
sudo -k ln -s ../bin/busybox @(f"{_B}/sbin/init")
install(f"{_path}/files/base/etc/inittab", f"{_B}/etc/inittab", "644")
install(f"{_path}/files/base/etc/profile", f"{_B}/etc/profile", "644")
install(f"{_path}/files/base/kw/lib/sysinit", f"{_B}/kw/lib/sysinit", "755")
_passwd = "root:x:0:0:root:/root:/bin/sh\n"
_group = "root:x:0:\ntty:x:5:\n"
echo -n @(_passwd) | sudo -k tee @(f"{_B}/etc/passwd") > /dev/null
echo -n @(_group) | sudo -k tee @(f"{_B}/etc/group") > /dev/null
echo hvc0 | sudo -k tee @(f"{_B}/etc/securetty") > /dev/null

# the directories the steps use
for _d in ["kw/distro", "kw/lower", "kw/tmp", "data", "mnt/root", "dev", "proc", "sys", "run", "tmp"]:
    sudo -k mkdir -p @(f"{_I}/{_d}")

# device nodes the kernel needs before /init mounts devtmpfs
sudo -k rm -f @(f"{_I}/dev/console") @(f"{_I}/dev/null")
sudo -k mknod -m 600 @(f"{_I}/dev/console") c 5 1
sudo -k mknod -m 666 @(f"{_I}/dev/null") c 1 3

sudo -k chown -R 0:0 @(_I)
sudo -k chmod 1777 @(f"{_I}/tmp") @(f"{_B}/tmp")
sudo -k chmod 700 @(f"{_B}/root")

print("unkernel's kw layer added to the initramfs", color=Color.WHITE, bg_color=BgColor.GREEN)
