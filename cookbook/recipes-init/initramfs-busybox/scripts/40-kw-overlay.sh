# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 MicroHobby
# Based on unkernel's guest/base/initramfs/init, Copyright (C) 2026 Pooya Parsa
#
# Sourced by /init. The root at /mnt: an overlay of /kw/layer (unkernel's
# kw tools and runtime, on top) and /kw/distro, with the upper layer
# /data/distros/NAME/{upper,work} on the data disk, else (no data disk,
# safe mode, kw.root=initramfs) a tmpfs at /kw/tmp. Checked before use: its
# /bin/sh runs and its init is executable.
#
# Safe mode: when the check fails on the data upper, this boot runs the
# distro on a tmpfs upper with /data mounted, the data upper left
# untouched; the next boot checks again. Everything that decides it runs
# from here or from the read-only image, never from the upper. unkernel's
# page watches the console for "kw-overlay: SAFE MODE:".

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

# root UPPER WORK: mount the overlay at /mnt
root() {
	mount -t overlay overlay -o "lowerdir=/kw/layer:/kw/distro,upperdir=$1,workdir=$2,redirect_dir=off,index=off,xino=off,metacopy=off" /mnt
}

# whether the merged root can boot: its /bin/sh runs (a broken shell or C
# library shows up here) and its init (kw-init, else /sbin/init) is
# executable. Sets $bad.
check() {
	bad=
	chroot /mnt /bin/sh -c '[ -x /usr/local/sbin/kw-init ] || [ -x /sbin/init ]' 2>/dev/null && return 0
	if chroot /mnt /bin/sh -c : 2>/dev/null; then
		bad="/sbin/init is missing or not executable"
	elif [ -e /mnt/bin/sh ] || [ -L /mnt/bin/sh ]; then
		bad="/bin/sh does not run"
	else
		bad="/bin/sh is missing"
	fi
	return 1
}

if [ -z "$data" ]; then
	why="no data disk"
elif [ -z "$name" ]; then
	why="the image names no distro"
elif [ "$mode" = initramfs ]; then
	st=/data/distros/$name why="kw.root=initramfs"
	say "kw-overlay: kw.root=initramfs: the plain image this time; your root changes stay in $st/upper, unmounted"
else
	st=/data/distros/$name
	data_upper
fi
if [ -n "$upper" ]; then
	if ! root "$upper" "$work"; then
		safe "the overlay could not be mounted (see dmesg)"
	elif ! check; then
		umount /mnt
		safe "$bad with your changes (a broken shell, C library or init?)"
	else
		ut=data
	fi
fi
if [ -z "$ut" ]; then
	ut=tmpfs
	mount -t tmpfs -o mode=755 tmpfs /kw/tmp && mkdir /kw/tmp/upper /kw/tmp/work &&
		root /kw/tmp/upper /kw/tmp/work || base_shell "the overlay of the $name image could not be mounted (see dmesg)"
	check || base_shell "the $name image cannot boot: $bad"
fi
