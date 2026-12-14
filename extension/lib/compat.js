// Small shims for St API differences between GNOME Shell versions.
// Keeping them here means the UI code reads the same on every version.

import Clutter from 'gi://Clutter';
import St from 'gi://St';

/** A vertical St.BoxLayout. GNOME 48 replaced `vertical` with `orientation`. */
export function verticalBox(params = {}) {
    const box = new St.BoxLayout(params);
    if ('orientation' in box)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
    return box;
}

/**
 * Whether a grab from Main.pushModal() actually got the keyboard. GNOME 50
 * dropped Clutter.GrabState and Clutter.Grab.get_seat_state(): grabs there
 * always take the keyboard, as the shell's own pushModal() callers assume.
 */
export function grabHasKeyboard(grab) {
    if (typeof grab.get_seat_state !== 'function' || !Clutter.GrabState)
        return true;
    return (grab.get_seat_state() & Clutter.GrabState.KEYBOARD) !== 0;
}

/**
 * The vertical scrollbar of an St.ScrollView. GNOME 50 removed the
 * `vscroll` property; the bar is still one of the view's children.
 */
export function verticalScrollBar(scrollView) {
    if (scrollView.vscroll)
        return scrollView.vscroll;
    return scrollView.get_children().find(child =>
        child instanceof St.ScrollBar && child.orientation === Clutter.Orientation.VERTICAL) ?? null;
}
