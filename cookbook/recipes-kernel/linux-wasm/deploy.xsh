#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# Copy the Wasm kernels to the machine's deploy folder.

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

_LINUX_BUILD = f"{_BUILD_PATH}/tmp/{_MACHINE}/linux-build"
_DEPLOY_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/deploy"

sudo -k mkdir -p @(_DEPLOY_PATH)

_artifacts = [
    (f"{_LINUX_BUILD}/up/vmlinux", "vmlinux.wasm"),
    (f"{_LINUX_BUILD}/up/vmlinux32.wasm", "vmlinux32.wasm"),
]
if os.environ.get('UNKERNEL_SMP') == "true":
    _artifacts += [
        (f"{_LINUX_BUILD}/smp/vmlinux", "vmlinux-smp.wasm"),
        (f"{_LINUX_BUILD}/smp/vmlinux32.wasm", "vmlinux32-smp.wasm"),
    ]

print("Deploying the Wasm kernel ...", color=Color.WHITE, bg_color=BgColor.GREEN)
for _src, _name in _artifacts:
    if not os.path.exists(_src):
        Error_Out(f"{_src} not found", Error.ENOENT)
    # deploy/ is root's (Gaia Core's disk.sh makes it): copy as core does
    sudo -k cp @(_src) @(f"{_DEPLOY_PATH}/{_name}")
    print(f"\t{_DEPLOY_PATH}/{_name}")

print("Wasm kernel deployed", color=Color.WHITE, bg_color=BgColor.GREEN)
