#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# phase0.sh MODE: the Phase 0 device suite. Everything lives in /tmp/u3 (tmpfs): nothing is written to the SD card.
# Runs at 1.2 GHz in the foreground of this shell (adbd kills what a closed session started).
#   determinism   the sets in sets.txt              -> det-arm.txt
#   startup       5x source, compile to bytecode, 5x bytecode  -> startup-arm.txt
#   bridge        3x bridge.js                      -> bridge-arm.txt
#   soak SECS     one long game (soak.js), RSS sampled every 10 s, kernel log watched -> soak-arm.txt, soak-rss.csv
#   fuzzsoak SECS the same around upstream's fuzzer (keeps an outcome per run: grows by design)
cd /tmp/u3
/opt/minui/bin/overclock.elf 1296000 >/dev/null 2>&1
echo -17 > /proc/$$/oom_adj
B=${BIN:-./u3bench}
case $1 in
determinism)
  while read a; do echo "== $a"; $B bench.js $a; done < sets.txt > det-arm.txt 2>&1 ;;
startup)
  { for i in 1 2 3 4 5; do $B startup.js; done
    $B --compile startup.js startup.qbc; $B --compile bench.js bench.qbc
    for i in 1 2 3 4 5; do $B startup.qbc; done
    $B bench.qbc fights=20 travels=4 seed=1 | tail -4; } > startup-arm.txt 2>&1 ;;
bridge)
  for i in 1 2 3; do $B bridge.js; done > bridge-arm.txt 2>&1 ;;
soak|fuzzsoak)
  S=${2:-1800}
  cat /proc/kmsg > kmsg.txt & K=$!
  echo "t,rss_kb,hwm_kb,freq" > soak-rss.csv
  if [ $1 = soak ]; then $B soak.js secs=$S seed=77 > soak-arm.txt 2>&1 & P=$!
  else $B bench.js fights=100000 travels=20000 keys=5000 seed=10001 > soak-arm.txt 2>&1 & P=$!; fi
  echo 0 > /proc/$P/oom_adj
  t=0
  while kill -0 $P 2>/dev/null && [ $t -lt $((S + 60)) ]; do
    echo "$t,$(awk '/VmRSS/{r=$2}/VmHWM/{h=$2}END{print r+0","h+0}' /proc/$P/status 2>/dev/null),$(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq)" >> soak-rss.csv
    sleep 10; t=$((t+10))
  done
  kill -0 $P 2>/dev/null && { kill $P; echo "stopped after ${t}s" >> soak-arm.txt; }
  wait $P
  kill $K
  grep -iE "lowmemory|oops|rcu_|bug:|segfault" kmsg.txt > kmsg-hits.txt; wc -l < kmsg-hits.txt ;;
esac
