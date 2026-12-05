package com.yswb.locate;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.DashPathEffect;
import android.graphics.Paint;
import android.graphics.Path;
import android.net.Uri;
import android.os.SystemClock;
import android.widget.ImageView;

import java.util.ArrayDeque;

/** Fixed north, selected target at the center, and motion from recent successful fixes. */
final class PhoneRadarView extends ImageView {
    static final int MIN_RADIUS = 25;
    static final int MAX_RADIUS = 250;
    private static final long FIX_WINDOW_MS = 3600;
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path path = new Path();
    private final ArrayDeque<Fix> fixes = new ArrayDeque<>();
    private String mapId = "", renderedMap = "";
    private double targetLng, targetLat;
    private int renderedRadius, previewRadius;

    private static final class Fix {
        final double lng, lat;
        final long time;

        Fix(double lng, double lat, long time) {
            this.lng = lng;
            this.lat = lat;
            this.time = time;
        }
    }

    PhoneRadarView(Context context) {
        super(context);
        setScaleType(ScaleType.FIT_XY);
    }

    void setMapImageGeometry(String url) {
        Uri uri = Uri.parse(url);
        renderedMap = uri.getQueryParameter("map_id");
        targetLng = Double.parseDouble(uri.getQueryParameter("lng"));
        targetLat = Double.parseDouble(uri.getQueryParameter("lat"));
        renderedRadius = Integer.parseInt(uri.getQueryParameter("r"));
        if (previewRadius == renderedRadius) previewRadius = 0;
        invalidate();
    }

    void setPreviewRadius(int radius) {
        previewRadius = radius;
        invalidate();
    }

    void recordFix(String map, double lng, double lat) {
        if (!Double.isFinite(lng) || !Double.isFinite(lat)) return;
        long now = SystemClock.elapsedRealtime();
        Fix prev = fixes.peekLast();
        if (!map.equals(mapId) || (prev != null && (now - prev.time > FIX_WINDOW_MS
                || Math.hypot(lng - prev.lng, lat - prev.lat) > 65))) {
            fixes.clear();
        }
        mapId = map;
        while (!fixes.isEmpty() && now - fixes.peekFirst().time > FIX_WINDOW_MS) fixes.removeFirst();
        fixes.addLast(new Fix(lng, lat, now));
        invalidate();
    }

    void expireMotion() {
        Fix last = fixes.peekLast();
        fixes.clear();
        if (last != null) fixes.addLast(last);
        invalidate();
    }

    private Fix motionStart() {
        Fix start = fixes.peekFirst(), end = fixes.peekLast();
        if (start == null || end == null || SystemClock.elapsedRealtime() - end.time > FIX_WINDOW_MS
                || end.time - start.time < 1000 || Math.hypot(end.lng - start.lng, end.lat - start.lat) < 3) {
            return null;
        }
        return start;
    }

    String trend(double lng, double lat) {
        Fix start = motionStart(), end = fixes.peekLast();
        if (start == null || !Double.isFinite(lng) || !Double.isFinite(lat)) return "";
        double delta = Math.hypot(end.lng - lng, end.lat - lat)
                - Math.hypot(start.lng - lng, start.lat - lat);
        if (delta <= -3) return " · 接近中";
        if (delta >= 3) return " · 远离中";
        return "";
    }

    @Override protected void onDraw(Canvas canvas) {
        float cx = getWidth() / 2f, cy = getHeight() / 2f;
        float r = Math.min(cx, cy);
        int radius = previewRadius > 0 ? previewRadius : renderedRadius;
        if (r <= 0 || renderedRadius == 0 || getDrawable() == null) {
            super.onDraw(canvas);
            return;
        }
        canvas.save();
        path.reset();
        path.addCircle(cx, cy, r - 1, Path.Direction.CW);
        canvas.clipPath(path);
        if (previewRadius > 0 && previewRadius != renderedRadius) {
            canvas.drawColor(0xFF182732);
            canvas.save();
            float zoom = renderedRadius / (float) previewRadius;
            canvas.scale(zoom, zoom, cx, cy);
            super.onDraw(canvas);
            canvas.restore();
        } else {
            super.onDraw(canvas);
        }

        Fix player = fixes.peekLast();
        if (player != null && mapId.equals(renderedMap)) {
            paintPlayer(canvas, cx, cy, r, radius, player);
        }
        if (previewRadius > 0) {
            paint.setStyle(Paint.Style.FILL);
            paint.setTextSize(Math.max(11f, r * 0.23f));
            paint.setTextAlign(Paint.Align.CENTER);
            String caption = radius + " 米";
            float halfWidth = paint.measureText(caption) / 2f + 6;
            float labelY = cy + r * 0.60f;
            paint.setColor(0xEA10222E);
            canvas.drawRoundRect(cx - halfWidth, labelY - paint.getTextSize(),
                    cx + halfWidth, labelY + 5, 6, 6, paint);
            paint.setColor(Color.WHITE);
            canvas.drawText(caption, cx, labelY, paint);
        }
        canvas.restore();
    }

    private void paintPlayer(Canvas canvas, float cx, float cy, float r, int radius, Fix player) {
        double dx = player.lng - targetLng, dy = player.lat - targetLat;
        double distance = Math.hypot(dx, dy);
        float marker = Math.max(4f, r * 0.088f);
        float scale = distance > 0
                ? (float) Math.min(r / radius, (r - marker - 2) / distance) : 0;
        float x = cx + (float) dx * scale, y = cy + (float) dy * scale;
        if (Math.hypot(x - cx, y - cy) > marker * 1.6) {
            float line = Math.max(2f, marker * 0.34f);
            float[] dash = {marker * 0.93f, marker * 0.60f};
            paint.setPathEffect(new DashPathEffect(dash, 0));
            paint.setStrokeWidth(line + 2);
            paint.setColor(0xDD142331);
            canvas.drawLine(x, y, cx, cy, paint);
            paint.setStrokeWidth(line);
            paint.setColor(0xFFF8F5E3);
            canvas.drawLine(x, y, cx, cy, paint);
            paint.setPathEffect(null);
        }
        Fix start = motionStart();
        if (start != null) {
            double vx = player.lng - start.lng, vy = player.lat - start.lat;
            float arrowLength = r * 0.31f;
            float arrowX = x, arrowY = y;
            double move = Math.hypot(vx, vy);
            double tipX = x - cx + vx / move * arrowLength;
            double tipY = y - cy + vy / move * arrowLength;
            double maxTip = r - marker;
            double tipRadius = Math.hypot(tipX, tipY);
            if (tipRadius > maxTip) {
                double inset = 1 - maxTip / tipRadius;
                arrowX -= (float) (tipX * inset);
                arrowY -= (float) (tipY * inset);
            }
            arrow(canvas, arrowX, arrowY, vx, vy, arrowLength, marker * 0.8f, 0xFF45E7FF, false);
        }
        if (distance >= radius) {
            arrow(canvas, x, y, dx, dy, marker * 0.7f, marker * 0.85f, 0xFFFF7DDA, true);
        } else {
            path.reset();
            path.moveTo(x, y - marker);
            path.lineTo(x + marker, y);
            path.lineTo(x, y + marker);
            path.lineTo(x - marker, y);
            path.close();
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(0xFFFF68D5);
            canvas.drawPath(path, paint);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(Math.max(1.5f, marker * 0.22f));
            paint.setColor(Color.WHITE);
            canvas.drawPath(path, paint);
            paint.setStyle(Paint.Style.FILL);
        }
    }

    private void arrow(Canvas canvas, float x, float y, double dx, double dy,
                       float length, float head, int color, boolean outline) {
        double magnitude = Math.hypot(dx, dy);
        if (magnitude == 0) return;
        float ux = (float) (dx / magnitude), uy = (float) (dy / magnitude);
        float tipX = x + ux * length, tipY = y + uy * length;
        float backX = tipX - ux * head * 1.5f, backY = tipY - uy * head * 1.5f;
        paint.setColor(color);
        paint.setStrokeWidth(Math.max(2f, head * 0.33f));
        if (!outline) {
            paint.setColor(0xFF142331);
            paint.setStrokeWidth(paint.getStrokeWidth() + 2f);
            canvas.drawLine(x, y, tipX, tipY, paint);
            paint.setColor(color);
            paint.setStrokeWidth(Math.max(2f, head * 0.33f));
            canvas.drawLine(x, y, tipX, tipY, paint);
        }
        path.reset();
        path.moveTo(tipX, tipY);
        path.lineTo(backX - uy * head, backY + ux * head);
        path.lineTo(backX + uy * head, backY - ux * head);
        path.close();
        paint.setStyle(outline ? Paint.Style.STROKE : Paint.Style.FILL);
        canvas.drawPath(path, paint);
        paint.setStyle(Paint.Style.FILL);
    }
}
