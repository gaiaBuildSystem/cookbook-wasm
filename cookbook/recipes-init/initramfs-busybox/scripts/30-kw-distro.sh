#!/bin/busybox sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 MicroHobby
# Based on unkernel's guest/base/initramfs/init, Copyright (C) 2026 Pooya Parsa
#
# A step of Gaia Core's /init (a process of its own). The distro image: the
# block device labelled kwroot (erofs or ext4, the unkernel-guest recipe's
# .erofs), mounted read-only at /kw/distro. Sets dev, fstype, name
# (/usr/lib/kw-distro: its state on the data disk is /data/distros/NAME)
# and img (/usr/lib/kw-image). None, one that does not mount, or
# kw.root=base: why= says so, and 40-kw-overlay.sh makes the base shell the
# root.

. /kw/lib/boot.sh

case $kw_root in
'' | initramfs | base) ;;
*) say "kw-overlay: ignoring kw.root=$kw_root (known: initramfs, base)" ;;
esac

distro() {
	[ "$kw_root" != base ] || { why="kw.root=base on the kernel command line"; return; }
	bylabel kwroot || { why="no distro image (no disk labelled kwroot)"; return; }
	dev=$found
	mkdir -p /kw/distro
	for t in $ft erofs ext4; do
		mount -t "$t" -o ro "$dev" /kw/distro 2>/dev/null && { fstype=$t; break; }
	done
	[ -n "$fstype" ] || { why="the distro image $dev (LABEL=kwroot) does not mount as erofs or ext4"; return; }
	IFS= read -r name 2>/dev/null < /kw/distro/usr/lib/kw-distro
	case $name in
	'' | *[!a-z0-9]*)
		say "kw-overlay: the image has no valid /usr/lib/kw-distro ('$name'), so its changes cannot be kept"
		name= ;;
	esac
	IFS= read -r img 2>/dev/null < /kw/distro/usr/lib/kw-image
}
distro
save
exit 0
