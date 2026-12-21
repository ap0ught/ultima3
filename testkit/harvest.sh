#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Phase 6: every test script played in Castilian with --i18n-harvest; each English string that reached the screen
# with no Spanish is logged ("i18n-missing", kind, room, JSON). Logs in build/i18n/h<time>/, its time in
# build/i18n/last-harvest (build.sh catalogue merges them). Prints each script's exit line and missing count, then the
# missing strings, deduplicated. The scripts' checks are English: script.ts reads them in Castilian as well.
#   testkit/harvest.sh [SCRIPT...]          default: all of them (buttons.txt needs presses from outside: it fails)
#   U3LANG=en testkit/harvest.sh [SCRIPT...] the same scripts in English, no harvest (the regression), plus spanish.txt
cd "$(dirname "$0")/.." || exit 1
R=$(pwd); JS_IMAGE=${JS_IMAGE:-u3-js}
L=${U3LANG:-es}
T=$(date +%s); H=build/i18n/h$T; [ $L = en ] && H=build/i18n/r$T; mkdir -p $H
ALL="title play resume quit quitcheck noquit dungeon worldmap anim audio buttons sigterm musicpause castellano signs tilesets tilesets-dungeon"
[ $L = en ] && ALL="title play resume quit quitcheck noquit dungeon worldmap anim audio buttons sigterm musicpause tilesets tilesets-dungeon spanish"
H18N="--i18n-harvest"; [ $L = en ] && H18N=""
for s in ${*:-$ALL}; do
  # fresh save directories (never deleted: the safety check refuses rm -rf next to docker sh -c), in the language;
  # resume, musicpause, spanish and quitcheck play on what play and quit saved
  case $s in
    quitcheck) D=build/run/$(basename $H)-quit ;;
    resume|musicpause|spanish) D=build/run/$(basename $H)-play ;;
    *) D=build/run/$(basename $H)-$s; mkdir -p $D/shots; [ $L = es ] && printf es > $D/u3.language ;;
  esac
  case $s in
    play) a="--seed 1" ;; anim|sigterm) a="--seed 3" ;; castellano) a="--seed 2" ;; signs|tilesets) a="--at place:lcb --seed 2" ;; tilesets-dungeon) a="--at place:doom --seed 2" ;; dungeon) a="--at place:doom --seed 2" ;; musicpause) a="--play" ;;
    *) a="" ;;
  esac
  docker run --rm -u "$(id -u):$(id -g)" -v "$R":/src -w /src "$JS_IMAGE" build/u3-x86 --headless --fast --data build/data --save $D \
    --shots $D/shots build/u3.qbc -- --script testkit/scripts/$s.txt $a $H18N > $H/$s.log 2>&1
  printf '%s: %s, %s missing\n' $s "$(grep -E 'u3: exit|script:' $H/$s.log | tail -1 | cut -c1-60)" "$(grep -c i18n-missing $H/$s.log)"
done
[ $L = en ] && exit 0
echo $T > build/i18n/last-harvest
echo "--- missing ($H)"
cat $H/*.log | grep i18n-missing | cut -f2- | sort -u
