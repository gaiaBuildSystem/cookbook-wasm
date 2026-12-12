#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# Fetch unkernel at the pinned ref to tmp/$MACHINE/unkernel: kwemu's
# sources (src/, include/kw_emu.h, build.zig), and the guest side the
# unkernel-guest recipe builds from (guest/, the bundle tools). The ref
# must be the unkernel commit linux-wasm's kernel patches came from: the
# kernel and kwemu share an ABI (kw_emu.h, KW_ABI_VERSION).

# use the xonsh environment to update the OS environment
$UPDATE_OS_ENVIRON = True
# always return if a cmd fails
$XONSH_SUBPROC_CMD_RAISE_ERROR = True
$XONSH_SHOW_TRACEBACK = True

import os
import json
import os.path
from torizon_templates_utils.colors import print,BgColor,Color

# get the common variables
_ARCH = os.environ.get('ARCH')
_MACHINE = os.environ.get('MACHINE')
_BUILD_PATH = os.environ.get('BUILD_PATH')

# read the meta data
meta = json.loads(os.environ.get('META', '{}'))
_source = meta['source']
_ref = meta['ref'][_ARCH]

_UNKERNEL_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/unkernel"

if not os.path.exists(f"{_UNKERNEL_PATH}/.git"):
    os.makedirs(f"{_BUILD_PATH}/tmp/{_MACHINE}", exist_ok=True)
    print(f"cloning {_source} into {_UNKERNEL_PATH} ...", color=Color.WHITE, bg_color=BgColor.GREEN)
    git clone @(_source) @(_UNKERNEL_PATH)
else:
    print(f"fetching {_source} in {_UNKERNEL_PATH} ...", color=Color.WHITE, bg_color=BgColor.GREEN)
    git -C @(_UNKERNEL_PATH) fetch origin

git -C @(_UNKERNEL_PATH) checkout -q --detach @(_ref)

print(f"unkernel {_ref} ready at {_UNKERNEL_PATH}", color=Color.WHITE, bg_color=BgColor.GREEN)
