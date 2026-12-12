#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# Copy the data disk template (kwdata.kwsparse.gz) to the machine's deploy
# folder: unkernel's host makes the persistent data disk from it (the CLI's
# --data FILE --data-template kwdata.kwsparse.gz).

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

_TEMPLATE = f"{_BUILD_PATH}/tmp/{_MACHINE}/unkernel-build/disk/kwdata.kwsparse.gz"
_DEPLOY_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/deploy"

if not os.path.isfile(_TEMPLATE):
    Error_Out(f"{_TEMPLATE} not found", Error.ENOENT)

os.makedirs(_DEPLOY_PATH, exist_ok=True)
shutil.copyfile(_TEMPLATE, f"{_DEPLOY_PATH}/kwdata.kwsparse.gz")
print(f"{_DEPLOY_PATH}/kwdata.kwsparse.gz", color=Color.WHITE, bg_color=BgColor.GREEN)
