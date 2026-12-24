import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import sharp from "sharp";

import type { Brand } from "./brand.ts";

/** Every picture of T3 Code's in these folders is its icon, in some size. */
const ICON_FOLDERS = ["assets/dev", "assets/nightly", "assets/prod", "apps/web/public"];
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
/** Of a Mac icon's canvas, which is wider than the icon. */
const MAC_SHARE = 824 / 1024;
const CORNER = 0.225;

async function roundedIcon(icon: string, canvas: number, share = 1): Promise<Buffer> {
  const size = Math.round(canvas * share);
  const corners = `<svg width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${size * CORNER}"/></svg>`;
  const rounded = await sharp(icon)
    .resize(size, size)
    .ensureAlpha()
    .composite([{ input: Buffer.from(corners), blend: "dest-in" }])
    .png()
    .toBuffer();
  if (size === canvas) return rounded;
  const edge = Math.round((canvas - size) / 2);
  return sharp({ create: { width: canvas, height: canvas, channels: 4, background: "#0000" } })
    .composite([{ input: rounded, left: edge, top: edge }])
    .png()
    .toBuffer();
}

/** Windows takes PNG pictures in here, all sizes one after the other behind a table of contents. */
function icoFile(pictures: ReadonlyArray<{ readonly size: number; readonly png: Buffer }>): Buffer {
  const contents = Buffer.alloc(6 + 16 * pictures.length);
  contents.writeUInt16LE(1, 2);
  contents.writeUInt16LE(pictures.length, 4);
  let offset = contents.length;
  pictures.forEach(({ size, png }, index) => {
    const at = 6 + 16 * index;
    // One byte each, where 0 stands for 256.
    contents.writeUInt8(size % 256, at);
    contents.writeUInt8(size % 256, at + 1);
    contents.writeUInt16LE(1, at + 4);
    contents.writeUInt16LE(32, at + 6);
    contents.writeUInt32LE(png.length, at + 8);
    contents.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([contents, ...pictures.map(({ png }) => png)]);
}

/** Behind the two icons in the window of the Mac installer, 640 by 432. */
const macInstallerPicture = ({ name }: Brand) => `<?xml version="1.0"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="864" viewBox="0 0 640 432">
  <rect width="640" height="432" fill="#F4F4F6"/>
  <text x="320" y="96" fill="#303034" font-family="Helvetica" font-size="${Math.min(22, 560 / name.length)}" font-weight="700" text-anchor="middle">${name}</text>
  <path d="M262 214H372M356 198L372 214L356 230" stroke="#8A8A92" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;

/** Puts the brand's icon in the place of every picture that shows T3 Code's. */
export async function replaceArtwork(folder: string, brand: Brand): Promise<void> {
  const { width, height } = await sharp(brand.icon).metadata();
  if (width !== height || width < 1024) {
    throw new Error(`${brand.icon} must be square and at least 1024 pixels wide.`);
  }
  for (const icons of ICON_FOLDERS) {
    for (const file of NodeFS.readdirSync(NodePath.join(folder, icons))) {
      const path = NodePath.join(folder, icons, file);
      if (file.endsWith(".png")) {
        const { width: size } = await sharp(path).metadata();
        const share = file.includes("macos") ? MAC_SHARE : 1;
        NodeFS.writeFileSync(path, await roundedIcon(brand.icon, size, share));
      } else if (file.endsWith(".ico")) {
        const pictures = ICO_SIZES.map(async (size) => ({
          size,
          png: await roundedIcon(brand.icon, size),
        }));
        NodeFS.writeFileSync(path, icoFile(await Promise.all(pictures)));
      }
    }
  }
  const installer = NodePath.join(folder, "apps/desktop/resources/dmg");
  NodeFS.rmSync(NodePath.join(installer, "dmg-background-nightly.svg"));
  NodeFS.writeFileSync(
    NodePath.join(installer, "dmg-background-latest.svg"),
    macInstallerPicture(brand),
  );
}
