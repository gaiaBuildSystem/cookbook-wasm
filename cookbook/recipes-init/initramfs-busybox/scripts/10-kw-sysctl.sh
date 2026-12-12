# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 MicroHobby
# Based on unkernel's guest/base/initramfs/init, Copyright (C) 2026 Pooya Parsa
#
# Sourced by /init. Address-space layout randomisation off
# (kernel.randomize_va_space 0) unless kw.aslr=1 turns it on (2, Linux's
# default): a program then maps at the same addresses in every run, so
# kwemu reuses the code an earlier process of it compiled, and its speed no
# longer depends on where a run's layout puts its hot pages in kwemu's
# direct-mapped data TLB. Then, with kw.zram=, swap on zram.

case $aslr in
0) ;;
1) aslr=2 ;;
*) say "kw-aslr: ignoring kw.aslr=$aslr (known: 0, 1); randomisation stays off"; aslr=0 ;;
esac
echo $aslr > /proc/sys/kernel/randomize_va_space

# mib SIZE: SIZE (MiB, or N% of the memory) in MiB in $n; fails on anything else
mib() {
	n=$1
	case $n in *%) n=${n%\%} ;; esac
	case $n in '' | *[!0-9]*) return 1 ;; esac
	case $1 in *%) n=$(($(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo) * n / 100)) ;; esac
}

# kw.zram=SIZE: swap on /dev/zram0, a RAM disk that compresses its pages
# (lz4), of SIZE MiB or SIZE% of the memory. It takes memory only for the
# pages swapped out, at about half their size; 0: no swap.
zram_swap() {
	mib "$1" || { say "kw-zram: ignoring kw.zram=$1 (MiB, or a percentage of the memory)"; return; }
	[ "$n" -gt 0 ] || return
	[ -e /sys/block/zram0/disksize ] || { say "kw-zram: kw.zram=$1, but this kernel has no zram"; return; }
	echo "${n}M" > /sys/block/zram0/disksize && mkswap /dev/zram0 > /dev/null && swapon -p 100 /dev/zram0 ||
		say "kw-zram: cannot swap on /dev/zram0 (kw.zram=$1)"
}
[ -z "$zram" ] || zram_swap "$zram"
