// The history popup: a search box over a scrollable list, opened at the pointer.
//
// Structure: the HistoryPopup actor itself is an invisible backdrop covering
// the whole stage, so a click anywhere outside the panel closes it. The
// visible panel is its child, positioned near the pointer, along with the
// rows' right-click menu. The gear in the header swaps the list for the
// settings view at the same size.
//
// Clicks: since GNOME 50, St.Button clicks are Clutter gestures, and an actor
// that stops a button press cancels every gesture on that press, including
// the buttons it contains. So no handler here may stop a press that lands on
// a button it doesn't own.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';

import {grabHasKeyboard, verticalBox, verticalScrollBar} from './compat.js';
import {HistoryRow} from './historyRow.js';
import {RowMenu} from './rowMenu.js';
import {DIM_OPACITY, SETTINGS_HINT, SettingsView, separator} from './settingsView.js';

const KEY_HINT = '↑↓ select    ⏎ paste    Tab fuzzy/exact    Ctrl+P pin    Shift+Del remove';
// Pinned entries double as a quick list: with the search box empty, digit
// keys 1-9 then 0 paste the first ten pinned entries, in pinned order.
const QUICK_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
// A pinned row being dragged to a new place.
const DRAG_OPACITY = 160;

export const HistoryPopup = GObject.registerClass(
class HistoryPopup extends St.Widget {
    /**
     * @param {object} deps
     * @param {import('./daemonClient.js').DaemonClient} deps.client
     * @param {import('gi://Gio').default.Settings} deps.settings
     * @param {(entry: import('./daemonClient.js').HistoryEntry) => void} deps.onChoose
     */
    _init({client, settings, onChoose}) {
        super._init({reactive: true, visible: false});
        this.add_constraint(new Clutter.BindConstraint({
            source: global.stage,
            coordinate: Clutter.BindCoordinate.ALL,
        }));

        this._client = client;
        this._settings = settings;
        this._onChoose = onChoose;

        this._grab = null;
        this._mode = 'fuzzy';
        this._rows = [];
        this._selectedIndex = -1;
        this._lastQuery = null;
        // Bumped on every search and on close. A reply whose number is no
        // longer current is stale (the user kept typing) and gets dropped.
        this._requestSeq = 0;
        // A press on a pinned row that may turn into a drag; see _onDragEvent().
        this._drag = null;

        this._buildPanel();
        this._menu = new RowMenu();
        this.add_child(this._menu.actor);

        // A press that bubbles all the way up here may have landed outside the panel.
        this.connect('button-press-event', (_actor, event) => {
            const target = global.stage.get_event_actor(event);
            if (this._panel.contains(target) || this._menu.actor.contains(target))
                return Clutter.EVENT_PROPAGATE;
            this.close();
            return Clutter.EVENT_STOP;
        });
        // Seen before any child: dismissing the menu and dragging rows.
        this.connect('captured-event', (_actor, event) => this._onCapturedEvent(event));
    }

    // ---- public -----------------------------------------------------------

    toggle() {
        // While a new shortcut is being recorded, pressing the current one
        // (which Mutter grabs before we see it) just ends the recording.
        if (this._settingsView.isRecording)
            this._settingsView.cancelRecording();
        else if (this.visible)
            this.close();
        else
            this.open();
    }

    open() {
        if (this.visible)
            return;

        const [pointerX, pointerY] = global.get_pointer();
        this.get_parent()?.set_child_above_sibling(this, null);
        this.show();

        this._grab = Main.pushModal(this, {actionMode: Shell.ActionMode.POPUP});
        if (!grabHasKeyboard(this._grab)) {
            // Something else holds the keyboard (an open menu, say). Back off.
            Main.popModal(this._grab);
            this._grab = null;
            this.hide();
            return;
        }

        this._mode = this._settings.get_string('default-search-mode');
        this._panel.width = this._settings.get_int('popup-width');
        this._lockModeLabelWidth();
        this._updateModeLabel();
        this._searchEntry.set_text('');
        this._placeNear(pointerX, pointerY);
        this._searchEntry.grab_key_focus();
        this._refresh();
    }

    close() {
        if (!this.visible)
            return;
        this._requestSeq++;
        this._menu.close();
        this._endDrag();
        this._showSettings(false);
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this.hide();
        this._setRows([]);
        this._lastQuery = null;
    }

    refreshIfOpen() {
        if (this.visible)
            this._refresh();
    }

    // ---- layout -----------------------------------------------------------

    _buildPanel() {
        // candidate-popup-content: the shell theme's own popup background,
        // border and shadow, so the panel follows light/dark like the shell does.
        this._panel = verticalBox({style_class: 'candidate-popup-content gcm-clipboard-popup', reactive: true});

        const header = new St.BoxLayout({style_class: 'gcm-clipboard-header', x_expand: true});
        this._header = header;
        this._searchEntry = new St.Entry({
            style_class: 'gcm-clipboard-search',
            hint_text: 'Search clipboard…',
            can_focus: true,
            x_expand: true,
        });
        this._modeLabel = new St.Label({
            style_class: 'gcm-clipboard-mode',
            y_align: Clutter.ActorAlign.CENTER,
            opacity: DIM_OPACITY,
        });
        const gear = new St.Button({
            style_class: 'icon-button gcm-clipboard-icon-button',
            child: new St.Icon({icon_name: 'emblem-system-symbolic'}),
            accessible_name: 'Settings',
            can_focus: false, // typing stays in the search box
            y_align: Clutter.ActorAlign.CENTER,
        });
        gear.connect('clicked', () => this._showSettings(true));
        header.add_child(this._searchEntry);
        header.add_child(this._modeLabel);
        header.add_child(gear);

        this._list = verticalBox({style_class: 'gcm-clipboard-list', x_expand: true});
        this._scroll = new St.ScrollView({
            style_class: 'gcm-clipboard-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
        });
        this._scroll.set_child(this._list);
        // St adds the child after its scrollbars, so the rows would paint over
        // the overlay scrollbar and take its clicks. Put the bar back on top.
        const vscroll = verticalScrollBar(this._scroll);
        if (vscroll)
            this._scroll.set_child_above_sibling(vscroll, null);

        this._status = new St.Label({style_class: 'gcm-clipboard-status', visible: false, opacity: DIM_OPACITY});
        this._hint = new St.Label({style_class: 'gcm-clipboard-hint', text: KEY_HINT, opacity: DIM_OPACITY});

        this._settingsView = new SettingsView({
            client: this._client,
            settings: this._settings,
            onBack: () => this._showSettings(false),
        });
        this._settingsView.actor.visible = false;
        this._inSettings = false;

        for (const child of [header, this._status, this._scroll, this._settingsView.actor, this._hint])
            this._panel.add_child(child);
        this.add_child(this._panel);
        // Key presses bubble up here from whichever settings control has focus.
        this._panel.connect('key-press-event', (_actor, event) =>
            this._inSettings ? this._settingsView.handleKey(event) : Clutter.EVENT_PROPAGATE);

        const text = this._searchEntry.clutter_text;
        text.connect('text-changed', () => this._refresh());
        text.connect('key-press-event', (_actor, event) => this._onKeyPress(event));
    }

    _workArea() {
        return Main.layoutManager.getWorkAreaForMonitor(global.display.get_current_monitor());
    }

    _placeNear(x, y) {
        const area = this._workArea();
        const width = this._panel.width;
        const [, height] = this._panel.get_preferred_height(width);

        const left = Math.max(area.x, Math.min(x, area.x + area.width - width));
        // Open below the pointer, or above it when there isn't room below.
        const fitsBelow = y + height <= area.y + area.height;
        const top = fitsBelow ? y : Math.max(area.y, y - height);
        this._panel.set_position(Math.round(left), Math.round(top));
    }

    // Pin the label to the wider of its two texts so toggling the mode never
    // resizes the search entry. Measured here because it needs the theme.
    _lockModeLabelWidth() {
        if (this._modeLabelWidth)
            return;
        this._modeLabel.set_width(-1);
        let widest = 0;
        for (const text of ['Fuzzy', 'Exact']) {
            this._modeLabel.text = text;
            widest = Math.max(widest, this._modeLabel.get_preferred_width(-1)[1]);
        }
        this._modeLabelWidth = Math.ceil(widest);
        this._modeLabel.set_width(this._modeLabelWidth);
    }

    _showSettings(show) {
        if (show === this._inSettings)
            return;
        if (show) {
            // Same header height as the list view, so the panel doesn't move.
            this._settingsView.header.height = this._header.height;
        } else {
            this._settingsView.leave();
        }
        this._inSettings = show;
        this._header.visible = !show;
        this._scroll.visible = !show;
        this._status.visible = !show && Boolean(this._status.text);
        this._settingsView.actor.visible = show;
        this._hint.text = show ? SETTINGS_HINT : KEY_HINT;
        if (show)
            this._settingsView.refresh();
        else if (this.visible)
            this._searchEntry.grab_key_focus();
    }

    _updateModeLabel() {
        this._modeLabel.text = this._mode === 'fuzzy' ? 'Fuzzy' : 'Exact';
    }

    _showStatus(message) {
        // A refresh can land while settings are showing (lowering the limit prunes history).
        this._status.visible = Boolean(message) && !this._inSettings;
        this._status.text = message ?? '';
    }

    // ---- data -------------------------------------------------------------

    async _refresh() {
        const seq = ++this._requestSeq;
        const query = this._searchEntry.get_text();
        const limit = this._settings.get_int('result-limit');

        let entries;
        try {
            entries = await this._client.search(query, this._mode, limit);
        } catch (error) {
            console.error(`gcm-clipboard: search failed: ${error.message}`);
            if (seq === this._requestSeq) {
                this._setRows([]);
                this._showStatus('Clipboard daemon is not responding');
            }
            return;
        }
        if (seq !== this._requestSeq)
            return;

        // Same query (e.g. a refresh after pinning): keep the selection where
        // it was. New query: start from the best match.
        const keepId = query === this._lastQuery ? this._selectedEntry()?.id : null;
        this._lastQuery = query;
        this._setRows(entries, keepId);

        if (entries.length === 0)
            this._showStatus(query ? 'No matches' : 'Clipboard history is empty');
        else
            this._showStatus(null);
    }

    _setRows(entries, keepId = null) {
        this._endDrag();
        this._list.destroy_all_children();
        this._selectedIndex = -1;
        this._rows = entries.map(entry => {
            const row = new HistoryRow(entry);
            row.connect('clicked', (_row, button) => {
                if (button === Clutter.BUTTON_SECONDARY) {
                    const [x, y] = global.get_pointer();
                    this._openMenu(row, x, y);
                } else {
                    this._choose(entry);
                }
            });
            this._list.add_child(row);
            return row;
        });
        // Daemon results list pinned entries first. Mark where they end.
        const nPinned = this._pinnedRowCount();
        if (nPinned > 0 && nPinned < this._rows.length)
            this._list.insert_child_at_index(listSeparator(), nPinned);
        this._numberQuickKeys();
        const kept = this._rows.findIndex(row => row.entry.id === keepId);
        this._select(kept >= 0 ? kept : 0);
    }

    // ---- selection -------------------------------------------------------

    _select(index) {
        if (this._rows.length === 0)
            return;
        this._rows[this._selectedIndex]?.setSelected(false);
        this._selectedIndex = Math.max(0, Math.min(index, this._rows.length - 1));
        const row = this._rows[this._selectedIndex];
        row.setSelected(true);
        ensureActorVisibleInScrollView(this._scroll, row);
    }

    _selectedEntry() {
        return this._rows[this._selectedIndex]?.entry ?? null;
    }

    _choose(entry) {
        this.close();
        this._onChoose(entry);
    }

    _togglePinned(entry) {
        this._client.setPinned(entry.id, !entry.pinned).catch(logFailure('toggle pin'));
    }

    _remove(entry) {
        this._client.delete(entry.id).catch(logFailure('delete entry'));
    }

    // ---- quick keys -------------------------------------------------------

    // Only with an empty search are the pinned rows in pinned order, so only
    // then do the numbers (and the digit keys) apply.
    _quickKeysActive() {
        return this._searchEntry.get_text() === '' && !this._inSettings;
    }

    _numberQuickKeys() {
        const active = this._quickKeysActive();
        this._rows.slice(0, this._pinnedRowCount()).forEach((row, i) =>
            row.setQuickKey(active ? QUICK_KEYS[i] ?? null : null));
    }

    /** The row a digit key pastes, or null. */
    _quickKeyRow(event) {
        if (!this._quickKeysActive())
            return null;
        const state = event.get_state();
        const modifiers = Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD1_MASK |
            Clutter.ModifierType.SUPER_MASK;
        if ((state & modifiers) !== 0)
            return null;
        // The character, not the keysym, so the number row and keypad both work.
        const digit = String.fromCodePoint(event.get_key_unicode() || 0x20);
        const index = QUICK_KEYS.indexOf(digit);
        return index >= 0 && index < this._pinnedRowCount() ? this._rows[index] : null;
    }

    _pinnedRowCount() {
        const index = this._rows.findIndex(row => !row.entry.pinned);
        return index < 0 ? this._rows.length : index;
    }

    // ---- row menu ---------------------------------------------------------

    _openMenu(row, x, y) {
        this._select(this._rows.indexOf(row));
        const {entry} = row;
        this._menu.open([
            {label: entry.pinned ? 'Unpin' : 'Pin', activate: () => this._togglePinned(entry)},
            {label: 'Remove', activate: () => this._remove(entry)},
        ], x, y, this._workArea());
    }

    _openMenuForSelection() {
        const row = this._rows[this._selectedIndex];
        if (!row)
            return;
        const [x, y] = row.get_transformed_position();
        const [width, height] = row.get_transformed_size();
        this._openMenu(row, x + width / 2, y + height);
        this._menu.selectFirst();
    }

    _onCapturedEvent(event) {
        const type = event.type();
        if (this._menu.isOpen) {
            const pressed = type === Clutter.EventType.BUTTON_PRESS ||
                type === Clutter.EventType.TOUCH_BEGIN;
            // A press outside the menu only closes it: stopping it here also
            // keeps the row underneath from being clicked.
            if (pressed && !this._menu.actor.contains(global.stage.get_event_actor(event))) {
                this._menu.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }
        return this._onDragEvent(event, type);
    }

    // ---- dragging pinned rows ---------------------------------------------
    //
    // Pinned rows can be dragged into a new order when the search is empty
    // (with a query the list is ranked by match, not by pinned order). The
    // row moves live in the list; the daemon gets the new place on release.
    // Stopping the first drag motion cancels the row's click, so a drag never
    // pastes.

    _onDragEvent(event, type) {
        switch (type) {
        case Clutter.EventType.BUTTON_PRESS: {
            this._endDrag();
            if (event.get_button() !== Clutter.BUTTON_PRIMARY || this._inSettings ||
                this._searchEntry.get_text() !== '' || this._pinnedRowCount() < 2)
                return Clutter.EVENT_PROPAGATE;
            const row = this._rowContaining(global.stage.get_event_actor(event));
            if (row?.entry.pinned)
                this._drag = {row, startY: event.get_coords()[1], from: this._rows.indexOf(row), active: false};
            return Clutter.EVENT_PROPAGATE;
        }
        case Clutter.EventType.MOTION: {
            if (!this._drag)
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            if (!this._drag.active) {
                const threshold = St.Settings.get().drag_threshold;
                if (Math.abs(y - this._drag.startY) < threshold)
                    return Clutter.EVENT_PROPAGATE;
                this._beginDrag();
            }
            this._dragTo(x, y);
            return Clutter.EVENT_STOP;
        }
        case Clutter.EventType.BUTTON_RELEASE: {
            const drag = this._drag;
            if (!drag?.active) {
                this._drag = null;
                return Clutter.EVENT_PROPAGATE;
            }
            this._endDrag();
            const to = this._rows.indexOf(drag.row);
            if (to !== drag.from) {
                this._client.movePinned(drag.row.entry.id, to).catch(error => {
                    logFailure('move pinned entry')(error);
                    this._refresh(); // put the rows back as the daemon has them
                });
            }
            return Clutter.EVENT_STOP;
        }
        default:
            return Clutter.EVENT_PROPAGATE;
        }
    }

    _rowContaining(actor) {
        for (; actor && actor !== this._list; actor = actor.get_parent()) {
            if (actor instanceof HistoryRow)
                return actor;
        }
        return null;
    }

    _beginDrag() {
        const {row} = this._drag;
        this._drag.active = true;
        // Before GNOME 50 the button tracks the press itself; let it go.
        row.fake_release();
        row.opacity = DRAG_OPACITY;
        this._select(this._rows.indexOf(row));
    }

    _dragTo(x, y) {
        const {row} = this._drag;
        const [ok, , listY] = this._list.transform_stage_point(x, y);
        if (!ok)
            return;
        // Lay the other pinned rows out as if the dragged one weren't there,
        // and drop it before the first whose middle is below the pointer.
        // Working from that layout, not the live one, keeps it from flickering.
        const others = this._rows.slice(0, this._pinnedRowCount()).filter(r => r !== row);
        let top = 0;
        let to = others.length;
        for (const [i, other] of others.entries()) {
            const height = other.height;
            if (listY < top + height / 2) {
                to = i;
                break;
            }
            top += height;
        }
        const from = this._rows.indexOf(row);
        if (to === from)
            return;
        this._rows.splice(from, 1);
        this._rows.splice(to, 0, row);
        this._list.set_child_at_index(row, to);
        this._selectedIndex = to;
        this._numberQuickKeys();
        ensureActorVisibleInScrollView(this._scroll, row);
    }

    _endDrag() {
        if (this._drag?.active)
            this._drag.row.opacity = 255;
        this._drag = null;
    }

    // ---- keys -------------------------------------------------------------

    _onKeyPress(event) {
        const key = event.get_key_symbol();
        const state = event.get_state();
        const ctrl = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const shift = (state & Clutter.ModifierType.SHIFT_MASK) !== 0;
        const entry = this._selectedEntry();

        if (this._menu.isOpen && this._menu.handleKey(key) === Clutter.EVENT_STOP)
            return Clutter.EVENT_STOP;

        // A digit with a matching pinned entry pastes it; any other digit
        // goes into the search box like normal text.
        const quickRow = this._quickKeyRow(event);
        if (quickRow) {
            this._choose(quickRow.entry);
            return Clutter.EVENT_STOP;
        }

        switch (key) {
        case Clutter.KEY_Menu:
            this._openMenuForSelection();
            break;
        case Clutter.KEY_F10:
            if (!shift)
                return Clutter.EVENT_PROPAGATE;
            this._openMenuForSelection();
            break;
        case Clutter.KEY_Escape:
            this.close();
            break;
        case Clutter.KEY_Down:
            this._select(this._selectedIndex + 1);
            break;
        case Clutter.KEY_Up:
            this._select(this._selectedIndex - 1);
            break;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
            if (entry)
                this._choose(entry);
            break;
        case Clutter.KEY_Tab:
        case Clutter.KEY_ISO_Left_Tab:
            this._mode = this._mode === 'fuzzy' ? 'exact' : 'fuzzy';
            this._updateModeLabel();
            this._refresh();
            break;
        case Clutter.KEY_Delete:
            if (!shift)
                return Clutter.EVENT_PROPAGATE; // plain Delete edits the search text
            if (entry)
                this._remove(entry);
            break;
        case Clutter.KEY_p:
        case Clutter.KEY_P:
            if (!ctrl)
                return Clutter.EVENT_PROPAGATE;
            if (entry)
                this._togglePinned(entry);
            break;
        default:
            return Clutter.EVENT_PROPAGATE;
        }
        // The daemon's HistoryChanged signal triggers the refresh after
        // delete/pin, so there's nothing more to do here.
        return Clutter.EVENT_STOP;
    }
});

function listSeparator() {
    const line = separator();
    line.add_style_class_name('gcm-clipboard-list-separator');
    return line;
}

function logFailure(what) {
    return error => console.error(`gcm-clipboard: failed to ${what}: ${error.message}`);
}
