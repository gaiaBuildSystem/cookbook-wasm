#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# Check out the kernel (the wasm branch of gaiaBuildSystem/linux: Linux
# with unkernel's arch/wasm) at tmp/$MACHINE/linux, as Gaia Core's linux
# recipe does: a git worktree of the clone shared by every machine of the
# same source, in $GAIA_WORKSPACE/.common-fetch.

# use the xonsh environment to update the OS environment
$UPDATE_OS_ENVIRON = True
# always return if a cmd fails
$XONSH_SUBPROC_CMD_RAISE_ERROR = True
$XONSH_SHOW_TRACEBACK = True

import os
import re
import json
import os.path
from torizon_templates_utils.colors import print,BgColor,Color

# get the common variables
_ARCH = os.environ.get('ARCH')
_MACHINE = os.environ.get('MACHINE')
_BUILD_PATH = os.environ.get('BUILD_PATH')
_GAIA_WORKSPACE = os.environ.get('GAIA_WORKSPACE')

# read the meta data
meta = json.loads(os.environ.get('META', '{}'))
_source = meta['source']
_ref = meta['ref'][_ARCH]

# "https://github.com/gaiaBuildSystem/linux.git" -> "github.com-gaiaBuildSystem-linux"
_source_key = re.sub(r'\.git$', '', re.sub(r'^https?://', '', _source)).replace('/', '-')
_COMMON_REPO_PATH = f"{_GAIA_WORKSPACE}/.common-fetch/{_source_key}"
_LINUX_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/linux"

if not os.path.exists(_COMMON_REPO_PATH):
    os.makedirs(_COMMON_REPO_PATH, exist_ok=True)
    print(f"cloning {_source} into the common cache {_COMMON_REPO_PATH} ...", color=Color.WHITE, bg_color=BgColor.GREEN)
    git clone @(_source) @(_COMMON_REPO_PATH)
else:
    print(f"fetching {_source} in the common cache ...", color=Color.WHITE, bg_color=BgColor.GREEN)
    git -C @(_COMMON_REPO_PATH) fetch

if not os.path.exists(_LINUX_PATH):
    os.makedirs(f"{_BUILD_PATH}/tmp/{_MACHINE}", exist_ok=True)
    print(f"adding a git worktree for {_MACHINE} at {_LINUX_PATH} ({_ref}) ...", color=Color.WHITE, bg_color=BgColor.GREEN)
    git -C @(_COMMON_REPO_PATH) worktree add -f --detach @(_LINUX_PATH) @(_ref)
else:
    print(f"checkout {_ref} in {_LINUX_PATH} ...", color=Color.WHITE, bg_color=BgColor.GREEN)
    git -C @(_LINUX_PATH) checkout @(_ref)

print(f"linux-wasm ready at {_LINUX_PATH}", color=Color.WHITE, bg_color=BgColor.GREEN)
