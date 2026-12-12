#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# Download what the web page runs on (customData.downloads), checked
# against their pinned SHA-256, to tmp/$MACHINE/deimos-web/dl:
#
#   unkernel.tgz   unkernel's npm package: its browser SDK (dist/web.mjs and
#                  its chunks) boots the kernel, the initramfs and the image.
#                  The release must carry the SDK of the unkernel commit
#                  the kernel was built from (the kwemu recipe's ref): the
#                  kernel's host imports are the SDK's.
#   xterm-*.tgz    xterm.js, the terminal, and its fit add-on

# use the xonsh environment to update the OS environment
$UPDATE_OS_ENVIRON = True
# always return if a cmd fails
$XONSH_SUBPROC_CMD_RAISE_ERROR = True
$XONSH_SHOW_TRACEBACK = True

import os
import json
import hashlib
import os.path
from torizon_templates_utils.colors import print,BgColor,Color
from torizon_templates_utils.errors import Error_Out,Error

# get the common variables
_MACHINE = os.environ.get('MACHINE')
_BUILD_PATH = os.environ.get('BUILD_PATH')

# read the meta data
meta = json.loads(os.environ.get('META', '{}'))

_DL = f"{_BUILD_PATH}/tmp/{_MACHINE}/deimos-web/dl"
os.makedirs(_DL, exist_ok=True)


def sha256(path):
    _h = hashlib.sha256()
    with open(path, "rb") as f:
        for _b in iter(lambda: f.read(1 << 20), b""):
            _h.update(_b)
    return _h.hexdigest()


for _d in meta['customData']['downloads']:
    _file = f"{_DL}/{_d['name']}.tgz"
    if os.path.isfile(_file) and sha256(_file) == _d['sha256']:
        print(f"{_d['name']}: {_file} already there", color=Color.WHITE, bg_color=BgColor.GREEN)
        continue
    print(f"downloading {_d['url']} ...", color=Color.WHITE, bg_color=BgColor.GREEN)
    curl -fsSL -o @(f"{_file}.part") @(_d['url'])
    _got = sha256(f"{_file}.part")
    if _got != _d['sha256']:
        os.remove(f"{_file}.part")
        Error_Out(f"{_d['url']}: sha256 {_got}, expected {_d['sha256']}", Error.EINVAL)
    os.replace(f"{_file}.part", _file)

print("deimos-web downloads ready", color=Color.WHITE, bg_color=BgColor.GREEN)
