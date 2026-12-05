// A camera still → pixels → a friend code. Skia decodes the JPEG and shrinks its centre square (what the round
// lens shows) to a small raster, which read.ts walks in plain JS.
import { AlphaType, ColorType, FilterMode, MipmapMode, Skia } from "@shopify/react-native-skia";
import { readCode } from "./read";

/** Side of the square the reader sees, px. A code needs ~80 px of it (tested down to that). */
const N = 360;

export function readPhoto(base64: string): string | null {
  const data = Skia.Data.fromBase64(base64);
  const img = Skia.Image.MakeImageFromEncoded(data);
  const surface = img ? Skia.Surface.Make(N, N) : null;
  try {
    if (!img || !surface) return null;
    const w = img.width();
    const h = img.height();
    const s = Math.min(w, h);
    const canvas = surface.getCanvas();
    canvas.drawImageRectOptions(
      img,
      Skia.XYWHRect((w - s) / 2, (h - s) / 2, s, s),
      Skia.XYWHRect(0, 0, N, N),
      FilterMode.Linear,
      MipmapMode.Linear,
    );
    surface.flush();
    const shot = surface.makeImageSnapshot();
    const px = shot.readPixels(0, 0, { width: N, height: N, colorType: ColorType.RGBA_8888, alphaType: AlphaType.Unpremul });
    shot.dispose();
    return px instanceof Uint8Array ? readCode({ data: px, width: N, height: N }) : null;
  } finally {
    surface?.dispose();
    img?.dispose();
    data.dispose();
  }
}

/** The smallest still size that still gives the reader plenty ("1280x960" style names; others are skipped). */
export function pickPictureSize(sizes: readonly string[]): string | undefined {
  let best: { name: string; area: number } | undefined;
  for (const name of sizes) {
    const m = /^(\d+)x(\d+)$/.exec(name);
    if (!m) continue;
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (Math.min(w, h) < 720) continue;
    if (!best || w * h < best.area) best = { name, area: w * h };
  }
  return best?.name;
}
