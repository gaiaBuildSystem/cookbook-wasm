#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# Make the rootfs bootable by the initramfs (recipes-init/initramfs-busybox),
# which mounts the distro image under an overlay root, with unkernel's kw
# layer (the kw tools and runtime, /usr/lib/kw) on top, and execs
# /sbin/init: systemd (Gaia Core's systemd recipe). What unkernel's kw-init
# did as PID 1 becomes units (files/), installed and enabled here:
#
#   kw-rc.service       the kw layer's early boot (/usr/lib/kw/rc)
#   kw-net.service      DHCP on eth0 (kwnet) with busybox udhcpc;
#                       NetworkManager leaves eth0 and resolv.conf alone
#                       (conf.d/90-kw.conf), and udev keeps the name eth0
#   kw-tty.service      kwtty serve: the host's sessions and exec()
#   kw-welcome.service  the welcome line and the initramfs's messages
#                       (/usr/libexec/kw-welcome)
#   kw-console.service  the console (hvc0) logged in as the user, through
#                       agetty --autologin; serial-getty@hvc0 is masked
#                       (it waits for dev-hvc0.device)
#   system-shutdown/kw-data-stop  leaves /data clean before reboot(2)
#   binfmt.d/kw-x86.conf          x86_64 and i386 binaries through box64
#
# systemd-timesyncd and systemd-time-wait-sync are masked: the guest's
# clock is the host's. From the unkernel checkout the kwemu recipe fetched
# (guest/distro/debian/rootfs), as unkernel's Debian image has them:
#
#   /usr/local/libexec/kw-binfmt           binfmt_misc's interpreter for
#                                          x86_64 and i386 binaries (box64,
#                                          installed on first use)
#   /usr/lib/lsb/init-functions.d/90-kw    quieter init scripts
#
# and for the user of the userlogin recipe (unkernel's console and the
# SDK's exec() run as "user"): sudo without a password (poweroff, apt),
# the audio, video and input groups (kwsnd, kwfb, kwinput), and the kw
# profile files in interactive shells that are not login shells.
# Every step can run again on a reused image.

# use the xonsh environment to update the OS environment
$UPDATE_OS_ENVIRON = True
# always return if a cmd fails
$XONSH_SUBPROC_CMD_RAISE_ERROR = True
$XONSH_SHOW_TRACEBACK = True

import os
import shutil
import os.path
from torizon_templates_utils.colors import print,BgColor,Color
from torizon_templates_utils.errors import Error_Out,Error

# get the common variables
_path = os.path.dirname(os.path.abspath(__file__))
_MACHINE = os.environ.get('MACHINE')
_BUILD_PATH = os.environ.get('BUILD_PATH')
_USER = os.environ.get('USER_LOGIN_USER')

_IMAGE_MNT_ROOT = f"{_BUILD_PATH}/tmp/{_MACHINE}/mnt/root"
_UNKERNEL_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/unkernel"
_KW_ROOTFS = f"{_UNKERNEL_PATH}/guest/distro/debian/rootfs"
_STAGE = f"{_BUILD_PATH}/tmp/{_MACHINE}/unkernel-guest"

print("installing unkernel's files ...", color=Color.WHITE, bg_color=BgColor.GREEN)

if not os.path.isdir(_KW_ROOTFS):
    Error_Out(f"{_KW_ROOTFS} not found (the kwemu recipe fetches unkernel)", Error.ENOENT)

# a mirror tree of the files taken, installed by unkernel's own install_tree
# (guest/lib/stage.sh: drops each file's license header, sets the modes)
_files = [
    "usr/local/libexec/kw-binfmt",
    "usr/lib/lsb/init-functions.d/90-kw",
]
shutil.rmtree(_STAGE, ignore_errors=True)
for _f in _files:
    if not os.path.isfile(f"{_KW_ROOTFS}/{_f}"):
        Error_Out(f"{_KW_ROOTFS}/{_f} not found (unkernel changed?)", Error.ENOENT)
    os.makedirs(os.path.dirname(f"{_STAGE}/{_f}"), exist_ok=True)
    shutil.copy2(f"{_KW_ROOTFS}/{_f}", f"{_STAGE}/{_f}")

sudo -k bash -c @(f'. "{_UNKERNEL_PATH}/guest/lib/stage.sh" && install_tree "{_STAGE}" "{_IMAGE_MNT_ROOT}"')

print(f"configuring the user {_USER} ...", color=Color.WHITE, bg_color=BgColor.GREEN)

# sudo without a password, also without a terminal (sudo -n)
_sudoers = f"# unkernel: the console's user is the administrator.\n{_USER} ALL=(ALL:ALL) NOPASSWD: ALL\n"
echo -n @(_sudoers) | sudo -k tee @(f"{_IMAGE_MNT_ROOT}/etc/sudoers.d/kw-user") > /dev/null
sudo -k chmod 440 @(f"{_IMAGE_MNT_ROOT}/etc/sudoers.d/kw-user")

# the device groups (input is udev's, which may be missing)
_groups = f"groupadd -f -r input && usermod -aG audio,video,input {_USER}"
sudo -k chroot @(_IMAGE_MNT_ROOT) /bin/bash -c @(_groups)

# the kw profile files (prompt, PATH of the kw tools) in every interactive bash
_hook = "[ -r /usr/lib/kw/shrc ] && . /usr/lib/kw/shrc"
_bashrc = f"grep -qxF '{_hook}' /etc/bash.bashrc || " + \
    f"printf '\\n%s\\n%s\\n' '# unkernel: the kw profile files in interactive shells' '{_hook}' >> /etc/bash.bashrc"
sudo -k chroot @(_IMAGE_MNT_ROOT) /bin/bash -c @(_bashrc)

print("installing the systemd units ...", color=Color.WHITE, bg_color=BgColor.GREEN)

_FILES = f"{_path}/files"
_R = _IMAGE_MNT_ROOT

if not os.path.exists(f"{_R}/lib/systemd/systemd"):
    Error_Out("systemd is not in the rootfs (excluded the systemd recipe?)", Error.ENOENT)

# no kw-init: from an image of this recipe's earlier version
for _f in ["usr/local/sbin/kw-init", "usr/local/sbin/poweroff",
           "usr/local/sbin/halt", "usr/local/sbin/reboot"]:
    sudo -k rm -f @(f"{_R}/{_f}")

_units = ["kw-rc.service", "kw-net.service", "kw-tty.service", "kw-welcome.service", "kw-reach.service"]
for _u in _units:
    sudo -k install -m 644 @(f"{_FILES}/systemd/{_u}") @(f"{_R}/usr/lib/systemd/system/{_u}")

with open(f"{_FILES}/systemd/kw-console.service.template") as _t:
    _console = _t.read().replace("{{USER}}", _USER)
echo -n @(_console) | sudo -k tee @(f"{_R}/usr/lib/systemd/system/kw-console.service") > /dev/null
sudo -k chmod 644 @(f"{_R}/usr/lib/systemd/system/kw-console.service")
_units.append("kw-console.service")

# the welcome line, without the platform's name in it (kw-welcome.service)
sudo -k install -D -m 755 @(f"{_FILES}/libexec/kw-welcome") @(f"{_R}/usr/libexec/kw-welcome")
# sshd from a port of the Wisp server, and aqui's beacon to it (serve.mjs)
sudo -k install -D -m 755 @(f"{_FILES}/libexec/kw-reach") @(f"{_R}/usr/libexec/kw-reach")
sudo -k install -D -m 644 @(f"{_FILES}/systemd/aqui.service.d/90-kw.conf") @(f"{_R}/usr/lib/systemd/system/aqui.service.d/90-kw.conf")
sudo -k install -D -m 755 @(f"{_FILES}/system-shutdown/kw-data-stop") @(f"{_R}/usr/lib/systemd/system-shutdown/kw-data-stop")
sudo -k install -D -m 644 @(f"{_FILES}/binfmt.d/kw-x86.conf") @(f"{_R}/usr/lib/binfmt.d/kw-x86.conf")
sudo -k install -D -m 644 @(f"{_FILES}/NetworkManager/90-kw.conf") @(f"{_R}/etc/NetworkManager/conf.d/90-kw.conf")

# eth0 stays eth0 (kw-net.service and the NetworkManager rule name it)
sudo -k mkdir -p @(f"{_R}/etc/udev/rules.d")
sudo -k ln -sfn /dev/null @(f"{_R}/etc/udev/rules.d/80-net-setup-link.rules")

_enable = "systemctl enable " + " ".join(_units) + " && " + \
    "systemctl mask serial-getty@hvc0.service systemd-timesyncd.service systemd-time-wait-sync.service"
sudo -k chroot @(_R) /bin/bash -c @(_enable)

print("unkernel's files and units installed", color=Color.WHITE, bg_color=BgColor.GREEN)
