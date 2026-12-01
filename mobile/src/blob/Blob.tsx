import {
  Canvas,
  Circle,
  Group,
  LinearGradient,
  Oval,
  Path,
  RoundedRect,
  Skia,
  vec,
  type SkPath,
} from "@shopify/react-native-skia";
import { useMemo } from "react";
import { useDerivedValue, useFrameCallback, useSharedValue, type SharedValue } from "react-native-reanimated";
import { SHAPES, type Avatar } from "./catalog";
import { eyeParts, inkFor, lighten, shapePath, type EyePart } from "./geometry";

const BREATHE_S = 5; // scale 1 → 1.018 → 1
const BREATHE_AMP = 0.018;
const BLINK_EVERY_S = 7;
const BLINK_AT_S = 0.97 * BLINK_EVERY_S; // the prototype's keyframe: closed at 97%
const BLINK_HALF_S = 0.06; // ~120 ms closed-and-open
const BLINK_MIN = 0.08;
const WOBBLE_MIN = 0.02;
const SQUEEZE_MAX = 0.06;

type Props = {
  avatar: Avatar;
  size: number;
  /** Live loudness 0..1. Above 0.02 the outline wobbles and breathing pauses. */
  level?: SharedValue<number>;
  /** Seconds to offset this blob's breathe/blink cycle (prototype: -i*1.7s delay). */
  phase?: number;
  /** 0..1, shrinks the blob by up to 6% ("getting ready"). */
  squeeze?: SharedValue<number>;
};

const pathCache = new Map<string, SkPath>();
function staticPath(shape: Avatar["shape"]): SkPath {
  let p = pathCache.get(shape);
  if (!p) {
    p = Skia.Path.MakeFromSVGString(shapePath(SHAPES[shape]))!;
    pathCache.set(shape, p);
  }
  return p;
}

/** Vertical centre of the eyes' fill box, the blink's scale origin. */
function eyesCenterY(parts: EyePart[]): number {
  let top = Infinity;
  let bottom = -Infinity;
  for (const p of parts) {
    let a: number;
    let b: number;
    if (p.kind === "circle") [a, b] = [p.cy - p.r, p.cy + p.r];
    else if (p.kind === "ellipse") [a, b] = [p.cy - p.ry, p.cy + p.ry];
    else if (p.kind === "capsule") [a, b] = [p.y, p.y + p.h];
    else {
      const r = Skia.Path.MakeFromSVGString(p.d)!.computeTightBounds();
      [a, b] = [r.y, r.y + r.height];
    }
    top = Math.min(top, a);
    bottom = Math.max(bottom, b);
  }
  return (top + bottom) / 2;
}

function Eye({ part }: { part: EyePart }) {
  switch (part.kind) {
    case "circle":
      return <Circle cx={part.cx} cy={part.cy} r={part.r} color={part.fill} />;
    case "ellipse":
      return <Oval x={part.cx - part.rx} y={part.cy - part.ry} width={part.rx * 2} height={part.ry * 2} color={part.fill} />;
    case "capsule":
      return (
        <Group
          origin={vec(part.x + part.w / 2, part.y + part.h / 2)}
          transform={[{ rotate: (part.rotate * Math.PI) / 180 }]}
        >
          <RoundedRect x={part.x} y={part.y} width={part.w} height={part.h} r={part.w / 2} color={part.fill} />
        </Group>
      );
    case "stroke":
      return (
        <Path
          path={part.d}
          style="stroke"
          strokeWidth={part.width}
          strokeCap="round"
          strokeJoin="round"
          color={part.color}
        />
      );
  }
}

export function Blob({ avatar, size, level, phase = 0, squeeze }: Props) {
  const zero = useSharedValue(0);
  const lv = level ?? zero;
  const sq = squeeze ?? zero;

  const harmonics = SHAPES[avatar.shape];
  const idlePath = useMemo(() => staticPath(avatar.shape), [avatar.shape]);
  const bounds = useMemo(() => idlePath.computeTightBounds(), [idlePath]);
  const ink = inkFor(avatar.color);
  const eyes = useMemo(() => eyeParts(avatar.eyes, ink), [avatar.eyes, ink]);
  const eyesY = useMemo(() => eyesCenterY(eyes), [eyes]);
  const gradient = useMemo(() => [lighten(avatar.color, 0.1), avatar.color], [avatar.color]);

  // UI-thread clock in seconds; no JS-thread loop.
  const clock = useSharedValue(0);
  useFrameCallback(({ timeSinceFirstFrame }) => {
    "worklet";
    clock.value = timeSinceFirstFrame / 1000;
  });

  const path = useDerivedValue(() => {
    const l = lv.value;
    if (l <= WOBBLE_MIN) return idlePath;
    return Skia.Path.MakeFromSVGString(shapePath(harmonics, clock.value, l)) ?? idlePath;
  });

  const bodyTransform = useDerivedValue(() => {
    let s = 1;
    if (lv.value <= WOBBLE_MIN) {
      const u = ((((clock.value + phase) % BREATHE_S) + BREATHE_S) % BREATHE_S) / BREATHE_S;
      s += (BREATHE_AMP * (1 - Math.cos(2 * Math.PI * u))) / 2;
    }
    const q = Math.min(1, Math.max(0, sq.value));
    return [{ scale: s * (1 - SQUEEZE_MAX * q) }];
  });

  const eyesTransform = useDerivedValue(() => {
    const lt = (((clock.value + phase) % BLINK_EVERY_S) + BLINK_EVERY_S) % BLINK_EVERY_S;
    const k = Math.max(0, 1 - Math.abs(lt - BLINK_AT_S) / BLINK_HALF_S);
    return [{ scaleY: 1 - (1 - BLINK_MIN) * k }];
  });

  const center = vec(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);

  return (
    <Canvas style={{ width: size, height: size }}>
      <Group transform={[{ scale: size / 100 }]}>
        <Group origin={center} transform={bodyTransform}>
          <Path path={path}>
            <LinearGradient
              start={vec(0, bounds.y)}
              end={vec(0, bounds.y + bounds.height)}
              colors={gradient}
            />
          </Path>
          <Group origin={vec(50, eyesY)} transform={eyesTransform}>
            {eyes.map((part, i) => (
              <Eye key={i} part={part} />
            ))}
          </Group>
        </Group>
      </Group>
    </Canvas>
  );
}
