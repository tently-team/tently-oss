/**
 * Whether the last interaction was a pointer (mouse, touch, pen) or the
 * keyboard. Dialogs, sheets and menus use it on close: after a click they don't
 * hand focus back to the trigger (the browser would paint a stuck
 * `:focus-visible` ring on it), but after the keyboard they do — otherwise a
 * keyboard user lands on <body> and loses their place.
 */
let pointer = true;

if (typeof document !== 'undefined') {
  document.addEventListener(
    'pointerdown',
    () => {
      pointer = true;
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (e) => {
      // Modifier-only presses (e.g. ⌘ for a shortcut) don't make it keyboard use.
      if (!['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) pointer = false;
    },
    true,
  );
}

export function lastInteractionWasPointer(): boolean {
  return pointer;
}

/** The default `onCloseAutoFocus`: restore focus to the trigger only for keyboard users. */
export function restoreFocusForKeyboard(event: Event): void {
  if (lastInteractionWasPointer()) event.preventDefault();
}
