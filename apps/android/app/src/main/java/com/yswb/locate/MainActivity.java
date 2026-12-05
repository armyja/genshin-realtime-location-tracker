package com.yswb.locate;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.net.HttpURLConnection;
import java.net.URL;

/** 主界面:配置 + 授权 + 自检日志 */
public class MainActivity extends Activity {

    private static final int REQ_PROJECTION = 1001;
    private static final int PAGE = 0xFFF1F5F4;
    private static final int INK = 0xFF172A28;
    private static final int MUTED = 0xFF49635F;
    private static final int ACCENT = 0xFF196452;
    private Prefs prefs;
    private TextView state, logView, connectionStatus, diagnosticInfo;
    private int connectionAttempt;
    private EditText serverEdit, intervalEdit, truthEdit, nearbyEdit;
    private Button nearbyToggle, srvToggle, projBtn;
    private final Handler ui = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        prefs = new Prefs(this);
        Crash.install(this);
        Log.add(this, "==== App 启动 (Android " + Build.VERSION.RELEASE + " / API " + Build.VERSION.SDK_INT + ") ====");
        if (getActionBar() != null) getActionBar().hide();
        getWindow().setStatusBarColor(PAGE);
        getWindow().setNavigationBarColor(PAGE);
        int bars = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        if (Build.VERSION.SDK_INT >= 26) bars |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        getWindow().getDecorView().setSystemUiVisibility(bars);
        getWindow().setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN
                | android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(PAGE);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        android.widget.FrameLayout page = new android.widget.FrameLayout(this);
        scroll.addView(page);
        LinearLayout root = new LinearLayout(this) {
            @Override protected void onMeasure(int widthSpec, int heightSpec) {
                super.onMeasure(MeasureSpec.makeMeasureSpec(
                        Math.min(MeasureSpec.getSize(widthSpec), dp(580)), MeasureSpec.EXACTLY), heightSpec);
            }
        };
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(16), dp(16), dp(16), dp(24));
        root.setFocusableInTouchMode(true);
        page.addView(root, new android.widget.FrameLayout.LayoutParams(-1, -2,
                android.view.Gravity.TOP | android.view.Gravity.CENTER_HORIZONTAL));

        root.addView(label("原神截图定位", 26, true));
        root.addView(label("连接 Mac 或电脑，在游戏里查看附近点位。", 13, false));

        LinearLayout connection = card(root);
        connection.addView(label("服务器连接", 16, true));
        serverEdit = field(prefs.server(), "http://电脑的局域网 IP:8789",
                android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        connection.addView(serverEdit);
        pair(connection, btn("保存地址", v -> {
            prefs.setServer(serverEdit.getText().toString());
            setConnectionStatus("已保存地址", false);
            Log.add(this, "保存服务器地址 = " + prefs.server());
        }), btn("测试连接", v -> testServer()));
        connectionStatus = label("", 12, false);
        connectionStatus.setVisibility(View.GONE);
        connection.addView(connectionStatus);

        LinearLayout launch = card(root);
        launch.addView(label("游戏悬浮窗", 16, true));
        state = label("", 13, false);
        state.setMaxLines(3);
        state.setEllipsize(android.text.TextUtils.TruncateAt.END);
        launch.addView(state);
        projBtn = button("授权截屏并启动", true, v -> {
            if (Settings.canDrawOverlays(this)) requestProjection();
            else askOverlay();
        });
        launch.addView(projBtn, spaced(-1, -2, 8));
        pair(launch, btn("悬浮窗权限", v -> askOverlay()), btn("停止悬浮窗", v -> {
            stopService(new Intent(this, OverlayService.class));
            Log.add(this, "已停止悬浮窗服务");
            refresh();
        }));

        LinearLayout gameplay = section(root, "游戏与定位设置");
        gameplay.addView(label("在游戏横屏中，打开悬浮窗设置即可标定小地图或调整布局。", 12, false));
        gameplay.addView(btn("标定小地图（平板或横屏）", v -> {
            try {
                startService(new Intent(this, OverlayService.class).setAction("CALIBRATE"));
            } catch (Exception e) {
                Log.add(this, "标定启动失败: " + e);
            }
            refresh();
        }), spaced(-1, -2, 6));
        srvToggle = btn("", v -> {
            prefs.setSrvCapture(!prefs.srvCapture());
            refresh();
        });
        nearbyToggle = btn("", v -> {
            prefs.setNearbyOn(!prefs.nearbyOn());
            refresh();
        });
        pair(gameplay, srvToggle, nearbyToggle);
        gameplay.addView(label("连续跟随间隔（毫秒）", 13, true));
        intervalEdit = field(String.valueOf(prefs.interval()), "", android.text.InputType.TYPE_CLASS_NUMBER);
        pair(gameplay, intervalEdit, btn("保存间隔", v -> {
            try {
                prefs.setInterval(Math.max(150, Integer.parseInt(intervalEdit.getText().toString().trim())));
                intervalEdit.setText(String.valueOf(prefs.interval()));
            } catch (NumberFormatException e) {
                intervalEdit.setError("请输入毫秒数");
            }
        }));
        gameplay.addView(label("附近扫描半径（米）", 13, true));
        nearbyEdit = field(String.valueOf(prefs.nearR()), "", android.text.InputType.TYPE_CLASS_NUMBER);
        pair(gameplay, nearbyEdit, btn("保存半径", v -> {
            try {
                prefs.setNearR(Math.max(20, Math.min(2000, Integer.parseInt(nearbyEdit.getText().toString().trim()))));
                nearbyEdit.setText(String.valueOf(prefs.nearR()));
            } catch (NumberFormatException e) {
                nearbyEdit.setError("请输入距离");
            }
        }));

        LinearLayout calibration = section(root, "坐标校正");
        calibration.addView(label("在游戏里站到已知点位上，可用悬浮窗设置中的「坐标校正」。已知地图坐标时，也可以手动输入。", 12, false));
        truthEdit = field(prefs.truth(), "经度, 纬度", android.text.InputType.TYPE_CLASS_TEXT);
        calibration.addView(truthEdit);
        pair(calibration, btn("用输入坐标校正", v -> {
            String t = truthEdit.getText().toString().trim();
            if (!t.contains(",")) {
                truthEdit.setError("格式为经度,纬度");
                return;
            }
            prefs.setTruth(t);
            startService(new Intent(this, OverlayService.class).setAction("TRUTH").putExtra("truth", t));
            refresh();
        }), btn("清除修正", v -> {
            prefs.clearCorrection();
            refresh();
        }));

        LinearLayout diagnostics = section(root, "诊断与日志");
        diagnosticInfo = label("", 12, false);
        diagnostics.addView(diagnosticInfo);
        logView = label("", 11, false);
        logView.setTypeface(Typeface.MONOSPACE);
        logView.setTextIsSelectable(true);
        logView.setBackground(shape(PAGE, 9));
        logView.setPadding(dp(9), dp(8), dp(9), dp(8));
        diagnostics.addView(logView, spaced(-1, -2, 6));
        diagnostics.addView(btn("清空日志", v -> {
            Log.clear();
            refresh();
        }), spaced(-1, -2, 6));

        setContentView(scroll);
        root.requestFocus();
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 2001);
        }
        ui.post(tick);
    }

    private LinearLayout card(LinearLayout root) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(14), dp(10), dp(14), dp(12));
        card.setBackground(shape(0xFFFFFFFF, 14));
        root.addView(card, spaced(-1, -2, 10));
        return card;
    }

    private LinearLayout section(LinearLayout root, String title) {
        LinearLayout card = card(root);
        card.setPadding(dp(14), dp(2), dp(14), dp(2));
        Button header = btn(title + "  ▾", null);
        header.setTextSize(14);
        header.setGravity(android.view.Gravity.CENTER_VERTICAL | android.view.Gravity.START);
        header.setBackground(ripple(0xFFFFFFFF, 8));
        card.addView(header, new LinearLayout.LayoutParams(-1, -2));
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(0, 0, 0, dp(10));
        content.setVisibility(View.GONE);
        card.addView(content);
        header.setOnClickListener(v -> {
            boolean expand = content.getVisibility() != View.VISIBLE;
            content.setVisibility(expand ? View.VISIBLE : View.GONE);
            header.setText(title + (expand ? "  ▴" : "  ▾"));
            header.setContentDescription(title + (expand ? "，已展开" : "，已折叠"));
            refresh();
        });
        return content;
    }

    private LinearLayout.LayoutParams spaced(int width, int height, int top) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(width, height);
        lp.topMargin = dp(top);
        return lp;
    }

    private void pair(LinearLayout parent, View left, View right) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(android.view.Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams first = new LinearLayout.LayoutParams(0, -2, 1f);
        first.rightMargin = dp(8);
        row.addView(left, first);
        row.addView(right, new LinearLayout.LayoutParams(0, -2, 1f));
        parent.addView(row, spaced(-1, -2, 8));
    }

    private EditText field(String value, String hint, int inputType) {
        EditText field = new EditText(this);
        field.setSingleLine(true);
        field.setInputType(inputType);
        field.setTextSize(14);
        field.setTextColor(INK);
        field.setHintTextColor(MUTED);
        field.setHint(hint);
        field.setText(value);
        field.setMinHeight(dp(44));
        field.setPadding(dp(10), dp(6), dp(10), dp(6));
        field.setBackground(shape(PAGE, 9));
        field.setLayoutParams(spaced(-1, -2, 5));
        return field;
    }

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            refresh();
            ui.postDelayed(this, 1000);
        }
    };

    @Override
    protected void onResume() {
        super.onResume();
        refresh();
    }

    @Override
    protected void onDestroy() {
        ui.removeCallbacks(tick);
        super.onDestroy();
    }

    private void refresh() {
        if (state == null) return;
        boolean overlay = Settings.canDrawOverlays(this);
        boolean serverCapture = prefs.srvCapture();
        state.setText((overlay ? "悬浮窗已授权" : "需要悬浮窗权限") + " · "
                + (serverCapture ? "电脑截屏" : (Projection.ready() ? "截屏已授权" : "手机截屏"))
                + "\n" + Projection.status);
        projBtn.setText(!overlay ? "先开启悬浮窗权限"
                : (serverCapture ? "启动悬浮窗" : "授权截屏并启动"));
        srvToggle.setText(serverCapture ? "截图：电脑" : "截图：手机");
        nearbyToggle.setText(prefs.nearbyOn() ? "附近提示：开" : "附近提示：关");
        if (logView.isShown()) {
            int[] correction = prefs.correction();
            diagnosticInfo.setText("版本 " + verInfo() + "\n修正量 " + correction[0] + ", "
                    + correction[1] + " 像素\n日志文件 " + Log.path());
            String lines = Log.text();
            if (!lines.contentEquals(logView.getText())) logView.setText(lines);
        }
    }

    /** 已安装的这个包是什么版本、什么时候装的 —— 升级 APK 后用来确认真的装上去了 */
    private String verInfo() {
        try {
            android.content.pm.PackageInfo p = getPackageManager().getPackageInfo(getPackageName(), 0);
            java.text.SimpleDateFormat f = new java.text.SimpleDateFormat("MM-dd HH:mm", java.util.Locale.US);
            return p.versionName + " (装于 " + f.format(new java.util.Date(p.lastUpdateTime)) + ")";
        } catch (Exception e) {
            return "?";
        }
    }

    private void askOverlay() {
        boolean ov = Settings.canDrawOverlays(this);
        Log.add(this, "点①: canDrawOverlays = " + ov);
        if (!ov) {
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:" + getPackageName())));
                Log.add(this, "已跳转系统「显示在其他应用上层」设置页");
            } catch (Exception e) {
                Log.add(this, "跳转失败: " + e);
            }
        }
        refresh();
    }

    private void requestProjection() {
        Log.add(this, "点②: canDrawOverlays=" + Settings.canDrawOverlays(this));
        if (prefs.srvCapture()) {
            // 服务端截图模式:截屏由电脑那边截,不弹系统授权直接起悬浮窗
            prefs.setServer(serverEdit.getText().toString());
            try {
                startForegroundService(new Intent(this, OverlayService.class));
                Log.add(this, "服务端截图模式:startForegroundService 已调用(无需截屏授权)");
            } catch (Exception e) {
                Log.add(this, "启动悬浮窗失败: " + e);
            }
            refresh();
            return;
        }
        try {
            MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
            Intent i = mpm.createScreenCaptureIntent();
            Log.add(this, "已发起截屏授权请求,等系统弹窗…");
            startActivityForResult(i, REQ_PROJECTION);
        } catch (Exception e) {
            Log.add(this, "② 发起失败: " + e);
        }
        refresh();
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req != REQ_PROJECTION) return;
        Log.add(this, "截屏授权返回: resultCode=" + res + "(RESULT_OK=" + RESULT_OK + ") data=" + (data == null ? "null" : "非空"));
        if (res == RESULT_OK && data != null) {
            Projection.set(res, data);
            prefs.setServer(serverEdit.getText().toString());
            Log.add(this, "令牌已存入内存(进程内静态), ready=" + Projection.ready());
            try {
                startForegroundService(new Intent(this, OverlayService.class));
                Log.add(this, "startForegroundService 已调用");
            } catch (Exception e) {
                Log.add(this, "启动悬浮窗失败: " + e);
            }
        } else {
            Log.add(this, "截屏授权被拒绝或被取消");
        }
        refresh();
    }

    private void setConnectionStatus(String message, boolean failure) {
        connectionStatus.setVisibility(View.VISIBLE);
        connectionStatus.setTextColor(failure ? 0xFF9C3737 : MUTED);
        connectionStatus.setText(message);
    }

    private void testServer() {
        final String url = serverEdit.getText().toString().trim().replaceAll("/+$", "") + "/health";
        final int attempt = ++connectionAttempt;
        setConnectionStatus("正在测试连接…", false);
        new Thread(() -> {
            HttpURLConnection connection = null;
            boolean ok = false;
            try {
                connection = (HttpURLConnection) new URL(url).openConnection();
                connection.setConnectTimeout(4000);
                connection.setReadTimeout(4000);
                ok = connection.getResponseCode() == 200;
            } catch (Exception e) {
                Log.add(this, "测试连接失败: " + e);
            } finally {
                if (connection != null) connection.disconnect();
            }
            boolean connected = ok;
            ui.post(() -> {
                if (isDestroyed() || attempt != connectionAttempt) return;
                setConnectionStatus(connected ? "连接正常" : "连接失败，请确认地址和电脑服务", !connected);
            });
        }, "yswb-home-health").start();
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    private TextView label(String text, int size, boolean bold) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(bold ? INK : MUTED);
        if (bold) view.setTypeface(view.getTypeface(), Typeface.BOLD);
        view.setPadding(0, dp(3), 0, dp(3));
        return view;
    }

    private android.graphics.drawable.GradientDrawable shape(int color, int radius) {
        android.graphics.drawable.GradientDrawable shape = new android.graphics.drawable.GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(radius));
        return shape;
    }

    private android.graphics.drawable.RippleDrawable ripple(int color, int radius) {
        return new android.graphics.drawable.RippleDrawable(
                android.content.res.ColorStateList.valueOf(0x300E4740),
                shape(color, radius), shape(Color.WHITE, radius));
    }

    private Button btn(String text, View.OnClickListener click) {
        return button(text, false, click);
    }

    private Button button(String text, boolean primary, View.OnClickListener click) {
        Button button = new Button(this);
        button.setText(text);
        button.setAllCaps(false);
        button.setTextColor(primary ? Color.WHITE : ACCENT);
        button.setTextSize(13);
        button.setMinHeight(dp(44));
        button.setMinimumHeight(dp(44));
        button.setMinWidth(0);
        button.setMinimumWidth(0);
        button.setPadding(dp(8), dp(4), dp(8), dp(4));
        button.setBackground(ripple(primary ? ACCENT : 0xFFE7F2EE, 9));
        button.setStateListAnimator(null);
        button.setOnClickListener(click);
        return button;
    }
}
