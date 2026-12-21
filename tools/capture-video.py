#!/usr/bin/env python3
"""Capture the running Ultima III web game to an MP4, AIBeats-style.

Mirrors the capture half of AIBeats/zelda/youtube (capture_gfx.py / build.py):
  - find the game window (browser tab)
  - record it with ffmpeg x11grab at a fixed fps and high quality
  - encode h264 high, yuv420p, nearest-neighbour-friendly (no re-scale blur)

The thoughts line and the rest of the HUD are already drawn on the game canvas,
so they are captured as-is. With --overlay, a side panel is composited next to
the game showing the live thought, goal, gold, food, location, moves, marks and
time, read from the sidecar state (game must run with ?debug=1).

Usage:
  python3 tools/capture-video.py [out.mp4] [--fps 60] [--duration 120] [--title "Ultima III"]
  python3 tools/capture-video.py out.mp4 --overlay   # side panel (run sidecar.py too)
  # stop with Ctrl-C if --duration is omitted

Dependencies: ffmpeg, xdotool (both present on this machine). For --overlay also PIL.
"""
import argparse
import http.server
import json
import os
import signal
import subprocess
import sys
import threading
import time

CANDIDATE_TITLES = ["Ultima III", "ultima", "localhost:5173", "5173", "Vite", "vite"]
STATE_FILE = os.path.join(os.path.dirname(__file__), "..", "state.json")
SIDECAR_PORT = 8765


def find_window(titles):
    for t in titles:
        try:
            out = subprocess.check_output(["xdotool", "search", "--name", t],
                                         stderr=subprocess.DEVNULL, text=True)
            ids = [x for x in out.split() if x.strip()]
            if ids:
                return ids[0], t
        except subprocess.CalledProcessError:
            continue
    return None, None


def window_geometry(wid):
    out = subprocess.check_output(["xdotool", "getwindowgeometry", "--shell", wid],
                                 text=True)
    info = {}
    for line in out.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            info[k] = v
    return int(info["X"]), int(info["Y"]), int(info["WIDTH"]), int(info["HEIGHT"])


def run_sidecar():
    """Receive POSTs from the game (?debug=1) and write state.json."""
    class H(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            n = int(self.headers.get("Content-Length", 0))
            data = self.rfile.read(n)
            try:
                obj = json.loads(data)
                with open(STATE_FILE, "w") as f:
                    json.dump(obj, f)
            except Exception:
                pass
            self.send_response(204)
            self.end_headers()

        def do_OPTIONS(self):
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()

        def log_message(self, *a):
            pass

    http.server.ThreadingHTTPServer.allow_reuse_address = True
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", SIDECAR_PORT), H)
    srv.serve_forever()


def read_state():
    try:
        with open(STATE_FILE) as f:
            return json.load(f)
    except Exception:
        return {}


def render_panel(state, w, h, font):
    from PIL import Image, ImageDraw
    img = Image.new("RGB", (w, h), (16, 20, 28))
    d = ImageDraw.Draw(img)
    y = 12
    lines = [
        ("SEED", str(state.get("seed", "—"))),
        ("CHEATS", ", ".join(state.get("cheats", [])) or "none"),
        ("THOUGHT", state.get("thought", "—")),
        ("GOAL", state.get("goal", "—")),
        ("GOLD", str(state.get("gold", "—"))),
        ("FOOD", str(state.get("food", "—"))),
        ("LOC", f"{state.get('x','?')},{state.get('y','?')}  (map {state.get('map','?')})"),
        ("MOVES", str(state.get("moves", "—"))),
        ("ACTIVITY", str(state.get("activity", "—"))),
        ("LAST SHOP", str(state.get("lastShop", "—"))),
        ("COMBAT", str(state.get("combat", "—"))),
        ("AUTO", "ON" if state.get("autoJourney") else "off"),
    ]
    marks = state.get("marks", [])
    if marks:
        lines.append(("MARKS", " ".join(str(m) for m in marks)))
    for label, val in lines:
        d.text((12, y), label, fill=(120, 160, 220), font=font)
        d.text((12, y + 16), str(val)[:46], fill=(230, 235, 245), font=font)
        y += 46
    return img


def simple_capture(args, x, y, w, h):
    out_w, out_h = w * args.scale, h * args.scale
    cmd = ["ffmpeg", "-y"]
    if args.duration > 0:
        cmd += ["-t", str(args.duration)]
    cmd += [
        "-f", "x11grab", "-r", str(args.fps), "-s", f"{w}x{h}",
        "-i", f":0.0+{x},{y}",
        "-vf", f"scale={out_w}:{out_h}:flags=neighbor",
        "-c:v", "libx264", "-preset", "medium", "-crf", "18",
        "-pix_fmt", "yuv420p", "-profile:v", "high", "-r", str(args.fps),
        args.out,
    ]
    print("running:", " ".join(cmd))
    proc = subprocess.Popen(cmd)
    try:
        proc.wait()
    except KeyboardInterrupt:
        proc.send_signal(signal.SIGINT)
        proc.wait()
    print(f"saved {args.out}")


def overlay_capture(args, x, y, w, h):
    """Frame-by-frame compositing: game (left) + side panel (right) -> mp4."""
    from PIL import Image, ImageDraw

    # font
    try:
        from PIL import ImageFont
        font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", 14)
    except Exception:
        font = ImageFont.load_default()

    scale = args.scale
    gw, gh = w * scale, h * scale
    panel_w = 360
    total_w, total_h = gw + panel_w, gh

    # sidecar thread
    threading.Thread(target=run_sidecar, daemon=True).start()
    time.sleep(0.3)

    # ffmpeg capture -> rawvideo pipe
    cap_cmd = [
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "x11grab", "-r", str(args.fps), "-s", f"{w}x{h}",
        "-i", f":0.0+{x},{y}",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ]
    if args.duration > 0:
        cap_cmd = ["ffmpeg", "-y", "-t", str(args.duration)] + cap_cmd[1:]
    cap = subprocess.Popen(cap_cmd, stdout=subprocess.PIPE)

    # ffmpeg encoder <- rawvideo pipe
    enc_cmd = [
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{total_w}x{total_h}",
        "-r", str(args.fps), "-i", "pipe:0",
        "-c:v", "libx264", "-preset", "medium", "-crf", "18",
        "-pix_fmt", "yuv420p", "-profile:v", "high", "-r", str(args.fps),
        args.out,
    ]
    enc = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE)

    frame_bytes = w * h * 3
    out_frame_bytes = total_w * total_h * 3
    try:
        while True:
            data = cap.stdout.read(frame_bytes)
            if len(data) < frame_bytes:
                break
            import numpy as np
            frame = np.frombuffer(data, dtype="uint8").reshape(h, w, 3)
            # upscale game frame nearest-neighbour
            game_img = Image.fromarray(frame).resize((gw, gh), Image.NEAREST)
            panel = render_panel(read_state(), panel_w, gh, font)
            composite = Image.new("RGB", (total_w, total_h), (0, 0, 0))
            composite.paste(game_img, (0, 0))
            composite.paste(panel, (gw, 0))
            enc.stdin.write(composite.tobytes())
    except KeyboardInterrupt:
        pass
    finally:
        cap.stdout.close()
        cap.wait()
        enc.stdin.close()
        enc.wait()
    print(f"saved {args.out}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out", nargs="?", default="ultima3-capture.mp4")
    ap.add_argument("--fps", type=int, default=30)
    ap.add_argument("--duration", type=int, default=0, help="seconds; 0 = until Ctrl-C")
    ap.add_argument("--title", default=None, help="window title substring to search for")
    ap.add_argument("--scale", type=int, default=2, help="nearest-neighbour upscale factor")
    ap.add_argument("--overlay", action="store_true", help="composite a side panel with live game state")
    args = ap.parse_args()

    titles = [args.title] if args.title else CANDIDATE_TITLES
    wid, matched = find_window(titles)
    if wid is None:
        print("No game window found. Open the game in a browser first, then re-run.", file=sys.stderr)
        print("Tried titles:", titles, file=sys.stderr)
        sys.exit(1)
    print(f"found window {wid} via title {matched!r}")

    x, y, w, h = window_geometry(wid)
    print(f"window geometry: {w}x{h} at ({x},{y})")

    if args.overlay:
        print("overlay mode: run the game with ?debug=1 so the sidecar receives state.")
        overlay_capture(args, x, y, w, h)
    else:
        simple_capture(args, x, y, w, h)


if __name__ == "__main__":
    main()
