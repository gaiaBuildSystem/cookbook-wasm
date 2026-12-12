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
# UNKERNEL_EROFS_OPTS are mkfs.erofs's compression options.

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

_name = os.environ.get('UNKERNEL_DISTRO_NAME') or \
    re.sub(r'[^a-z0-9]', '', os.environ.get('GAIA_DISTRO', 'deimos').lower())
if not re.fullmatch(r'[a-z0-9]+', _name):
    Error_Out(f"UNKERNEL_DISTRO_NAME '{_name}' is not [a-z0-9]+", Error.EINVAL)

_stamp = datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')
_img = f"{_name}-{_DISTRO_MAJOR}.{_DISTRO_MINOR}.{_DISTRO_PATCH}-{_DISTRO_BUILD}-{_stamp}"

print(f"creating the {_name} erofs image ...", color=Color.WHITE, bg_color=BgColor.GREEN)

echo @(_name) | sudo -k tee @(f"{_IMAGE_MNT_ROOT}/usr/lib/kw-distro") > /dev/null
echo @(_img) | sudo -k tee @(f"{_IMAGE_MNT_ROOT}/usr/lib/kw-image") > /dev/null

# the chroot's bind mounts must not end up in the image (they may be
# unmounted already: the clean step ignores them too)
for _m in ["dev/pts", "dev", "proc", "sys"]:
    subprocess.run(["sudo", "-k", "umount", f"{_IMAGE_MNT_ROOT}/{_m}"], check=False)

sudo -k rm -f @(_EROFS_PATH)
sudo -k mkfs.erofs @(shlex.split(os.environ.get('UNKERNEL_EROFS_OPTS', ''))) \
    -L kwroot --exclude-path=lost+found @(_EROFS_PATH) @(_IMAGE_MNT_ROOT)
sudo -k chown @(f"{os.getuid()}:{os.getgid()}") @(_EROFS_PATH)

print(f"{_EROFS_PATH} ({_img})", color=Color.WHITE, bg_color=BgColor.GREEN)
