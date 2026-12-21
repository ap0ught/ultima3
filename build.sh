#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Ultima III: Exodus for the RG35XX (MiaUI/MinUI): upstream's game (the third_party/ultima3 submodule, unmodified) under
# QuickJS-ng (the third_party/quickjs-ng submodule) in a C/SDL2/GLES2 host. Everything is relative to this repository.
# JS steps run in the u3-js image (node, esbuild, tsc, Skia, x86 SDL2), ARM steps in koriki-soh (/opt/rg35xx).
#
#   build.sh image        both Docker images: u3-js from docker/Dockerfile.js, koriki-soh from docker/Dockerfile
#   build.sh release      everything + the pak -> build/pak/Ultima III.pak (the stripped -O3 host, the bytecode, the
#                         data it reads, README.md; MiaUI supplies launch.sh)
#   build.sh u3           bake the Canvas art (and build/data, the data the testkit runs on), type-check + bundle
#                         js/u3, the u3 host for x86 (headless) and ARM, the bytecode
#   build.sh bake|u3js|u3x86|qbc|u3arm   one step of it (qbc needs u3js and u3x86 first)
#   build.sh catalogue    Phase 6: every English string the screen can show -> i18n/catalogue.json
#   build.sh i18ncheck    Phase 6: i18n/es.json through i18n.ts: what has no Spanish, what overflows -> build/i18n/check.md
#   build.sh audiotest    the mixer's offline checks (testkit/audiotest.c, then testkit/audiocheck.py on the host)
#   build.sh bench|x86|arm   Phase 0: the bench bundles and the u3bench runner
#
# Settings (environment):
#   OPT              optimisation level for u3arm, x86 and arm (default -O2; release always builds the host at -O3)
#   JS_IMAGE         the JS image (default u3-js)
#   TOOLCHAIN_IMAGE  the ARM image (default koriki-soh)
set -e
R=$(cd "$(dirname "$0")" && pwd)          # the repository root
OPT=${OPT:-"-O2"}
JS_IMAGE=${JS_IMAGE:-u3-js}
TOOLCHAIN_IMAGE=${TOOLCHAIN_IMAGE:-koriki-soh}
cd "$R"
U=third_party/ultima3                   # upstream (synthwave-pixel/ultima3)
QJS=third_party/quickjs-ng
QSRC="$QJS/quickjs.c $QJS/libregexp.c $QJS/libunicode.c $QJS/dtoa.c"
CDEFS="-D_GNU_SOURCE -I$QJS"
ARMCC=/opt/rg35xx/bin/arm-buildroot-linux-gnueabihf-gcc
ARMFLAGS="-marm -mcpu=cortex-a9 -mfpu=neon-fp16 -mfloat-abi=hard"
ESB="esbuild --bundle --format=esm --target=es2022 --platform=neutral --log-level=warning"

die() { echo "build.sh: $*" >&2; exit 1; }

# $2 runs in image $1, from the repository root (/src)
run() {
  command -v docker >/dev/null || die "docker not found"
  docker image inspect "$1" >/dev/null 2>&1 || die "no Docker image '$1': run './build.sh image' (or set JS_IMAGE/TOOLCHAIN_IMAGE)"
  [ -f $U/web/src/game/game.ts ] && [ -f $QJS/quickjs.c ] || die "the submodules are missing: git submodule update --init"
  mkdir -p build
  docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$R":/src -w /src "$1" sh -c "set -e; $2"
}
js() { run "$JS_IMAGE" "$1"; }
armc() { run "$TOOLCHAIN_IMAGE" "$1"; }

image() {
  command -v docker >/dev/null || die "docker not found"
  docker build -t "$JS_IMAGE" - < docker/Dockerfile.js          # (no build context: neither Dockerfile copies anything)
  docker build -t "$TOOLCHAIN_IMAGE" - < docker/Dockerfile
}

# QuickJS objects, built once per architecture and level (they take most of the compile time)
qjs_objs() { # $1 = x86|arm
  D=build/obj-$1$OPT; CC=gcc; F=""
  [ "$1" = arm ] && CC=$ARMCC && F="$ARMFLAGS"
  echo "mkdir -p $D; for s in $QSRC; do o=$D/\$(basename \$s .c).o; [ -f \$o ] || $CC $OPT $F $CDEFS -c \$s -o \$o; done"
}

# the art upstream paints with Canvas at run time, painted here by its own code on Skia (js/tools/prebake.ts)
bake() {
  rm -rf build/baked
  js "$ESB js/tools/prebake.ts --platform=node --define:import.meta.env.VITE_BUILD='\"rg35xx\"' --outfile=build/prebake.mjs && node build/prebake.mjs $U/web/public build/baked"
  datatree build/data
}
# everything the host reads (its --data folder) into $1: upstream's game data, the graphics, the sound effects (the
# Standard set, the Lairware (Mac) set) and the QuickTime tunes
datatree() {
  mkdir -p "$1/data" "$1/sounds/standard" "$1/music"
  cp $U/web/public/data/resources.json "$1/data/"
  graphics "$1/graphics"   # the twelve tile sets, the baked art, the Castilian fonts
  cp $U/web/public/sounds/*.wav "$1/sounds/"; cp $U/web/public/sounds/standard/*.wav "$1/sounds/standard/"
  cp $U/web/public/music/*.mov "$1/music/"
}
# every graphic the host reads, into $1: upstream's PNGs as they are (not the Apple II minis, which nothing draws, nor
# the dungeon mask, painted into the baked sheets), the baked art and converted GIF/JPG, the Castilian fonts (Standard's
# made by hand, the others by tools/spanishfonts.py)
graphics() {
  mkdir -p "$1"
  for f in $U/web/public/graphics/*.png; do
    case "$f" in *-Mini.png|*/Standard-DungeonMasks.png) ;; *) cp "$f" "$1/" ;; esac
  done
  cp build/baked/*.png fonts/*.png "$1/"
}

u3js() {
  js "tsc -p js/u3/tsconfig.json && echo typecheck ok &&
      $ESB js/u3/main.ts --define:import.meta.env.VITE_BUILD='\"rg35xx\"' --outfile=build/u3.js && ls -l build/u3.js"
}
u3x86() {
  js "$(qjs_objs x86) && gcc $OPT $CDEFS -Wall -Wno-unused-parameter -Wno-format-truncation \$(sdl2-config --cflags) -o build/u3-x86 host/u3.c host/raster.c host/audio.c build/obj-x86$OPT/*.o \
      \$(sdl2-config --libs) -lSDL2_image -lm -lpthread && echo built build/u3-x86"
}
u3arm() {
  armc "S=\$($ARMCC -print-sysroot) && $(qjs_objs arm) &&
    $ARMCC $OPT $ARMFLAGS $CDEFS -DU3_GL -Wall -Wno-unused-parameter -Wno-format-truncation -I\$S/usr/include/SDL2 -D_REENTRANT -o build/u3-arm$OPT host/u3.c host/raster.c host/audio.c \
      build/obj-arm$OPT/*.o -lSDL2 -lSDL2_image -lGLESv2 -lm -lpthread &&
    /opt/rg35xx/bin/arm-buildroot-linux-gnueabihf-strip -o build/u3-arm$OPT.s build/u3-arm$OPT && echo built build/u3-arm$OPT"
}
# the bytecode, compiled by the x86 host (it is byte-identical to what the ARM host would make)
qbc() {
  [ -f build/u3.js ] && [ -f build/u3-x86 ] || die "qbc needs build/u3.js and build/u3-x86: run './build.sh u3js' and './build.sh u3x86'"
  js "build/u3-x86 --compile build/u3.js build/u3.qbc && ls -l build/u3.qbc"
}
# Phase 6: every English string the screen can show -> i18n/catalogue.json (with the last harvest, testkit/harvest.sh)
catalogue() {
  H=build/i18n/h$(cat build/i18n/last-harvest 2>/dev/null)
  js "$ESB js/tools/catalogue.ts --platform=node --define:import.meta.env.VITE_BUILD='\"rg35xx\"' --outfile=build/catalogue.mjs &&
      node build/catalogue.mjs $U/web/public $U/web/src . $H i18n/catalogue.json"
}
# Phase 6: the Castilian tables through i18n.ts: coverage of the catalogue, the composed lines, each string's room
i18ncheck() {
  js "mkdir -p build/i18n && $ESB js/tools/i18ncheck.ts --platform=node --define:import.meta.env.VITE_BUILD='\"rg35xx\"' --outfile=build/i18ncheck.mjs &&
      s=0; node build/i18ncheck.mjs i18n/catalogue.json > build/i18n/check.md || s=\$?; head -c 6000 build/i18n/check.md; exit \$s"
}
audiotest() {
  js "mkdir -p build/audiotest && gcc -O2 -Wall -Wno-unused-parameter \$(sdl2-config --cflags) -o build/audiotest/audiotest testkit/audiotest.c host/audio.c \$(sdl2-config --libs) -lm && build/audiotest/audiotest build/audiotest"
  python3 testkit/audiocheck.py build/audiotest
}

release() {
  bake; u3js; u3x86; qbc
  OPT=-O3; u3arm
  K="build/pak/Ultima III.pak"
  rm -rf build/pak && mkdir -p "$K"
  cp build/u3-arm-O3.s "$K/u3"; cp build/u3.qbc "$K/u3.qbc"; cp .github/README.md "$K/README.md"
  datatree "$K/data"
  du -sh "$K"; ls -l "$K"
}

# Phase 0
bench() {
  js "for e in bench startup viewbench soak; do
        $ESB js/\$e.ts --alias:node:fs=./js/shims/fs.ts --alias:node:path=./js/shims/path.ts --alias:node:url=./js/shims/url.ts --outfile=build/\$e.js
      done; cp js/bridge.js build/bridge.js; cp $U/web/public/data/resources.json build/resources.json; ls -l build/*.js"
}
x86() { js "gcc $OPT $CDEFS -o build/u3bench-x86 $QSRC host/u3bench.c -lm -lpthread && echo built build/u3bench-x86"; }
arm() {
  armc "$ARMCC $OPT $ARMFLAGS $CDEFS -o build/u3bench-arm$OPT $QSRC host/u3bench.c -lm -lpthread &&
    /opt/rg35xx/bin/arm-buildroot-linux-gnueabihf-strip -o build/u3bench-arm$OPT.s build/u3bench-arm$OPT && echo built build/u3bench-arm$OPT"
}

help() { sed -n '2,20p' "$R/build.sh" | sed 's/^# \{0,1\}//'; }

case "$1" in
  u3) bake; u3js; u3x86; qbc; u3arm ;;
  image|release|bake|u3js|u3x86|u3arm|qbc|catalogue|i18ncheck|audiotest|bench|x86|arm) "$1" ;;
  ""|-h|--help|help) help ;;
  *) help; die "unknown command '$1'" ;;
esac
