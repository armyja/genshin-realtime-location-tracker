package com.yswb.locate;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.graphics.Path;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

/** Only sends taps while Genshin is the active app. Screen capture stays in OverlayService. */
public final class DialogueTapService extends AccessibilityService {
    private static DialogueTapService current;

    @Override protected void onServiceConnected() { current = this; }
    @Override public void onAccessibilityEvent(AccessibilityEvent event) {}
    @Override public void onInterrupt() {}

    @Override public void onDestroy() {
        if (current == this) current = null;
        super.onDestroy();
    }

    static boolean ready() { return current != null; }

    static boolean gameIsActive() {
        if (current == null) return false;
        AccessibilityNodeInfo root = current.getRootInActiveWindow();
        if (root == null) return false;
        try {
            return "com.miHoYo.Yuanshen".contentEquals(
                    root.getPackageName() == null ? "" : root.getPackageName());
        } finally {
            root.recycle();
        }
    }

    static boolean tap(float x, float y) {
        if (!gameIsActive()) return false;
        Path path = new Path();
        path.moveTo(x, y);
        return current.dispatchGesture(new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(path, 0, 35))
                .build(), null, null);
    }
}
