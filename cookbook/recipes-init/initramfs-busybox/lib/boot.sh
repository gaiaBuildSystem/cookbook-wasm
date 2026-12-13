# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 MicroHobby
# Based on unkernel's guest/base/initramfs/init, Copyright (C) 2026 Pooya Parsa
#
# /kw/lib/boot.sh: what the steps in /scripts share. Gaia Core's /init runs
# each step as a process of its own, with the kernel command line in the
# environment (kw.root=base: $kw_root), so a step sources this first: it
# loads the boot's state from /run/kw-boot.env, which save() writes back
# for the steps after it. 90-root.sh writes the state the kw layer reads
# (/run/kw-base) at the end.
#
#   name, img       the distro (/usr/lib/kw-distro, /usr/lib/kw-image)
#   dev, fstype     its image's device and file system
#   data            1: the data disk is mounted at /data
#   st              the distro's state on the data disk, /data/distros/NAME
#   ut              the root's upper layer: data, tmpfs or none (base shell)
#   why             why the root's changes are not kept, or why the base
#                   shell
#
# How the root is put together can be changed by other recipes: each
# /kw/lib/root.d/*.sh is sourced last (in every step) and may redefine
#
#   overlay LOWER UPPER WORK   mount the root at /mnt/root from the image's
#                              mount LOWER and the upper layer UPPER (work
#                              directory WORK); overlay_plain is this
#                              file's: the kw layer on top of LOWER
#   unroot                     undo what overlay mounted
#   preswitch                  in 90-root.sh, after /dev, /proc, /sys, /run
#                              and /data were moved into /mnt/root: what
#                              else the root needs before the switch
#
# (cookbook-phobos's ostree recipe does, for an OSTree sysroot image.)

export PATH=/bin
umask 022

msg=/run/kw-overlay.msg
env=/run/kw-boot.env
name= img= dev= fstype= data= st= ut= why=
[ -r $env ] && . $env

# save: the state, for the steps after this one
save() {
	local v val
	: > $env
	for v in name img dev fstype data st ut why; do
		eval "val=\$$v"
		printf "%s='%s'\n" "$v" "$(printf '%s' "$val" | sed "s/'/'\\\\''/g")" >> $env
	done
}

say() { echo "$*" >> $msg; }
now() { date +%Y%m%d-%H%M%S; }
syncdata() { sync -f "$st" 2>/dev/null || sync; }

# bylabel LABEL: the block device whose ext4 or erofs volume label is LABEL,
# in $found, and which of the two in $ft. Not findfs or blkid: busybox tries
# every format it knows, one of them near the end of the device, and on a
# distro image read over HTTP that is a request of its own. Only kwblk's
# disks and their partitions (wd*): the host attaches no other kind.
bylabel() {
	local b
	for b in /sys/class/block/wd*; do
		[ -e "$b" ] || continue
		b=/dev/${b##*/}
		[ "$(dd if="$b" bs=8 skip=143 count=2 2>/dev/null | tr -d '\0')" = "$1" ] && { found=$b ft=ext4; return 0; }
		[ "$(dd if="$b" bs=8 skip=136 count=2 2>/dev/null | tr -d '\0')" = "$1" ] && { found=$b ft=erofs; return 0; }
	done
	return 1
}

# mib SIZE: SIZE (MiB, or N% of the memory) in MiB in $n; fails on anything else
mib() {
	n=$1
	case $n in *%) n=${n%\%} ;; esac
	case $n in '' | *[!0-9]*) return 1 ;; esac
	case $1 in *%) n=$(($(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo) * n / 100)) ;; esac
}

# lower: /kw/lower, a tmpfs with what the root needs from this initramfs
# after Gaia Core's switch_root, which empties the initramfs (it does not
# cross into other file systems): bin/ (busybox and its applets, which the
# kw layer's scripts run as /run/kw-lower/bin/*), layer/ (the kw layer, a
# lower layer of the root) and distro/ (where 90-root.sh moves the image's
# mount). 90-root.sh makes it read-only and moves it to /run/kw-lower.
lower() {
	mountpoint -q /kw/lower && return 0
	mkdir -p /kw/lower
	mount -t tmpfs -o mode=755 tmpfs /kw/lower &&
		cp -a /bin /kw/layer /kw/lower/ &&
		mkdir -p /kw/lower/distro &&
		# core's /init links clear to /bin/busybox, which is the distro's
		# after the switch
		ln -sfn busybox /kw/lower/bin/clear
}

# overlay_plain LOWER UPPER WORK: the root at /mnt/root, the kw layer on top
# of LOWER; overlay, unroot, preswitch: see the top
overlay_plain() {
	mount -t overlay overlay -o "lowerdir=/kw/lower/layer:$1,upperdir=$2,workdir=$3,redirect_dir=off,index=off,xino=off,metacopy=off" /mnt/root
}
overlay() { overlay_plain "$@"; }
unroot() { ! mountpoint -q /mnt/root || umount /mnt/root; }
preswitch() { :; }

# base_root REASON: no distro to boot. The root becomes the base shell: an
# overlay of the kw layer and /kw/base (its /etc/inittab, profile and
# sysinit, with busybox as /sbin/init) on a tmpfs, which core's switch_root
# boots as it would a distro.
base_root() {
	why=$1 ut=none
	unroot
	mountpoint -q /kw/tmp && umount /kw/tmp
	echo "[initramfs] no distro: $why"
	lower || { echo "[initramfs] cannot copy the initramfs to /kw/lower"; return 1; }
	cp -a /kw/base /kw/lower/base && cp -a /kw/lower/bin /kw/lower/base/ &&
		mkdir -p /kw/tmp && mount -t tmpfs -o mode=755 tmpfs /kw/tmp &&
		mkdir /kw/tmp/upper /kw/tmp/work &&
		overlay /kw/lower/base /kw/tmp/upper /kw/tmp/work
}

# the recipes' changes to how the root is put together (see the top)
for h in /kw/lib/root.d/*.sh; do
	if [ -r "$h" ]; then . "$h"; fi
done
