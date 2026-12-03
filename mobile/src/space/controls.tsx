// The space's touchables: a press that gives (Tap), the pill buttons (Button), and the pill input (Field).
// Feedback is a quick, small settle (scale + dim) with the shared ease-out: no bounce, no ripple.
import { type Ref, useEffect, useState } from "react";
import {
  Pressable,
  Text,
  TextInput,
  type PressableProps,
  type StyleProp,
  type TextInputInstance,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { EASE, INK, MUTED, ui } from "./ui";

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);
const IN = { duration: 90, easing: EASE };
const OUT = { duration: 260, easing: EASE };

type TapProps = Omit<PressableProps, "style"> & {
  style?: StyleProp<ViewStyle>;
  /** How far it settles while pressed (1 = not at all). */
  pressScale?: number;
};

/** A Pressable that settles a little under the finger, and fades (not snaps) when it's disabled. */
export function Tap({ style, pressScale = 0.95, disabled, onPressIn, onPressOut, children, ...rest }: TapProps) {
  const down = useSharedValue(0);
  const off = useSharedValue(disabled ? 1 : 0);
  useEffect(() => {
    off.value = withTiming(disabled ? 1 : 0, OUT);
  }, [disabled, off]);
  const a = useAnimatedStyle(() => ({
    opacity: (1 - down.value * 0.25) * (1 - off.value * 0.7),
    transform: [{ scale: 1 - down.value * (1 - pressScale) }],
  }));
  return (
    <AnimatedPressable
      {...rest}
      disabled={disabled}
      onPressIn={(e) => {
        down.value = withTiming(1, IN);
        onPressIn?.(e);
      }}
      onPressOut={(e) => {
        down.value = withTiming(0, OUT);
        onPressOut?.(e);
      }}
      style={[style, a]}
    >
      {children}
    </AnimatedPressable>
  );
}

type ButtonProps = {
  label: string;
  onPress: () => void;
  /** Soft grey instead of ink. */
  light?: boolean;
  disabled?: boolean;
  busy?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<TextStyle>;
};

/** The pill button: ink (the step forward) or light (the other choice). */
export function Button({ label, onPress, light, disabled, busy, accessibilityLabel, style, textStyle }: ButtonProps) {
  const off = !!disabled || !!busy;
  return (
    <Tap
      onPress={onPress}
      disabled={off}
      style={[ui.go, ui.wide, light && ui.light, style]}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: off, busy: !!busy }}
    >
      <Text style={[ui.goText, light && ui.lightText, textStyle]}>{label}</Text>
    </Tap>
  );
}

/** The round → button next to an input. */
export function Arrow({ onPress, disabled, label = "next" }: { onPress: () => void; disabled?: boolean; label?: string }) {
  return (
    <Tap
      onPress={onPress}
      disabled={disabled}
      style={ui.go}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
    >
      <Text style={ui.arrow}>→</Text>
    </Tap>
  );
}

/** The pill input: deepens a shade while focused; ink caret and selection. */
export function Field({ style, onFocus, onBlur, ref, ...rest }: TextInputProps & { ref?: Ref<TextInputInstance> }) {
  const [focused, setFocused] = useState(false);
  return (
    <TextInput
      ref={ref}
      placeholderTextColor={MUTED}
      selectionColor={INK}
      cursorColor={INK}
      {...rest}
      onFocus={(e) => {
        setFocused(true);
        onFocus?.(e);
      }}
      onBlur={(e) => {
        setFocused(false);
        onBlur?.(e);
      }}
      style={[ui.input, focused && ui.inputFocused, style]}
    />
  );
}
