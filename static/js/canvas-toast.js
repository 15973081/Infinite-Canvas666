/* The workbench owns notifications from its embedded canvas. Standalone editors own their queue. */
(() => {
    if (window.frameElement?.id === 'frame-canvas' && window.parent.CanvasToast) {
        window.CanvasToast = window.parent.CanvasToast;
        return;
    }

    const messages = new Map();
    const limit = 3;
    let region;

    function makeItem(message) {
        const item = document.createElement('div');
        item.className = 'canvas-toast';
        item.dataset.type = message.type;
        const path = message.type === 'success'
            ? '<path d="m20 6-11 11-5-5"/>'
            : '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4m0-4h.01"/>';
        item.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">' + path + '</svg>';
        const label = document.createElement('span');
        label.textContent = message.text;
        item.append(label);
        return item;
    }

    function render() {
        for (const item of region.children) {
            const text = item.lastElementChild.textContent;
            const message = messages.get(text);
            if (message) {
                message.item = item;
                item.classList.remove('leaving');
                continue;
            }
            if (item.classList.contains('leaving')) continue;
            item.classList.add('leaving');
        }
        for (const message of messages.values()) {
            if (region.childElementCount >= limit) break;
            if (message.item?.isConnected) continue;
            message.item = makeItem(message);
            region.append(message.item);
        }
        if (!region.childElementCount) region.hidePopover();
    }

    function mount() {
        if (region) return;
        region = document.createElement('div');
        region.id = 'toast';
        region.className = 'canvas-toast-queue';
        region.popover = 'manual';
        region.setAttribute('role','status');
        region.setAttribute('aria-live','polite');
        region.setAttribute('aria-atomic','false');
        region.addEventListener('animationend', event => {
            if (event.animationName === 'canvas-toast-exit' && event.target.classList.contains('leaving')) {
                event.target.remove();
                render();
            }
        });
        document.body.append(region);
    }
    if (document.body) mount();
    else document.addEventListener('DOMContentLoaded', mount, {once:true});

    function show(text, type = 'info', duration = 1800) {
        if (!text) return;
        text = String(text);
        mount();
        // Repeated messages keep their place and renew only their own timeout.
        let message = messages.get(text);
        if (!message) {
            if (messages.size === limit) {
                const oldest = messages.values().next().value;
                clearTimeout(oldest.timer);
                messages.delete(oldest.text);
            }
            message = {text,type};
            messages.set(text,message);
        }
        clearTimeout(message.timer);
        message.timer = setTimeout(() => { messages.delete(text); render(); }, duration);
        if (!region.matches(':popover-open')) region.showPopover();
        render();
    }

    window.CanvasToast = Object.freeze({show});
})();
