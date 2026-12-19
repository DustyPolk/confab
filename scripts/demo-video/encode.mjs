#!/usr/bin/env node
/**
 * Encodes test-results/demo-video/raw.webm into docs/media/demo.mp4 (H.264),
 * docs/media/demo.gif (palette-optimised preview), and docs/media/demo-poster.png.
 * Run through `pnpm demo:video`; needs ffmpeg on PATH (or FFMPEG=/path/to/ffmpeg).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const input = path.join(root, "test-results/demo-video/raw.webm");
const mediaDir = path.join(root, "docs/media");
const ffmpeg = process.env.FFMPEG ?? "ffmpeg";
/** Seconds before the end used for the poster frame (dark theme, attachment visible). */
const POSTER_BEFORE_END = process.env.POSTER_BEFORE_END ?? "2";

/** Seconds cut from the start: the recording opens on a blank page while the first load finishes. */
const TRIM_START = "1";

function run(args, seek = ["-ss", TRIM_START]) {
  execFileSync(ffmpeg, ["-y", "-loglevel", "error", ...seek, "-i", input, ...args], { stdio: "inherit" });
}

mkdirSync(mediaDir, { recursive: true });
run([
  "-an",
  "-c:v", "libx264",
  "-preset", "slow",
  "-crf", "24",
  "-pix_fmt", "yuv420p",
  "-r", "30",
  "-movflags", "+faststart",
  path.join(mediaDir, "demo.mp4"),
]);
run([
  "-vf",
  "fps=10,scale=720:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=80:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
  "-loop", "0",
  path.join(mediaDir, "demo.gif"),
]);
run(["-frames:v", "1", path.join(mediaDir, "demo-poster.png")], ["-sseof", `-${POSTER_BEFORE_END}`]);
console.log(`Wrote demo.mp4, demo.gif, demo-poster.png to ${mediaDir}`);
