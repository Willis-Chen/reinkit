/** Logical keys on keyboard.press v1. Each runtime advertises its supported subset. */
export const keyboardKeys = [
  "Enter",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Backspace",
  "Delete",
  "Space",
] as const
export type KeyboardKey = (typeof keyboardKeys)[number]
