#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# Build kwemu, the aarch64 CPU the Wasm kernel links in (KWEMU=), in the
# bsp-builder image (Zig 0.16), as unkernel's release does:
#
#   tmp/$MACHINE/kwemu/up/lib/libkwemu.a    the UP kernel's (with the JIT tier)
#   tmp/$MACHINE/kwemu/smp/lib/libkwemu.a   UNKERNEL_SMP=true: the SMP kernel's,
#                                           built with wasm atomics
#
# libkwemu.a is wasm64 code: the same on every build host.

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
_KWEMU_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/kwemu"

# for compose.yaml: $NAME, not os.environ, reaches the commands xonsh runs
$UNKERNEL_PATH = _UNKERNEL_PATH
$KWEMU_PATH = _KWEMU_PATH
$PODMAN_USERNS = "keep-id"

os.makedirs(_KWEMU_PATH, exist_ok=True)

_variants = [("up", [])]
if os.environ.get('UNKERNEL_SMP') == "true":
    _variants.append(("smp", ["-Dkwemu-atomics=true"]))

print("Updating builder image ...", color=Color.WHITE, bg_color=BgColor.GREEN)
sudo -k -E podman-compose -f @(f"{_path}/compose.yaml") pull

for _variant, _flags in _variants:
    print(f"building kwemu ({_variant}) ...", color=Color.WHITE, bg_color=BgColor.GREEN)
    sudo -k -E podman-compose -f @(f"{_path}/compose.yaml") run --rm kwemu-build \
        -Dkwemu-jit=true -Dcpu=baseline @(_flags) --prefix @(f"{_KWEMU_PATH}/{_variant}")
    if not os.path.isfile(f"{_KWEMU_PATH}/{_variant}/lib/libkwemu.a"):
        Error_Out(f"{_KWEMU_PATH}/{_variant}/lib/libkwemu.a not built", Error.ENOENT)

print("kwemu built", color=Color.WHITE, bg_color=BgColor.GREEN)
