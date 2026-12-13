#!/bin/busybox sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 MicroHobby
# Based on unkernel's guest/base/initramfs/init, Copyright (C) 2026 Pooya Parsa
#
# A step of Gaia Core's /init (a process of its own). The data disk (ext4 labelled kwdata), if the host
# attached one, at /data: noatime, commit=1, discard if the device has it,
# 1 s dirty expiry, its file system grown to the device. Sets data=1. Then,
# with kw.swapfile=, swap on /data/swapfile.

. /kw/lib/boot.sh

if bylabel kwdata; then
	d=$found
	o=noatime,commit=1
	[ "$(cat /sys/class/block/${d#/dev/}/queue/discard_max_bytes 2>/dev/null)" -gt 0 ] 2>/dev/null && o=$o,discard
	if mount -t ext4 -o $o "$d" /data; then
		data=1
		[ "$(stat -c %u:%g /data)" = 0:0 ] || chown 0:0 /data
		# a disk the host made larger: the file system fills it
		g=$(/usr/bin/kwbox growfs "$d" /data 2>&1)
		[ -z "$g" ] || say "kw-data: $g"
		sysctl -q -w vm.dirty_expire_centisecs=100 vm.dirty_writeback_centisecs=100
	else
		say "kw-data: cannot mount $d (LABEL=kwdata) on /data"
	fi
fi

# kw.swapfile=SIZE: swap on /data/swapfile, SIZE MiB or SIZE% of the
# memory, made again when its size differs (fallocate: the disk's store
# grows only as pages are swapped out); 0 deletes it. With zswap.enabled=1
# the kernel keeps swapped pages compressed in memory first. The kw layer's
# data-stop swaps it off at shutdown.
swap_file() {
	local f=/data/swapfile
	mib "$1" || { say "kw-swap: ignoring kw.swapfile=$1 (MiB, or a percentage of the memory)"; return; }
	if [ "$n" -eq 0 ]; then rm -f "$f"; return; fi
	[ -n "$data" ] || { say "kw-swap: kw.swapfile=$1, but there is no data disk"; return; }
	if [ "$(stat -c %s "$f" 2>/dev/null)" != $((n << 20)) ]; then
		rm -f "$f"
		fallocate -l "${n}M" "$f" || { rm -f "$f"; say "kw-swap: no room for a ${n} MiB swap file on /data"; return; }
	fi
	chmod 600 "$f"
	mkswap "$f" > /dev/null && swapon -p 10 "$f" || say "kw-swap: cannot swap on $f (kw.swapfile=$1)"
}
[ -z "$kw_swapfile" ] || swap_file "$kw_swapfile"
save
exit 0
