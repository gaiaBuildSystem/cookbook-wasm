#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# Make the rootfs bootable by unkernel's base initramfs, which mounts the
# distro image under an overlay root, with its kw layer (the kw tools and
# runtime, /usr/lib/kw) on top, and execs /usr/local/sbin/kw-init.
# systemd does not come up as PID 1 there, so PID 1 is unkernel's kw-init
# (bash): the layer's rc, welcome and net (DHCP), a login shell on the
# console (hvc0) and kwtty serve for the host's sessions. Installed from
# the unkernel checkout the kwemu recipe fetched, as its Debian image has
# them (guest/distro/debian/rootfs):
#
#   /usr/local/sbin/kw-init                PID 1
#   /usr/local/sbin/{poweroff,halt,reboot}  signal kw-init (sudo -n for the user)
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
_MACHINE = os.environ.get('MACHINE')
_BUILD_PATH = os.environ.get('BUILD_PATH')
_USER = os.environ.get('USER_LOGIN_USER')

_IMAGE_MNT_ROOT = f"{_BUILD_PATH}/tmp/{_MACHINE}/mnt/root"
_UNKERNEL_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/unkernel"
_KW_ROOTFS = f"{_UNKERNEL_PATH}/guest/distro/debian/rootfs"
_STAGE = f"{_BUILD_PATH}/tmp/{_MACHINE}/unkernel-guest"

print("installing unkernel's kw-init ...", color=Color.WHITE, bg_color=BgColor.GREEN)

if not os.path.isdir(_KW_ROOTFS):
    Error_Out(f"{_KW_ROOTFS} not found (the kwemu recipe fetches unkernel)", Error.ENOENT)

# a mirror tree of the files taken, installed by unkernel's own install_tree
# (guest/lib/stage.sh: drops each file's license header, sets the modes)
_files = [
    "usr/local/sbin/kw-init",
    "usr/local/sbin/poweroff",
    "usr/local/sbin/halt",
    "usr/local/sbin/reboot",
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

print("unkernel's kw-init installed", color=Color.WHITE, bg_color=BgColor.GREEN)
