#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# The distro image unkernel boots: the finished rootfs as a read-only erofs
# file system labelled kwroot, deploy/<image name>.erofs. The base
# initramfs mounts it under an overlay root (the changes go to the data
# disk, when there is one) and reads:
#
#   /usr/lib/kw-distro   the distro's name ([a-z0-9]+): its changes on the
#                        data disk are kept under that name
#   /usr/lib/kw-image    this image's id: a new one tells the user the
#                        image was updated
#
# UNKERNEL_DISTRO_NAME names it (default: GAIA_DISTRO, "deimos");
# UNKERNEL_EROFS_OPTS are mkfs.erofs's compression options (default, in
# unkernel-guest.json, unkernel's own: zstd level 15, 128 KiB physical
# clusters, fragments; not lz4, which this kernel decompresses into one
# contiguous buffer per extent, up to megabytes, and a guest with its
# memory fragmented gets ENOMEM there).
#
# UNKERNEL_EROFS_SOURCE says what the image holds: "rootfs" (the default,
# the rootfs above) or "ota", the root partition of an OTA distro's OTA
# disk image (cookbook-phobos's ostree recipe: createotadisk.py, in its
# bundle step, before this one, leaves it mounted at mnt/root-ota until the
# clean step): the OSTree sysroot, ostree/repo, the deployment,
# boot/loader/uEnv.txt. Then kw-distro and kw-image are at the sysroot's
# top (usr/lib/, on that partition), where the initramfs reads them, and
# the ostree recipe's initramfs hook boots the deployment uEnv.txt names
# (/kw/lib/root.d, initramfs-busybox's boot.sh).

# use the xonsh environment to update the OS environment
$UPDATE_OS_ENVIRON = True
# always return if a cmd fails
$XONSH_SUBPROC_CMD_RAISE_ERROR = True
$XONSH_SHOW_TRACEBACK = True

import os
import re
import shlex
import os.path
import subprocess
from datetime import datetime, timezone
from torizon_templates_utils.colors import print,BgColor,Color
from torizon_templates_utils.errors import Error_Out,Error

# get the common variables
_MACHINE = os.environ.get('MACHINE')
_BUILD_PATH = os.environ.get('BUILD_PATH')
_DISTRO_MAJOR = os.environ.get('DISTRO_MAJOR')
_DISTRO_MINOR = os.environ.get('DISTRO_MINOR')
_DISTRO_PATCH = os.environ.get('DISTRO_PATCH')
_DISTRO_BUILD = os.environ.get('DISTRO_BUILD')
_IMAGE_NAME = os.environ.get('IMAGE_NAME')

_IMAGE_MNT_ROOT = f"{_BUILD_PATH}/tmp/{_MACHINE}/mnt/root"
_DEPLOY_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/deploy"
_EROFS_PATH = _DEPLOY_PATH + "/" + re.sub(r'\.img$', '', _IMAGE_NAME) + ".erofs"

_source = os.environ.get('UNKERNEL_EROFS_SOURCE') or "rootfs"
if _source == "rootfs":
    _SRC = _IMAGE_MNT_ROOT
elif _source == "ota":
    _SRC = f"{_BUILD_PATH}/tmp/{_MACHINE}/mnt/root-ota"
    if not os.path.ismount(_SRC):
        Error_Out(f"{_SRC} is not mounted (the ostree recipe's createotadisk.py mounts the OTA image's root partition there)", Error.ENOENT)
    for _p in ["ostree/repo", "ostree/deploy", "boot/loader/uEnv.txt"]:
        if not os.path.exists(f"{_SRC}/{_p}"):
            Error_Out(f"{_SRC}/{_p} not found (not an OSTree sysroot)", Error.ENOENT)
else:
    Error_Out(f"UNKERNEL_EROFS_SOURCE '{_source}' is neither rootfs nor ota", Error.EINVAL)

_name = os.environ.get('UNKERNEL_DISTRO_NAME') or \
    re.sub(r'[^a-z0-9]', '', os.environ.get('GAIA_DISTRO', 'deimos').lower())
if not re.fullmatch(r'[a-z0-9]+', _name):
    Error_Out(f"UNKERNEL_DISTRO_NAME '{_name}' is not [a-z0-9]+", Error.EINVAL)

_stamp = datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')
_img = f"{_name}-{_DISTRO_MAJOR}.{_DISTRO_MINOR}.{_DISTRO_PATCH}-{_DISTRO_BUILD}-{_stamp}"

print(f"creating the {_name} erofs image from the {_source} ({_SRC}) ...", color=Color.WHITE, bg_color=BgColor.GREEN)

sudo -k mkdir -p @(f"{_SRC}/usr/lib")
echo @(_name) | sudo -k tee @(f"{_SRC}/usr/lib/kw-distro") > /dev/null
echo @(_img) | sudo -k tee @(f"{_SRC}/usr/lib/kw-image") > /dev/null

# the chroot's bind mounts must not end up in the image (they may be
# unmounted already: the clean step ignores them too)
for _m in ["dev/pts", "dev", "proc", "sys"]:
    subprocess.run(["sudo", "-k", "umount", f"{_IMAGE_MNT_ROOT}/{_m}"], check=False)

sudo -k rm -f @(_EROFS_PATH)
sudo -k mkfs.erofs @(shlex.split(os.environ.get('UNKERNEL_EROFS_OPTS', ''))) \
    -L kwroot --exclude-path=lost+found @(_EROFS_PATH) @(_SRC)
sudo -k chown @(f"{os.getuid()}:{os.getgid()}") @(_EROFS_PATH)

print(f"{_EROFS_PATH} ({_img})", color=Color.WHITE, bg_color=BgColor.GREEN)
