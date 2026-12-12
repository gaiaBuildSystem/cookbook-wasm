#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# unkernel's guest side, from the checkout the kwemu recipe fetched, built
# in the bsp-builder image into tmp/$MACHINE/unkernel-build:
#
#   initramfs/base-root/   unkernel's base (guest/build.sh base): Alpine's
#                          static busybox and the kw layer (/kw/layer: the
#                          guest tools and the runtime the distro's init
#                          calls), which the initramfs-busybox override puts in
#                          the initramfs next to its own /init
#   disk/kwdata.kwsparse.gz  the data disk template (kernel/build.sh
#                          datadisk): an empty ext4 labelled kwdata, from
#                          which the host makes the persistent data disk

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

# get the actual script path, not the process.cwd
_path = os.path.dirname(os.path.abspath(__file__))

_UNKERNEL_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/unkernel"
_KW_BUILD = f"{_BUILD_PATH}/tmp/{_MACHINE}/unkernel-build"

# for compose.yaml: $NAME, not os.environ, reaches the commands xonsh runs
$UNKERNEL_PATH = _UNKERNEL_PATH
$KW_BUILD = _KW_BUILD
$PODMAN_USERNS = "keep-id"

os.makedirs(_KW_BUILD, exist_ok=True)

print("Updating builder image ...", color=Color.WHITE, bg_color=BgColor.GREEN)
sudo -k -E podman-compose -f @(f"{_path}/compose.yaml") pull

print("unkernel: guest/build.sh base ...", color=Color.WHITE, bg_color=BgColor.GREEN)
sudo -k -E podman-compose -f @(f"{_path}/compose.yaml") run --rm unkernel-guest-build guest/build.sh base

print("unkernel: kernel/build.sh datadisk ...", color=Color.WHITE, bg_color=BgColor.GREEN)
sudo -k -E podman-compose -f @(f"{_path}/compose.yaml") run --rm unkernel-guest-build kernel/build.sh datadisk

for _p in ["initramfs/base-root/kw/layer/usr/bin/kwbox", "disk/kwdata.kwsparse.gz"]:
    if not os.path.exists(f"{_KW_BUILD}/{_p}"):
        Error_Out(f"{_KW_BUILD}/{_p} not built", Error.ENOENT)

print("unkernel's guest side built", color=Color.WHITE, bg_color=BgColor.GREEN)
