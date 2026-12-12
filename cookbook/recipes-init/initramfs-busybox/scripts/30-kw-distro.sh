# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 MicroHobby
# Based on unkernel's guest/base/initramfs/init, Copyright (C) 2026 Pooya Parsa
#
# Sourced by /init. The distro image: the block device labelled kwroot
# (erofs or ext4, the unkernel-guest recipe's .erofs), mounted read-only at
# /kw/distro. Sets $dev, $fstype, $name (/usr/lib/kw-distro: its state on
# the data disk is /data/distros/NAME) and $img (/usr/lib/kw-image). None,
# or one that does not mount, or kw.root=base: the base shell.

[ "$mode" = base ] && base_shell "kw.root=base on the kernel command line"
bylabel kwroot || base_shell "no distro image (no disk labelled kwroot)"
dev=$found
for t in $ft erofs ext4; do
	mount -t "$t" -o ro "$dev" /kw/distro 2>/dev/null && { fstype=$t; break; }
done
[ -n "$fstype" ] || base_shell "the distro image $dev (LABEL=kwroot) does not mount as erofs or ext4"
IFS= read -r name 2>/dev/null < /kw/distro/usr/lib/kw-distro
case $name in
'' | *[!a-z0-9]*)
	say "kw-overlay: the image has no valid /usr/lib/kw-distro ('$name'), so its changes cannot be kept"
	name= ;;
esac
IFS= read -r img 2>/dev/null < /kw/distro/usr/lib/kw-image
