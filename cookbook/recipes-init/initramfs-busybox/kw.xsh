#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# Gaia Core's initramfs-busybox, for unkernel. Core's deploy.ts has
# installed this recipe's init.sh.template as /init (the highest priority
# recipe path wins), Debian's busybox and core's /scripts; this runs after
# it (afterDeployInitramfsRecipes) and makes the initramfs boot the distro
# image under unkernel:
#
#   /scripts                this recipe's scripts/ (the steps /init sources)
#                           instead of core's 90-root.sh (an ext4 root by
#                           LABEL=, which /init does not use)
#   /bin/busybox, /bin/*    unkernel's static busybox and its applets as
#                           relative links: the kw layer's scripts run them
#                           as /run/kw-lower/bin/* after the pivot, where
#                           busybox --install's links to /bin/busybox would
#                           point into the distro
#   /kw/layer/              unkernel's kw layer, the top layer of the root:
#                           the guest tools (kwbox: kwtty, kw9p, kwvsock,
#                           ...), the runtime a distro's init calls
#                           (/usr/lib/kw: rc, net, welcome, shutdown,
#                           data-stop), kw-overlay, guest Vulkan's and
#                           VA-API's drivers
#   /etc, /kw/lib/sysinit   the base shell (files/), for a boot without a
#                           distro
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


# /init's steps instead of core's
sudo -k sh -c @(f'rm -f "{_I}"/scripts/*')
for _s in sorted(os.listdir(f"{_path}/scripts")):
    install(f"{_path}/scripts/{_s}", f"{_I}/scripts/{_s}", "755")

# unkernel's busybox with its applets, and the kw layer
sudo -k rm -rf @(f"{_I}/bin") @(f"{_I}/kw/layer")
sudo -k mkdir -p @(f"{_I}/bin") @(f"{_I}/kw")
sudo -k cp -a --no-preserve=ownership @(f"{_BASE_ROOT}/bin/.") @(f"{_I}/bin/")
sudo -k cp -a --no-preserve=ownership @(f"{_BASE_ROOT}/kw/layer") @(f"{_I}/kw/layer")

# the directories /init uses, and the base shell's links into the kw layer
for _d in ["kw/distro", "kw/tmp", "kw/lib", "data", "mnt", "root", "etc",
           "usr/bin", "usr/sbin", "usr/lib", "dev", "proc", "sys", "run", "tmp"]:
    sudo -k mkdir -p @(f"{_I}/{_d}")
sudo -k rm -rf @(f"{_I}/usr/bin/kwbox") @(f"{_I}/usr/sbin/kw-overlay") @(f"{_I}/usr/lib/kw")
sudo -k ln -s /kw/layer/usr/bin/kwbox @(f"{_I}/usr/bin/kwbox")
sudo -k ln -s /kw/layer/usr/sbin/kw-overlay @(f"{_I}/usr/sbin/kw-overlay")
sudo -k ln -s /kw/layer/usr/lib/kw @(f"{_I}/usr/lib/kw")

# the base shell
install(f"{_path}/files/etc/inittab", f"{_I}/etc/inittab", "644")
install(f"{_path}/files/etc/profile", f"{_I}/etc/profile", "644")
install(f"{_path}/files/kw/lib/sysinit", f"{_I}/kw/lib/sysinit", "755")
_passwd = "root:x:0:0:root:/root:/bin/sh\n"
_group = "root:x:0:\ntty:x:5:\n"
echo -n @(_passwd) | sudo -k tee @(f"{_I}/etc/passwd") > /dev/null
echo -n @(_group) | sudo -k tee @(f"{_I}/etc/group") > /dev/null
echo hvc0 | sudo -k tee @(f"{_I}/etc/securetty") > /dev/null

# device nodes the kernel needs before /init mounts devtmpfs
sudo -k rm -f @(f"{_I}/dev/console") @(f"{_I}/dev/null")
sudo -k mknod -m 600 @(f"{_I}/dev/console") c 5 1
sudo -k mknod -m 666 @(f"{_I}/dev/null") c 1 3

sudo -k chown -R 0:0 @(_I)
sudo -k chmod 1777 @(f"{_I}/tmp")
sudo -k chmod 700 @(f"{_I}/root")

print("unkernel's kw layer added to the initramfs", color=Color.WHITE, bg_color=BgColor.GREEN)
