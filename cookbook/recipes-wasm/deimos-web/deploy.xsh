#!/usr/bin/env xonsh

# Copyright (c) 2026 MicroHobby
# SPDX-License-Identifier: MIT

# The web page that boots the distro in a browser: everything it needs in
# deploy/web-assets/, a folder that can be served (or copied) on its own
# (after the bundle step: the erofs image is there):
#
#   index.html, deimos-web.js, deimos-web.css   the page (files/)
#   gaia-logo.png         the loading screen's logo (Gaia's, from
#                         gaiaBuildSystem/.github, 256 px)
#   deimos-web.json       the files it boots: vmlinux32.wasm (and
#                         vmlinux32-smp.wasm, kernelSmp, when the kernel
#                         recipe built it: UNKERNEL_SMP, the page's
#                         several CPUs), initramfs.cpio.gz, the .erofs
#                         image, the data disk template; the command line;
#                         the data disk's name (the distro's, as
#                         /usr/lib/kw-distro)
#   serve.mjs             a static server with Range requests and the
#                         guest's network (node serve.mjs)
#   web/unkernel/         unkernel's browser SDK (web.mjs, its chunks, virgl)
#   web/xterm/            xterm.js and its fit add-on
#   vmlinux32.wasm, vmlinux32-smp.wasm, initramfs.cpio.gz, the .erofs image,
#   kwdata.kwsparse.gz
#                         the deploy folder's, hard links (copies where
#                         the file system has none)
#
# Serve web-assets (node web-assets/serve.mjs, or any server with Range
# requests) and open it in Chrome or Edge.

# use the xonsh environment to update the OS environment
$UPDATE_OS_ENVIRON = True
# always return if a cmd fails
$XONSH_SUBPROC_CMD_RAISE_ERROR = True
$XONSH_SHOW_TRACEBACK = True

import os
import re
import json
import shutil
import os.path
from torizon_templates_utils.colors import print,BgColor,Color
from torizon_templates_utils.errors import Error_Out,Error

# get the common variables
_MACHINE = os.environ.get('MACHINE')
_BUILD_PATH = os.environ.get('BUILD_PATH')
_DISTRO_NAME = os.environ.get('DISTRO_NAME')
_IMAGE_NAME = os.environ.get('IMAGE_NAME')

# get the actual script path, not the process.cwd
_path = os.path.dirname(os.path.abspath(__file__))

_WORK = f"{_BUILD_PATH}/tmp/{_MACHINE}/deimos-web"
_DL = f"{_WORK}/dl"
_STAGE = f"{_WORK}/stage"
_DEPLOY_PATH = f"{_BUILD_PATH}/tmp/{_MACHINE}/deploy"
_ASSETS = f"{_DEPLOY_PATH}/web-assets"

# the distro's name, as unkernel-guest's erofs.xsh gives it
_name = os.environ.get('UNKERNEL_DISTRO_NAME') or \
    re.sub(r'[^a-z0-9]', '', os.environ.get('GAIA_DISTRO', 'deimos').lower())

_cfg = {
    "title": _DISTRO_NAME,
    "name": _name,
    "kernel": "vmlinux32.wasm",
    "initrd": "initramfs.cpio.gz",
    "distro": re.sub(r'\.img$', '', _IMAGE_NAME) + ".erofs",
    "datadisk": "kwdata.kwsparse.gz",
    "cmdline": "console=hvc0 rdinit=/init",
}
# the SMP kernel, if the kernel recipe built it (UNKERNEL_SMP)
if os.path.isfile(f"{_DEPLOY_PATH}/vmlinux32-smp.wasm"):
    _cfg["kernelSmp"] = "vmlinux32-smp.wasm"
_files = [_k for _k in ["kernel", "kernelSmp", "initrd", "distro", "datadisk"] if _k in _cfg]
for _k in _files:
    if not os.path.isfile(f"{_DEPLOY_PATH}/{_cfg[_k]}"):
        Error_Out(f"{_DEPLOY_PATH}/{_cfg[_k]} not found", Error.ENOENT)

print("assembling the web page ...", color=Color.WHITE, bg_color=BgColor.GREEN)

shutil.rmtree(_STAGE, ignore_errors=True)
os.makedirs(f"{_STAGE}/unpack", exist_ok=True)
for _t in ["unkernel", "xterm", "addon-fit"]:
    os.makedirs(f"{_STAGE}/unpack/{_t}", exist_ok=True)
    tar -xzf @(f"{_DL}/{_t}.tgz") -C @(f"{_STAGE}/unpack/{_t}")

_web = f"{_STAGE}/out/web"
os.makedirs(f"{_web}/unkernel/_chunks", exist_ok=True)
os.makedirs(f"{_web}/xterm", exist_ok=True)

# unkernel's browser SDK: web.mjs and its chunks and the guest GL renderer
# (virgl.mjs, virgl.wasm: ?gl=1), not its Node entries, its bundled kernel
# (the page boots vmlinux32.wasm) or the Vulkan translator (the page does
# not ask for Vulkan)
_sdk = f"{_STAGE}/unpack/unkernel/package"
shutil.copyfile(f"{_sdk}/dist/web.mjs", f"{_web}/unkernel/web.mjs")
for _c in os.listdir(f"{_sdk}/dist/_chunks"):
    if _c.endswith(".mjs") and _c not in ("node.mjs", "cli-imports.mjs"):
        shutil.copyfile(f"{_sdk}/dist/_chunks/{_c}", f"{_web}/unkernel/_chunks/{_c}")
for _g in ["virgl.mjs", "virgl.wasm"]:
    shutil.copyfile(f"{_sdk}/dist/{_g}", f"{_web}/unkernel/{_g}")
for _l in ["LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"]:
    if os.path.isfile(f"{_sdk}/{_l}"):
        shutil.copyfile(f"{_sdk}/{_l}", f"{_web}/unkernel/{_l}")

# xterm.js and its fit add-on
_xt = f"{_STAGE}/unpack/xterm/package"
_fit = f"{_STAGE}/unpack/addon-fit/package"
shutil.copyfile(f"{_xt}/lib/xterm.js", f"{_web}/xterm/xterm.js")
shutil.copyfile(f"{_xt}/css/xterm.css", f"{_web}/xterm/xterm.css")
shutil.copyfile(f"{_xt}/LICENSE", f"{_web}/xterm/LICENSE")
shutil.copyfile(f"{_fit}/lib/addon-fit.js", f"{_web}/xterm/addon-fit.js")

# the page
_out = f"{_STAGE}/out"
with open(f"{_path}/files/index.html") as f:
    _html = f.read().replace("{{TITLE}}", _DISTRO_NAME)
with open(f"{_out}/index.html", "w") as f:
    f.write(_html)
for _f in ["deimos-web.js", "deimos-web.css", "serve.mjs", "gaia-logo.png"]:
    shutil.copyfile(f"{_path}/files/{_f}", f"{_out}/{_f}")
with open(f"{_out}/deimos-web.json", "w") as f:
    json.dump(_cfg, f, indent=4)
    f.write("\n")

# deploy/ is root's (Gaia Core's disk.sh makes it): copy as core does.
# The page's files from earlier versions of this recipe, in deploy/ itself,
# go.
sudo -k rm -rf @(_ASSETS) @(f"{_DEPLOY_PATH}/web")
for _f in ["index.html", "deimos-web.js", "deimos-web.css", "deimos-web.json", "serve.mjs"]:
    sudo -k rm -f @(f"{_DEPLOY_PATH}/{_f}")
sudo -k mkdir -p @(_ASSETS)
sudo -k cp -r @(f"{_out}/.") @(f"{_ASSETS}/")
for _k in _files:
    _src = f"{_DEPLOY_PATH}/{_cfg[_k]}"
    _dst = f"{_ASSETS}/{_cfg[_k]}"
    sudo -k sh -c @(f'cp -l "{_src}" "{_dst}" 2>/dev/null || cp "{_src}" "{_dst}"')
sudo -k chmod -R a+rX @(_ASSETS)

print(f"web page in {_ASSETS}: node {_ASSETS}/serve.mjs, then open http://localhost:8080/",
      color=Color.WHITE, bg_color=BgColor.GREEN)
