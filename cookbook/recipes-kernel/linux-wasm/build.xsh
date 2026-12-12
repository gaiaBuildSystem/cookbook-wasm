#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# Build the Wasm kernel: Linux with ARCH=wasm, linked with kwemu (the
# kwemu recipe's library), in the bsp-builder image (compose.yaml), then
# lowered to a 32-bit memory with wasm-opt. Out of tree, in
# tmp/$MACHINE/linux-build:
#
#   up/vmlinux, up/vmlinux32.wasm     the UP kernel: $MACHINE_defconfig
#   smp/vmlinux, smp/vmlinux32.wasm   UNKERNEL_SMP=true: the SMP kernel,
#                                     $MACHINE_defconfig + the tree's
#                                     kw_smp.config, kwemu with atomics

# use the xonsh environment to update the OS environment
$UPDATE_OS_ENVIRON = True
# always return if a cmd fails
$XONSH_SUBPROC_CMD_RAISE_ERROR = True
$XONSH_SHOW_TRACEBACK = True

import os
import re
import json
import filecmp
import os.path
from torizon_templates_utils.colors import print,BgColor,Color
from torizon_templates_utils.errors import Error_Out,Error

# get the common variables
_MACHINE = os.environ.get('MACHINE')
_BUILD_PATH = os.environ.get('BUILD_PATH')
_DISTRO_NAME = os.environ.get('DISTRO_NAME')
_DISTRO_MAJOR = os.environ.get('DISTRO_MAJOR')
_DISTRO_MINOR = os.environ.get('DISTRO_MINOR')
_DISTRO_PATCH = os.environ.get('DISTRO_PATCH')

# read the meta data
meta = json.loads(os.environ.get('META', '{}'))

# get the actual script path, not the process.cwd
_path = os.path.dirname(os.path.abspath(__file__))

_LINUX_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/linux"
_LINUX_BUILD = f"{_BUILD_PATH}/tmp/{_MACHINE}/linux-build"
_KWEMU_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/kwemu"
_UNKERNEL_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/unkernel"
_CONFIGS = f"{_LINUX_PATH}/arch/wasm/configs"

os.environ['PODMAN_USERNS'] = "keep-id"


def asset_path(file_path):
    # the file of the highest priority recipe path that has it
    for _p in sorted(meta['paths'], key=lambda p: p['priority'], reverse=True):
        if os.path.exists(f"{_p['path']}/{file_path}"):
            return f"{_p['path']}/{file_path}"
    Error_Out(f"asset {file_path} not found", Error.ENOENT)


def config_lines(file):
    # CONFIG_X -> its line ("CONFIG_X=..." or "# CONFIG_X is not set")
    _lines = {}
    with open(file) as f:
        for _l in f.read().splitlines():
            _m = re.match(r'^(CONFIG_[A-Za-z0-9_]+)=', _l) or \
                re.match(r'^# (CONFIG_[A-Za-z0-9_]+) is not set$', _l)
            if _m:
                _lines[_m.group(1)] = _l
    return _lines


def check_config(out, frags):
    # Kconfig drops an option whose dependencies are not met without a
    # word: every option the fragments set (a later one wins) must be in
    # .config as written
    _want = {}
    for _frag in frags:
        _want.update(config_lines(f"{_CONFIGS}/{_frag}"))
    _have = config_lines(f"{out}/.config")
    _bad = []
    for _k, _w in _want.items():
        _h = _have.get(_k, f"# {_k} is not set")
        if (_h.startswith("#") != _w.startswith("#")) or (not _w.startswith("#") and _w != _h):
            _bad.append(f"  {_w} (.config: {_h})")
    if _bad:
        Error_Out(f"{out}/.config lacks what {' '.join(frags)} set (dependencies not met?):\n" + "\n".join(_bad), Error.EINVAL)


# the kernel and kwemu share an ABI: the kernel tree's copy of kw_emu.h
# must be kwemu's own (the kwemu recipe's ref is the unkernel commit the
# kernel patches came from)
_abi_kernel = f"{_LINUX_PATH}/arch/wasm/include/asm/kw_emu.h"
_abi_kwemu = f"{_UNKERNEL_PATH}/include/kw_emu.h"
if not filecmp.cmp(_abi_kernel, _abi_kwemu, shallow=False):
    Error_Out(f"{_abi_kernel} differs from kwemu's {_abi_kwemu}: the linux-wasm and kwemu refs do not match", Error.EINVAL)

# the machine's defconfig, next to the tree's kw_defconfig
_template = asset_path(f"{_MACHINE}/{_MACHINE}_defconfig.template")
print(f"Parsing defconfig {_template} ...", color=Color.WHITE, bg_color=BgColor.GREEN)
with open(_template) as f:
    _defconfig = f.read() \
        .replace("{{dName}}", _DISTRO_NAME) \
        .replace("{{v1}}", _DISTRO_MAJOR) \
        .replace("{{v2}}", _DISTRO_MINOR) \
        .replace("{{v3}}", _DISTRO_PATCH)
with open(f"{_CONFIGS}/{_MACHINE}_defconfig", "w") as f:
    f.write(_defconfig)
print(f"defconfig {_MACHINE}_defconfig parsed", color=Color.WHITE, bg_color=BgColor.GREEN)

_variants = [("up", [f"{_MACHINE}_defconfig"])]
if os.environ.get('UNKERNEL_SMP') == "true":
    _variants.append(("smp", [f"{_MACHINE}_defconfig", "kw_smp.config"]))

print("Updating builder image ...", color=Color.WHITE, bg_color=BgColor.GREEN)
sudo -k -E podman-compose -f @(f"{_path}/compose.yaml") pull

for _variant, _frags in _variants:
    if not os.path.isfile(f"{_KWEMU_PATH}/{_variant}/lib/libkwemu.a"):
        Error_Out(f"no kwemu library {_KWEMU_PATH}/{_variant}/lib/libkwemu.a (the kwemu recipe builds it)", Error.ENOENT)

    _out = f"{_LINUX_BUILD}/{_variant}"
    os.makedirs(_out, exist_ok=True)
    os.environ['KVARIANT'] = _variant

    print(f"Configuring the {_variant} kernel ...", color=Color.WHITE, bg_color=BgColor.GREEN)
    sudo -k -E podman-compose -f @(f"{_path}/compose.yaml") run --rm linux-make @(_frags)
    check_config(_out, _frags)

    print(f"Building the {_variant} kernel ...", color=Color.WHITE, bg_color=BgColor.GREEN)
    sudo -k -E podman-compose -f @(f"{_path}/compose.yaml") run --rm linux-make @(f"-j{os.cpu_count()}") vmlinux

    print(f"Lowering the {_variant} kernel to a 32-bit memory ...", color=Color.WHITE, bg_color=BgColor.GREEN)
    sudo -k -E podman-compose -f @(f"{_path}/compose.yaml") run --rm linux-lower

print("Wasm kernel built", color=Color.WHITE, bg_color=BgColor.GREEN)
