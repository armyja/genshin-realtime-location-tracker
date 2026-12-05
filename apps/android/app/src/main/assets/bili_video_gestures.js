(() => {
    if (window.__yswbVideoGesturesInstalled) return;
    window.__yswbVideoGesturesInstalled = true;

    const controls = "a, button, input, [role=button], [role=slider],"
        + "[class*='progress'], [class*='control-bottom'], [class*='control-bar'],"
        + "[class*='controller'], [class*='volume-slider']";
    let gesture = null;

    function showBadge(state, text) {
        if (!state.badge) {
            const badge = document.createElement("div");
            badge.style.cssText = "position:fixed;top:12px;left:50%;transform:translateX(-50%);"
                + "z-index:2147483647;pointer-events:none;background:#17212de8;color:white;"
                + "padding:6px 12px;border-radius:16px;font:14px sans-serif;white-space:nowrap";
            document.body.appendChild(badge);
            state.badge = badge;
        }
        state.badge.textContent = text;
    }

    function restoreSpeed(state) {
        if (state.originalRate !== null) {
            state.video.playbackRate = state.originalRate;
            state.originalRate = null;
        }
    }

    function finish(event, commit = false) {
        if (!gesture) return;
        const state = gesture;
        gesture = null;
        clearTimeout(state.timer);
        restoreSpeed(state);
        state.badge?.remove();
        if (commit && state.mode === "seek" && state.video.isConnected) {
            state.video.currentTime = state.target;
        }
        // A completed gesture must not also toggle playback.
        if (state.mode !== "pending" && event?.cancelable) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    }

    window.addEventListener("touchstart", event => {
        if (gesture) {
            finish();
            return;
        }
        if (event.touches.length !== 1 || event.target.closest?.(controls)) return;
        const touch = event.touches[0];
        const video = [...document.querySelectorAll("video")].find(candidate => {
            const r = candidate.getBoundingClientRect();
            return candidate.readyState >= 1 && r.width > 0 && r.height > 0
                && touch.clientX >= r.left && touch.clientX <= r.right
                && touch.clientY >= r.top && touch.clientY <= r.bottom;
        });
        if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
        const state = {
            video, x: touch.clientX, y: touch.clientY,
            width: video.getBoundingClientRect().width,
            mode: "pending", originalRate: null, badge: null, timer: null
        };
        gesture = state;
        state.timer = setTimeout(() => {
            if (gesture !== state || video.paused || video.ended || !video.isConnected) return;
            state.mode = "speed";
            state.originalRate = video.playbackRate;
            video.playbackRate = 2;
            showBadge(state, "2× 播放中");
        }, 400);
    }, { capture: true, passive: true });

    window.addEventListener("touchmove", event => {
        const state = gesture;
        if (!state) return;
        if (event.touches.length !== 1 || !state.video.isConnected) {
            finish();
            return;
        }
        const touch = event.touches[0];
        const dx = touch.clientX - state.x, dy = touch.clientY - state.y;
        if (state.mode !== "seek" && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.2) {
            clearTimeout(state.timer);
            restoreSpeed(state);
            state.mode = "seek";
            state.base = state.video.currentTime;
        } else if (state.mode === "pending" && Math.hypot(dx, dy) > 12) {
            finish();
            return;
        }

        if (state.mode === "seek") {
            const span = Math.min(180, state.video.duration);
            state.target = Math.max(0, Math.min(state.video.duration, state.base + dx * span / state.width));
            const seconds = Math.round(state.target - state.base);
            showBadge(state, (seconds > 0 ? "+" : "") + seconds + " 秒");
        }
        if (state.mode !== "pending" && event.cancelable) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    }, { capture: true, passive: false });

    window.addEventListener("touchend", event => finish(event, true), { capture: true, passive: false });
    window.addEventListener("touchcancel", () => finish(), true);
    window.addEventListener("contextmenu", event => {
        if (gesture) event.preventDefault();
    }, true);
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) finish();
    });
})();
