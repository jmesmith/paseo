import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import sharp from "sharp";

const execFileAsync = promisify(execFile);
const packageRoot = path.resolve(import.meta.dirname, "..");
const assetsDirectory = path.join(packageRoot, "assets");
const markPath = path.resolve(packageRoot, "../app/assets/images/butterfly-white.svg");
const paseoGreen = "#20744A";
const iconInset = 35;
const iconSize = 700;
const cornerRadius = 145;

const iconsetFiles = new Map([
  ["icon_16x16.png", 16],
  ["icon_16x16@2x.png", 32],
  ["icon_32x32.png", 32],
  ["icon_32x32@2x.png", 64],
  ["icon_128x128.png", 128],
  ["icon_128x128@2x.png", 256],
  ["icon_256x256.png", 256],
  ["icon_256x256@2x.png", 512],
  ["icon_512x512.png", 512],
  ["icon_512x512@2x.png", 1024],
]);

function addGreenIconShape(mark) {
  const openingTagEnd = mark.indexOf(">");
  if (openingTagEnd === -1) {
    throw new Error(`Invalid SVG: ${markPath}`);
  }

  const shapeSize = iconSize - iconInset * 2;
  const background = `<rect x="${iconInset}" y="${iconInset}" width="${shapeSize}" height="${shapeSize}" rx="${cornerRadius}" fill="${paseoGreen}"/>`;

  return `${mark.slice(0, openingTagEnd + 1)}\n${background}${mark.slice(openingTagEnd + 1)}`;
}

async function renderPng(svg, outputPath, size) {
  await sharp(svg).resize(size, size).png().toFile(outputPath);
}

const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "paseo-fork-icon-"));
const iconsetDirectory = path.join(temporaryDirectory, "Paseo-Fork.iconset");

try {
  await mkdir(iconsetDirectory);
  const mark = await readFile(markPath, "utf8");
  const icon = Buffer.from(addGreenIconShape(mark));

  await Promise.all([
    renderPng(icon, path.join(assetsDirectory, "icon.png"), 512),
    renderPng(icon, path.join(assetsDirectory, "32x32.png"), 32),
    renderPng(icon, path.join(assetsDirectory, "64x64.png"), 64),
    renderPng(icon, path.join(assetsDirectory, "128x128.png"), 128),
    renderPng(icon, path.join(assetsDirectory, "128x128@2x.png"), 256),
    ...[...iconsetFiles].map(([filename, size]) =>
      renderPng(icon, path.join(iconsetDirectory, filename), size),
    ),
  ]);

  await execFileAsync("/usr/bin/iconutil", [
    "-c",
    "icns",
    iconsetDirectory,
    "-o",
    path.join(assetsDirectory, "icon.icns"),
  ]);
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}
