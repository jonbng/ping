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
import { useEffect, useMemo } from "react";
import { Easing, useDerivedValue, useSharedValue, withTiming, type SharedValue } from "react-native-reanimated";
import { SHAPES, type Avatar } from "./catalog";
import { useBlobClock } from "./clock";
import { eyeParts, hairParts, inkFor, lighten, shapePath, type EyePart, type HairPart } from "./geometry";
import { blinkScaleY, bodyScale, glanceAmount, WOBBLE_MIN } from "./motion";

type Props = {
  avatar: Avatar;
  size: number;
  /** Live loudness 0..1. Above 0.02 the outline wobbles; breathing fades out by 0.05. */
  level?: SharedValue<number>;
  /** Seconds to offset this blob's breathe/blink cycle (prototype: -i*1.7s delay). */
  phase?: number;
  /** 0..1, shrinks the blob by up to 6% ("getting ready"). */
  squeeze?: SharedValue<number>;
  /**
   * Live talk: they have the app open. Awake eyes are fully open; away ones are drowsy, lids half down.
   * Undefined: always open (your own blob, the blob maker).
   */
  awake?: boolean;
  /** Awake: now and then glance up-right, toward your blob in the corner (about 1 s in every 6). */
  glance?: boolean;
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

export function Eye({ part }: { part: EyePart }) {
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

export function Hair({ part }: { part: HairPart }) {
  switch (part.kind) {
    case "fill":
      return <Path path={part.d} color={part.color} />;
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
    case "circle":
      return <Circle cx={part.cx} cy={part.cy} r={part.r} color={part.color} />;
  }
}

const AWAKE_EASE = { duration: 600, easing: Easing.bezier(0.22, 1, 0.36, 1) };
/** Drowsy eyes: this much of their height, a little lower. */
const DROWSY_LID = 0.42;
const DROWSY_DROP = 2.2;

export function Blob({ avatar, size, level, phase = 0, squeeze, awake = true, glance = false }: Props) {
  const zero = useSharedValue(0);
  const wake = useSharedValue(awake ? 1 : 0);
  useEffect(() => {
    wake.value = withTiming(awake ? 1 : 0, AWAKE_EASE);
  }, [awake, wake]);
  const glancing = useSharedValue(glance ? 1 : 0);
  useEffect(() => {
    glancing.value = glance ? 1 : 0;
  }, [glance, glancing]);
  const lv = level ?? zero;
  const sq = squeeze ?? zero;

  const harmonics = SHAPES[avatar.shape];
  const idlePath = useMemo(() => staticPath(avatar.shape), [avatar.shape]);
  const bounds = useMemo(() => idlePath.computeTightBounds(), [idlePath]);
  const ink = inkFor(avatar.color);
  const eyes = useMemo(() => eyeParts(avatar.eyes, ink), [avatar.eyes, ink]);
  const eyesY = useMemo(() => eyesCenterY(eyes), [eyes]);
  const gradient = useMemo(() => [lighten(avatar.color, 0.1), avatar.color], [avatar.color]);
  const hair = useMemo(() => hairParts(avatar.hair, avatar.hairColor), [avatar.hair, avatar.hairColor]);

  // Shared UI-thread clock in seconds; paused when no focused screen shows a blob or the app is backgrounded.
  const clock = useBlobClock();

  const path = useDerivedValue(() => {
    const l = lv.value;
    if (l <= WOBBLE_MIN) return idlePath;
    return Skia.Path.MakeFromSVGString(shapePath(harmonics, clock.value, l)) ?? idlePath;
  });

  const bodyTransform = useDerivedValue(() => [{ scale: bodyScale(clock.value, phase, lv.value, sq.value) }]);
  const eyesTransform = useDerivedValue(() => {
    const w = wake.value;
    const g = glancing.value * w * glanceAmount(clock.value, phase);
    return [
      { translateX: 3.5 * g },
      { translateY: DROWSY_DROP * (1 - w) - 2.5 * g },
      { scaleY: (DROWSY_LID + (1 - DROWSY_LID) * w) * blinkScaleY(clock.value, phase) },
    ];
  });

  const center = vec(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);

  return (
    <Canvas style={{ width: size, height: size }}>
      <Group transform={[{ scale: size / 100 }]}>
        <Group origin={center} transform={bodyTransform}>
          {hair.back.map((part, i) => (
            <Hair key={i} part={part} />
          ))}
          <Path path={path}>
            <LinearGradient
              start={vec(0, bounds.y)}
              end={vec(0, bounds.y + bounds.height)}
              colors={gradient}
            />
          </Path>
          {/* Caps hug the blob's outline: fill bands clipped to the body path. */}
          <Group clip={idlePath}>
            {hair.cap.map((part, i) => (
              <Hair key={i} part={part} />
            ))}
          </Group>
          <Group origin={vec(50, eyesY)} transform={eyesTransform}>
            {eyes.map((part, i) => (
              <Eye key={i} part={part} />
            ))}
          </Group>
          {hair.front.map((part, i) => (
            <Hair key={i} part={part} />
          ))}
        </Group>
      </Group>
    </Canvas>
  );
}
