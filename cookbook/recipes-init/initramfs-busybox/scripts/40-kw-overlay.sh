#!/bin/busybox sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 MicroHobby
# Based on unkernel's guest/base/initramfs/init, Copyright (C) 2026 Pooya Parsa
#
# A step of Gaia Core's /init (a process of its own). The root at
# /mnt/root, where core's switch_root takes it: an overlay of the kw layer
# (unkernel's kw tools and runtime, on top) and /kw/distro, with the upper
# layer /data/distros/NAME/{upper,work} on the data disk, else (no data
# disk, safe mode, kw.root=initramfs) a tmpfs at /kw/tmp. Checked before
# use: its /bin/sh runs and its /sbin/init is executable. Without a distro
# (30-kw-distro.sh), or with one that cannot boot: the base shell
# (base_root, /kw/lib/boot.sh).
#
# Safe mode: when the check fails on the data upper, this boot runs the
# distro on a tmpfs upper with /data mounted, the data upper left
# untouched; the next boot checks again. Everything that decides it runs
# from here or from the read-only image, never from the upper. unkernel's
# page watches the console for "kw-overlay: SAFE MODE:".

. /kw/lib/boot.sh

# safe REASON: this boot on a tmpfs upper
safe() {
	say "kw-overlay: SAFE MODE: $1"
	say "  This boot runs the plain $name image (changes stay in memory). Your"
	say "  changes to the root are kept, unmounted, in $st/upper; nothing was deleted."
	say "  Fix them there and reboot: each boot checks again."
	say "  kw-overlay status    what happened"
	say "  kw-overlay discard   set them aside and start over from the image"
	why="safe mode: $1" upper=
}

# the data upper of this distro (a pending discard first)
data_upper() {
	mkdir -p "$st" || { why="cannot create $st"; return; }
	if [ -e "$st/discard" ]; then
		old=$st/discarded-$(now) i=1
		while [ -e "$old" ]; do i=$((i + 1)) old=$st/discarded-$(now)-$i; done
		mkdir -p "$old"
		mv "$st/upper" "$st/lower" "$old/" 2>/dev/null
		rm -rf "$st/work" "$st/discard"
		say "kw-overlay: starting over from the image; the previous changes are in $old"
	fi
	mkdir -p "$st/upper" "$st/work"
	was=$(cat "$st/lower" 2>/dev/null)
	if [ "$was" != "$img" ]; then
		if [ -n "$was" ]; then
			echo "$name image updated: $img" >> /run/kw-overlay.note
			echo "$(date -Iseconds) $was -> $img" >> "$st/history"
		fi
		echo "$img" > "$st/lower"
		syncdata
	fi
	upper=$st/upper work=$st/work
}

# whether the merged root can boot: its /bin/sh runs (a broken shell or C
# library shows up here) and its /sbin/init is executable. Sets $bad.
check() {
	bad=
	chroot /mnt/root /bin/sh -c '[ -x /sbin/init ]' 2>/dev/null && return 0
	if chroot /mnt/root /bin/sh -c : 2>/dev/null; then
		bad="/sbin/init is missing or not executable"
	elif [ -e /mnt/root/bin/sh ] || [ -L /mnt/root/bin/sh ]; then
		bad="/bin/sh does not run"
	else
		bad="/bin/sh is missing"
	fi
	return 1
}

# the distro's root, or why= says why not
distro_root() {
	upper=
	lower || { why="cannot copy the initramfs to /kw/lower"; return 1; }
	mkdir -p /mnt/root
	if [ -z "$data" ]; then
		why="no data disk"
	elif [ -z "$name" ]; then
		why="the image names no distro"
	elif [ "$kw_root" = initramfs ]; then
		st=/data/distros/$name why="kw.root=initramfs"
		say "kw-overlay: kw.root=initramfs: the plain image this time; your root changes stay in $st/upper, unmounted"
	else
		st=/data/distros/$name
		data_upper
	fi
	if [ -n "$upper" ]; then
		if ! overlay /kw/distro "$upper" "$work"; then
			safe "the overlay could not be mounted (see dmesg)"
		elif ! check; then
			umount /mnt/root
			safe "$bad with your changes (a broken shell, C library or init?)"
		else
			ut=data
			return 0
		fi
	fi
	ut=tmpfs
	mkdir -p /kw/tmp
	mount -t tmpfs -o mode=755 tmpfs /kw/tmp && mkdir /kw/tmp/upper /kw/tmp/work &&
		overlay /kw/distro /kw/tmp/upper /kw/tmp/work ||
		{ why="the overlay of the $name image could not be mounted (see dmesg)"; return 1; }
	check || { why="the $name image cannot boot: $bad"; return 1; }
}

if [ -z "$fstype" ] || ! distro_root; then
	base_root "$why" || { save; exit 1; }
fi
save
exit 0
