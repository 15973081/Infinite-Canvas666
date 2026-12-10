/* Shared by the classic and smart editor documents. */
(() => {
    let active, sidebar;
    function visible(entry) {
        return entry?.element.isConnected && entry.element.matches('.open,dialog[open]');
    }
    function closePanels(except) {
        if (sidebar && !sidebar.element.contains(except || null)) {
            if (sidebar.element.isConnected) sidebar.close();
            sidebar = null;
        }
        const open = id => {
            const element = document.getElementById(id);
            return element !== except && element?.classList.contains('open');
        };
        if (open('smartShortcutModal')) window.closeSmartCanvasShortcuts();
        if (open('assetPanel')) window.toggleAssetLibrary(false);
        if (open('canvasAssetPanel')) window.toggleCanvasAssetLibrary(false);
        if (open('shadoxaiSettingsMenu')) document.getElementById('shadoxaiSettingsMenu').classList.remove('open');
        for (const bubble of document.querySelectorAll('details[name="member-canvas-popover"][open]')) {
            if (bubble !== except) bubble.open = false;
        }
    }
    function activate(element, close, reopen) {
        const parent = visible(active) && active.element !== element ? active : null;
        const nested = parent?.element.contains(element);
        if (parent && !nested) {
            active.close();
            if (visible(active)) return false;
        }
        closePanels(element);
        window.ShadoxAINavigator?.closeMenu();
        window.closeAllSmartPopovers?.();
        window.closeCreateMenu?.();
        active = {element, close, reopen};
        if (nested && element instanceof HTMLDialogElement) {
            element.addEventListener('close', () => {
                if (active?.element === element) active = visible(parent) ? parent : null;
            }, {once:true});
        } else if (parent?.reopen && element instanceof HTMLDialogElement) {
            element.addEventListener('close', () => {
                if (active?.element === element && parent.element.isConnected) parent.reopen();
            }, {once:true});
        }
        if (!(element instanceof HTMLDialogElement)) {
            element.setAttribute('role','dialog');
            element.setAttribute('aria-modal','true');
            const title = element.querySelector('.log-title,.workflow-transfer-title,h3');
            if (title) element.setAttribute('aria-label',title.textContent);
            queueMicrotask(() => {
                if (visible(active) && active.element === element && !element.contains(document.activeElement))
                    element.querySelector('button:not(:disabled)')?.focus({preventScroll:true});
            });
        }
        return true;
    }
    function panel(element, close) {
        if (visible(active)) return false;
        closePanels(element);
        if (close) sidebar = {element,close};
        return true;
    }
    document.addEventListener('keydown', event => {
        if (!visible(active) || active.element instanceof HTMLDialogElement ||
            document.querySelector('dialog:modal,.output-lightbox.open,.image-edit-modal.open,.smart-audio-lightbox.open')) return;
        const element = active.element;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopImmediatePropagation();
            active.close();
        } else if (event.key === 'Tab') {
            const controls = [...element.querySelectorAll('button:not(:disabled),input:not(:disabled),select,textarea,a[href],[tabindex="0"]')]
                .filter(control => control.getClientRects().length);
            const first = controls[0], last = controls.at(-1);
            if (event.shiftKey && document.activeElement === first || !event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                (event.shiftKey ? last : first)?.focus();
            }
        }
    },true);
    function toggleMenu() {
        const menu = document.getElementById('shadoxaiSettingsMenu');
        if (!menu.classList.contains('open') && !panel(menu)) return;
        menu.classList.toggle('open');
    }
    document.addEventListener('toggle', event => {
        const dialog = event.target;
        if (dialog instanceof HTMLDialogElement && dialog.matches(':modal') && dialog !== active?.element) {
            if (!activate(dialog, () => dialog.requestClose())) dialog.close();
        }
        if (event.target.matches('details[name="member-canvas-popover"][open]')) closePanels(event.target);
    }, true);
    document.addEventListener('click', event => {
        if (event.target.matches('.workflow-backdrop') && visible(active)) active.close();
    });
    function ownsKeyboard(target) {
        return visible(active) && active.element.contains(target);
    }
    window.CanvasOverlays = {activate, panel, toggleMenu, ownsKeyboard};
})();
