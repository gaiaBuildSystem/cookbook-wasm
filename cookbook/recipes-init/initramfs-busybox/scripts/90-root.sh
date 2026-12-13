#!/bin/busybox sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 MicroHobby
# Based on unkernel's guest/base/initramfs/init, Copyright (C) 2026 Pooya Parsa
#
# The last step of Gaia Core's /init (a process of its own), in place of
# core's 90-root.sh: hand the root that 40-kw-overlay.sh mounted at
# /mnt/root to core's "exec switch_root /mnt/root /sbin/init". switch_root
# empties the initramfs and keeps none of its mounts, so this moves into
# the root what has to outlive it:
#
#   /dev, /proc, /sys, /run   as they are (/run holds this boot's state)
#   /data                     the data disk, the root's upper layer
#   /run/kw-lower             /kw/lower, read-only: busybox and its applets
#                             (bin/: the kw layer's scripts run
#                             /run/kw-lower/bin/busybox), the kw layer
#                             (layer/) and the distro image's mount
#                             (distro/)
#   /tmp                      a new tmpfs
#   (what a recipe's preswitch moves, /kw/lib/boot.sh)
#
# and writes /run/kw-base, the boot's state for the kw layer: name=,
# image=, upper=data|tmpfs|none, why=, state=, dev=, fstype= (kw-overlay,
# data-stop).
#
# Never switch_root into a root that keeps a lower layer in the initramfs:
# switch_root deletes the initramfs's files. The kw layer is on /kw/lower,
# a tmpfs of its own, for that.

. /kw/lib/boot.sh

if ! mountpoint -q /mnt/root || ! mountpoint -q /kw/lower; then
	echo "[initramfs] no root at /mnt/root (40-kw-overlay.sh failed)"
	exit 1
fi

printf '%s\n' "name=$name" "image=$img" "upper=$ut" "why=$why" "state=$st" "dev=$dev" "fstype=$fstype" > /run/kw-base
rm -f $env

mountpoint -q /kw/distro && mount --move /kw/distro /kw/lower/distro
mount -o remount,ro /kw/lower || say "kw-overlay: cannot make /run/kw-lower read-only"
for m in dev proc sys run; do
	mkdir -p /mnt/root/$m
	mount --move /$m /mnt/root/$m || exit 1
done
if mountpoint -q /data; then
	mkdir -p /mnt/root/data
	mount --move /data /mnt/root/data || exit 1
fi
mkdir -p /mnt/root/tmp /mnt/root/run/kw-lower
mount -t tmpfs -o mode=1777,nosuid,nodev tmpfs /mnt/root/tmp
mount --move /kw/lower /mnt/root/run/kw-lower || exit 1
# what a recipe's root.d adds (an OSTree root: /sysroot, /run/ostree-booted)
preswitch || exit 1
echo "[initramfs] root: ${name:-base shell} (upper: $ut${why:+, $why})"
exit 0
