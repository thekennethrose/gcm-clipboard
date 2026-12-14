// The right-click menu of a history row: Pin/Unpin and Remove.
//
// Not a PopupMenu: those take their own modal grab, which fights the popup's.
// This is a plain actor the popup places over itself, styled with the same
// theme classes as the popup and its rows. Keyboard focus stays in the search
// box; the popup forwards keys here while the menu is open.

import Clutter from 'gi://Clutter';
import St from 'gi://St';

import {verticalBox} from './compat.js';

export class RowMenu {
    constructor() {
        this.actor = verticalBox({
            style_class: 'candidate-popup-content gcm-clipboard-menu',
            reactive: true,
            visible: false,
        });
        this._items = [];
        this._selectedIndex = -1;
    }

    get isOpen() {
        return this.actor.visible;
    }

    /**
     * @param {{label: string, activate: () => void}[]} items
     * @param {number} x stage x of the menu's top-left corner, before clamping
     * @param {number} y stage y
     * @param {{x: number, y: number, width: number, height: number}} area keep the menu inside this
     */
    open(items, x, y, area) {
        this.close();
        this._items = items.map(({label, activate}) => {
            const button = new St.Button({
                style_class: 'candidate-box gcm-clipboard-menu-item',
                child: new St.Label({text: label, x_align: Clutter.ActorAlign.START}),
                x_expand: true,
                can_focus: false,
                track_hover: true,
            });
            button.connect('clicked', () => {
                this.close();
                activate();
            });
            this.actor.add_child(button);
            return button;
        });

        this.actor.show();
        const [, width] = this.actor.get_preferred_width(-1);
        const [, height] = this.actor.get_preferred_height(width);
        const left = Math.max(area.x, Math.min(x, area.x + area.width - width));
        const top = y + height <= area.y + area.height ? y : Math.max(area.y, y - height);
        this.actor.set_position(Math.round(left), Math.round(top));
    }

    close() {
        this.actor.hide();
        this.actor.destroy_all_children();
        this._items = [];
        this._selectedIndex = -1;
    }

    /** Keys from the search box while the menu is open. */
    handleKey(key) {
        switch (key) {
        case Clutter.KEY_Escape:
        case Clutter.KEY_Menu:
            this.close();
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Down:
        case Clutter.KEY_Tab:
            this._select(this._selectedIndex + 1);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Up:
        case Clutter.KEY_ISO_Left_Tab:
            this._select(this._selectedIndex < 0 ? this._items.length - 1 : this._selectedIndex - 1);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
        case Clutter.KEY_space:
            this._items[this._selectedIndex]?.emit('clicked', 1);
            return Clutter.EVENT_STOP;
        default:
            // Anything else (typing a search, say) dismisses the menu.
            this.close();
            return Clutter.EVENT_PROPAGATE;
        }
    }

    selectFirst() {
        this._select(0);
    }

    _select(index) {
        if (this._items.length === 0)
            return;
        this._items[this._selectedIndex]?.remove_style_pseudo_class('selected');
        this._selectedIndex = (index + this._items.length) % this._items.length;
        this._items[this._selectedIndex].add_style_pseudo_class('selected');
    }
}
