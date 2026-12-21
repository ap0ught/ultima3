#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# phase1.sh MODE: the Phase 1 device tests. Everything lives in /tmp/u3 (tmpfs): saves, shots and logs included,
# nothing is written to the SD card. Runs at 1.2 GHz in the foreground of this shell (adbd kills what a closed
# session started); MinUI must not hold the display.
#   play       a new card through creation, a party, the rules, walking, a fight, Quit and save -> play.log
#   resume     a new process: Journey onward resumes the save; Quit and save; Quit           -> resume.log
#   buttons    the A/B rule with real kernel presses (evtap on event1)                          -> buttons.log
#   idle SECS  the game left at the field prompt: CPU used and frames presented                -> idle.log
#   fade [BIN] Quit and save, the panel grabbed while the program ends (the exit fade)         -> fade.log
#   fb [ARGS]  a grab of the panel's framebuffer 3 s after start (ARGS: --play for the saved game) -> fb0.raw
#   menukey    the physical MENU button: on the title, MENU then MENU must quit with exit code 0     -> menukey.log
#   sigterm    walk, then SIGTERM at the field prompt (MinUI powering off): saved, exit 0           -> sigterm.log
#   script NAME [ARGS]  scripts/NAME.txt on a new card (shots kept in shots/)                  -> NAME.log
#   es NAME [ARGS]      the same in Castilian (u3.language = es on the new card)                  -> NAME-es.log
cd /tmp/u3
MODE=$1
/opt/minui/bin/overclock.elf 1296000 >/dev/null 2>&1
echo -17 > /proc/$$/oom_adj
U="./u3 --data data --save saves --shots shots --stats u3.qbc --"
cat /proc/kmsg > kmsg-$MODE.txt & K=$!

# the CPU time (utime + stime, in ticks) a process has used
ticks() { awk '{print $14 + $15}' /proc/$1/stat 2>/dev/null; }

case $1 in
play)
  rm -rf saves shots
  $U --script play.txt --seed 1 > play.log 2>&1 & P=$!
  echo 0 > /proc/$P/oom_adj
  wait $P; echo "exit $?" >> play.log ;;
resume)
  $U --script resume.txt > resume.log 2>&1 & P=$!
  echo 0 > /proc/$P/oom_adj
  wait $P; echo "exit $?" >> resume.log ;;
buttons)
  rm -rf saves shots
  $U --script buttons.txt > buttons.log 2>&1 & P=$!
  echo 0 > /proc/$P/oom_adj
  n=0; while ! grep -q "mark ready" buttons.log && [ $n -lt 50 ]; do sleep 0.2; n=$((n+1)); done
  # DOWN, A (into Organize), B (back out), DOWN DOWN, A (into Settings), B (back out)
  ./evtap /dev/input/event1 545 304 305 sleep:300 545 545 304 305 >> buttons.log 2>&1
  n=0; while kill -0 $P 2>/dev/null && [ $n -lt 50 ]; do sleep 0.2; n=$((n+1)); done
  kill $P 2>/dev/null
  wait $P; echo "exit $?" >> buttons.log ;;
idle)
  S=${2:-60}
  $U --play > idle.log 2>&1 & P=$!
  echo 0 > /proc/$P/oom_adj
  sleep 5; a=$(ticks $P); sleep $S; b=$(ticks $P)
  echo "cpu_ticks $((b - a)) in ${S}s at 100 ticks/s: $(( (b - a) * 10 / S ))/1000 of one core" > idle-cpu.txt
  kill $P; wait $P; cat idle-cpu.txt >> idle.log ;;
menukey)
  rm -rf saves shots
  $U --script menukey.txt > menukey.log 2>&1 & P=$!
  echo 0 > /proc/$P/oom_adj
  n=0; while ! grep -q "mark ready" menukey.log && [ $n -lt 50 ]; do sleep 0.2; n=$((n+1)); done
  ./evtap /dev/input/event1 316 sleep:300 316 >> menukey.log 2>&1
  n=0; while kill -0 $P 2>/dev/null && [ $n -lt 25 ]; do sleep 0.2; n=$((n+1)); done
  kill -0 $P 2>/dev/null && { echo "still running: FAIL" >> menukey.log; kill -9 $P; }
  wait $P; echo "exit $?" >> menukey.log ;;
sigterm)
  rm -rf saves shots
  $U --script sigterm.txt --seed 3 > sigterm.log 2>&1 & P=$!
  echo 0 > /proc/$P/oom_adj
  n=0; while ! grep -q "mark ready" sigterm.log && [ $n -lt 100 ]; do sleep 0.2; n=$((n+1)); done
  sleep 0.5; kill -TERM $P
  wait $P; echo "exit $?" >> sigterm.log ;;
script)
  rm -rf saves shots
  N=$2; shift 2
  $U --script $N.txt "$@" > $N.log 2>&1 & P=$!
  echo 0 > /proc/$P/oom_adj
  wait $P; echo "exit $?" >> $N.log ;;
es)
  rm -rf saves shots; mkdir -p saves; printf es > saves/u3.language
  N=$2; shift 2
  $U --script $N.txt "$@" > $N-es.log 2>&1 & P=$!
  echo 0 > /proc/$P/oom_adj
  wait $P; echo "exit $?" >> $N-es.log ;;
fade)
  # fade [BIN]: quit.txt's Quit and save with BIN (default ./u3), the panel watched while the program ends: the
  # buffer on show (at the pan) grabbed again and again from "u3: exit" on, then both buffers after the exit
  # -> fade.log, fade-pans.txt, fade-N.raw (640x480 BGRA each), fade-after.raw (640x1440: the three buffers GL flips
  # through). About 28 MB of tmpfs: pull, then delete
  B=${2:-./u3}
  rm -rf saves shots fade-*.raw
  $B --data data --save saves --shots shots --stats u3.qbc -- --script quit.txt > fade.log 2>&1 & P=$!
  echo 0 > /proc/$P/oom_adj
  while ! grep -q "u3: exit" fade.log && kill -0 $P 2>/dev/null; do usleep 5000; done
  i=0; : > fade-pans.txt
  while kill -0 $P 2>/dev/null && [ $i -lt 20 ]; do
    y=$(cut -d, -f2 /sys/class/graphics/fb0/pan)
    dd if=/dev/fb0 of=fade-$i.raw bs=2560 skip=$y count=480 2>/dev/null
    echo "$i $(cut -d' ' -f1 /proc/uptime) pan $y" >> fade-pans.txt; i=$((i+1))
  done
  wait $P; echo "exit $?" >> fade.log
  sleep 0.5
  echo "after $(cut -d' ' -f1 /proc/uptime) pan $(cat /sys/class/graphics/fb0/pan)" >> fade-pans.txt
  dd if=/dev/fb0 of=fade-after.raw bs=2560 count=1440 2>/dev/null ;;
fb)
  shift
  $U "$@" > fb.log 2>&1 & P=$!
  sleep 3
  cat /sys/class/graphics/fb0/virtual_size /sys/class/graphics/fb0/bits_per_pixel /sys/class/graphics/fb0/stride > fb0.txt 2>&1
  cat /sys/class/graphics/fb0/pan >> fb0.txt 2>&1
  cat /dev/fb0 > fb0.raw
  kill $P; wait $P ;;
esac
kill $K
grep -iE "lowmemory|oops|rcu_|bug:|segfault" kmsg-$MODE.txt > kmsg-$MODE-hits.txt; echo "kernel hits: $(wc -l < kmsg-$MODE-hits.txt)"
