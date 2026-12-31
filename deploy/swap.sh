#!/bin/bash
#
# A 2 GB swap file for the 1 GB box, so a memory spike in one app slows things
# down instead of getting HealthLog killed. Safe to re-run; run as root.
#
set -euo pipefail

FILE="/swapfile"

if swapon --show=NAME --noheadings | grep -q .; then
  echo "swap already on: $(swapon --show=NAME,SIZE --noheadings | tr -s ' ')"
else
  if [ ! -f "$FILE" ]; then
    fallocate -l 2G "$FILE"
    chmod 600 "$FILE"
    mkswap "$FILE" >/dev/null
  fi
  swapon "$FILE"
  echo "swap on: $FILE"
fi
if [ -f "$FILE" ] && ! grep -q "^$FILE " /etc/fstab; then
  echo "$FILE none swap sw 0 0" >> /etc/fstab
fi
# Only when memory is really short: the default (60) swaps out idle apps early.
echo 'vm.swappiness = 10' > /etc/sysctl.d/60-healthlog-swap.conf
sysctl -q -p /etc/sysctl.d/60-healthlog-swap.conf
