package com.yswb.locate;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.RectF;
import android.graphics.drawable.Drawable;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * 悬浮窗截图定位 + 附近点位提示卡:
 *   点悬浮球 = 截一帧 -> 裁小地图 -> 缩放到 380x380 -> POST /locate_raw
 *   定位成功后自动拉 /api/nearby,把附近「未完成」的点位显示在卡片里(标题 + 小字说明),
 *   卡片上可以直接置为「已完成 / 取消标记」-> POST /api/mark/set,
 *   数据库与两个网页端会通过 /api/marks/rev 轮询同步(见 yswb.user.js「实时标记同步」)。
 *   长按悬浮球 = 连续跟随开关
 *   「标定」= 全屏拖框框住小地图(悬浮窗盖在游戏上,所以看得见游戏画面)
 */
public class OverlayService extends Service {

    private static final String CH = "yswb";
    private static final int NOTIF_ID = 1;

    private WindowManager wm;
    private Prefs prefs;
    private final Handler ui = new Handler(Looper.getMainLooper());

    private MediaProjection projection;
    private VirtualDisplay vd;
    private ImageReader reader;
    private int screenW, screenH, density;

    /**
     * 悬浮层分成两个窗口 —— 这是「不影响游戏操作」的关键:
     *   ctlPanel  可点窗口:只有悬浮球 + 各排按钮,占了多大地方就挡多大地方
     *   bodyPanel 纯显示窗口:文字、图片,带 FLAG_NOT_TOUCHABLE,
     *             点上去会**穿透到游戏**(摇杆被图片盖住照样能走),只有配图右上角的「＋」能点
     * 安卓没法在一个窗口里做局部穿透,所以只能拆成两个窗口。
     * 显示层比按钮层宽 —— 反正它不吃触摸,宽一点看得清楚。
     */
    private LinearLayout ctlPanel, bodyPanel;
    private WindowManager.LayoutParams ctlLp, bodyLp, radarLp;
    private PhoneLayoutEditor layoutEditor;
    private LinearLayout phoneSettings, videoPanel;
    private android.webkit.WebView videoPlayer;
    private android.net.Uri activeVideoUrl;
    private boolean videoMinimized;
    private boolean phonePortrait;
    private View photoSlotView;
    private static final int RADAR_MIN_DP = 40;
    private static final int RADAR_MAX_DP = 144;
    private TextView plusBtn, plusBtn2;                 // 配图右上角的「＋」,各自一个小窗口
    private WindowManager.LayoutParams plusLp, plusLp2;
    private String imgUrl1, imgUrl2;                    // 主图 / 第二张(v3 实景 + 米哈游官方)
    private TextView status, ball;
    /** 按钮区的**第 4 行**(只剩状态提示行)。手机上显示层要从这一行的
     *  **顶部**开始画,而不是等整个按钮区结束 —— 省掉一整行的高度。
     *  「附近 N 处未完成」2026-09-25 挪去了 markRow(顶掉进行中按钮),这行只留 status。 */
    private LinearLayout botRow;
    private CalibView calib;
    private int panelW, bodyW;              // 按钮层 / 显示层 宽度(px)
    private int layoutTries = 0;            // 两个窗口对齐时等测量的重试计数
    /** 图 URL -> Bitmap。同一张图不重复下载,也不会「消失再出现」 */
    private final java.util.LinkedHashMap<String, Bitmap> imgCache =
            new java.util.LinkedHashMap<String, Bitmap>(8, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(java.util.Map.Entry<String, Bitmap> e) {
                    return size() > 6;
                }
            };
    /** 图 URL -> 原始字节。官方配图不少是动图,放大时要拿原字节交给 ImageDecoder 才能动。
     *  动图很大(实测最大 29MB / 230 帧),所以按**总字节预算**淘汰,不是按条数。 */
    private final java.util.LinkedHashMap<String, byte[]> rawCache =
            new java.util.LinkedHashMap<String, byte[]>(4, 0.75f, true);
    private long rawCacheBytes = 0;
    private static final long RAW_BUDGET = 24L * 1024 * 1024;
    private String zoomUrl = null;              // 当前放大层对应哪张图(下载回来时用来对账)

    // ---- 附近点位卡片 ----
    private LinearLayout card, navRow, detailBox, phoneMoreRows;
    private TextView cardIdx, cardTitle, cardDesc, cardTip;
    private TextView videoBtn;                       // 标题右边的「▶ 视频」(单独的可点窗口)
    private WindowManager.LayoutParams videoLp, videoRestoreLp;
    private TextView videoRestoreBtn, radarZoomBtn;
    private WindowManager.LayoutParams radarZoomLp;
    private boolean radarZoomDragging;
    private final Runnable expireRadarMotion = () -> {
        if (this.mapView instanceof PhoneRadarView) {
            ((PhoneRadarView) this.mapView).expireMotion();
            refreshCard();
        }
    };
    private ImageView mapView, imgView;
    private TextView photoStatus;
    private String failedPhotoUrl;
    private boolean detailOn = false;
    private String detailKey = null;
    private TextView btnDone, btnUndo, btnScope, btnHide, btnLock, btnFirst, btnAlpha, btnExpand, btnCal;
    private ImageView zoomView;                 // 点「＋」后的全屏放大层
    private Drawable zoomDrawable;              // 放大的那个 drawable(动图要 stop 掉再关)
    private final List<JSONObject> near = new ArrayList<>();
    private int nearIdx = 0, nearTotal = 0, nearUnfinished = 0;
    /** 锁定:卡片内容冻在当前这一条,人走动、列表刷新都不换 */
    private boolean locked = false;
    private JSONObject lockedRow = null;
    /** 永远第一条:每次刷新都跳回最近的(#1),不保留你之前在看的那条 */
    private boolean pinFirst = false;
    private final float[] ALPHAS = {0.85f, 0.65f, 0.45f, 1.0f};
    private double lastLng = Double.NaN, lastLat = Double.NaN;
    private double fetchLng = Double.NaN, fetchLat = Double.NaN;
    /** 当前所在的地图(米哈游 map_id):2=提瓦特,40=霜月…。
     *  服务端每次定位都会回一个(拿最近的 v3 点投票判地区),这里只管转发给
     *  /api/nearby、/poi_map 和 /api/mark/set —— 否则霜月会一直按提瓦特那套查。 */
    private String lastMapId = "2";
    private long nearbyAt = 0;
    private static final double NEAR_MOVE = 12;      // 米:移动超过这么多才重拉
    private static final long NEAR_MIN_MS = 3500;    // 或者超过这么久
    private boolean showDone = false, cardHidden = false;

    private volatile boolean busy = false, continuous = false, longPressed = false;
    private Runnable longPress;

    private final DialogueSkipDetector dialogueDetector = new DialogueSkipDetector();
    private android.graphics.Point lastDialogueMatch;
    private long lastDialogueTap;
    private final Runnable dialogueLoop = new Runnable() {
        @Override public void run() {
            if (!prefs.dialogueSkipEnabled()) return;
            inspectDialogueFrame();
            ui.postDelayed(this, 240);
        }
    };

    private void inspectDialogueFrame() {
        if (reader == null || busy || phonePortrait || calib != null || layoutEditor != null
                || phoneSettings != null || zoomView != null || (videoPanel != null && !videoMinimized)
                || !DialogueTapService.gameIsActive()) {
            lastDialogueMatch = null;
            return;
        }
        DisplayMetrics display = overlayMetrics();
        if (display.widthPixels != DialogueSkipDetector.WIDTH
                || display.heightPixels != DialogueSkipDetector.HEIGHT || !syncCaptureSize()) return;
        try (Image image = reader.acquireLatestImage()) {
            if (image == null) return;
            android.graphics.Point point = dialogueDetector.find(image);
            long now = android.os.SystemClock.elapsedRealtime();
            if (point != null && lastDialogueMatch != null
                    && Math.abs(point.x - lastDialogueMatch.x) <= 3
                    && Math.abs(point.y - lastDialogueMatch.y) <= 3
                    && !isOnOverlay(point.x, point.y) && now - lastDialogueTap >= 450
                    && DialogueTapService.tap(point.x, point.y)) {
                lastDialogueTap = now;
            }
            lastDialogueMatch = point;
        } catch (Exception e) {
            lastDialogueMatch = null;
            prefs.setDialogueSkipEnabled(false);
            Log.add(this, "自动跳过对话失败，已停止: " + e);
        }
    }

    private boolean isOnOverlay(int x, int y) {
        android.graphics.Rect bounds = new android.graphics.Rect();
        int[] location = new int[2];
        for (View view : new View[]{ctlPanel, plusBtn, plusBtn2, videoBtn, videoRestoreBtn, radarZoomBtn}) {
            if (view == null || !view.isShown()) continue;
            view.getLocationOnScreen(location);
            bounds.set(location[0], location[1], location[0] + view.getWidth(),
                    location[1] + view.getHeight());
            if (bounds.contains(x, y)) return true;
        }
        return false;
    }

    private void refreshDialogueLoop() {
        ui.removeCallbacks(dialogueLoop);
        lastDialogueMatch = null;
        if (prefs.dialogueSkipEnabled()) ui.post(dialogueLoop);
    }

    private final Runnable loop = new Runnable() {
        @Override
        public void run() {
            if (!continuous) return;
            captureAndSend();
            ui.postDelayed(this, prefs.interval());
        }
    };

    @Override
    public IBinder onBind(Intent i) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        prefs = new Prefs(this);
        wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        DisplayMetrics dm = getResources().getDisplayMetrics();
        screenW = dm.widthPixels;
        screenH = dm.heightPixels;
        density = dm.densityDpi;
        prefs.ensureCrop(screenH);
        startForegroundSafe();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Log.add(this, "onStartCommand action=" + (intent == null ? "null" : intent.getAction())
                + " projection=" + (projection == null ? "null" : "ok") + " ready=" + Projection.ready());
        startForegroundSafe();
        if (intent != null && "TRUTH".equals(intent.getAction())) {
            if (projection == null) initProjection();
            if (ctlPanel == null) buildPanel();
            String truth = intent.getStringExtra("truth");
            Log.add(this, "收到圆心校正请求,真值 = " + truth);
            captureAndSend(truth);
            return START_NOT_STICKY;
        }
        if (intent != null && "CALIBRATE".equals(intent.getAction())) {
            if (projection == null) initProjection();
            startCalibration();
            return START_NOT_STICKY;
        }
        if (projection == null) initProjection();
        if (ctlPanel == null) buildPanel();
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        continuous = false;
        ui.removeCallbacks(loop);
        ui.removeCallbacks(dialogueLoop);
        ui.removeCallbacks(expireRadarMotion);
        if (calib != null) {
            try { wm.removeView(calib); } catch (Exception ignored) {}
            calib = null;
        }
        hideZoom();
        closeVideoPlayer();
        closePhoneSettings();
        if (layoutEditor != null) finishPhoneLayout(false);
        if (radarLp != null && mapView != null) {
            try { wm.removeView(mapView); } catch (Exception ignored) {}
        }
        for (View v : new View[]{plusBtn, plusBtn2, videoBtn, videoRestoreBtn, radarZoomBtn, ctlPanel, bodyPanel}) {
            if (v == null) continue;
            try { wm.removeView(v); } catch (Exception ignored) {}
        }
        plusBtn = null;
        plusBtn2 = null;
        videoBtn = null;
        videoRestoreBtn = null;
        ctlPanel = null;
        bodyPanel = null;
        imgCache.clear();
        rawCache.clear();
        if (vd != null) { vd.release(); vd = null; }
        if (reader != null) { reader.close(); reader = null; }
        if (projection != null) { projection.stop(); projection = null; }
        super.onDestroy();
    }

    // ---------------- 前台通知 ----------------
    private void startForegroundSafe() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel c = new NotificationChannel(CH, "截图定位", NotificationManager.IMPORTANCE_LOW);
            nm.createNotificationChannel(c);
        }
        Notification n = (Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CH)
                : new Notification.Builder(this))
                .setContentTitle("截图定位运行中")
                .setContentText("点悬浮球定位一次,长按切换连续跟随")
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setOngoing(true)
                .build();
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            } catch (Exception e) {
                // 没有截屏令牌时,某些系统会拒绝 mediaProjection 这个前台类型并抛 SecurityException。
                // 那不该让整个进程挂掉 —— 退成普通前台服务,失败原因记到日志里。
                Log.add(this, "startForeground(mediaProjection) 被拒: " + e);
                startForeground(NOTIF_ID, n);
            }
        } else {
            startForeground(NOTIF_ID, n);
        }
    }

    // ---------------- 截屏 ----------------
    private void initProjection() {
        // 服务端截图模式:截屏由电脑那边截,本机不碰 MediaProjection ——
        // 也就不去打扰用户要授权(否则每次启动都弹「没有截屏授权」)。
        if (prefs.srvCapture()) {
            Log.add(this, "服务端截图模式:跳过截屏授权");
            return;
        }
        Log.add(this, "initProjection: ready=" + Projection.ready() + " code=" + Projection.resultCode
                + " data=" + (Projection.data == null ? "null" : "ok"));
        if (!Projection.ready()) {
            toast("没有截屏授权:回 App 点「② 授权截屏并启动悬浮窗」");
            setStatus("没有截屏授权,请重新点②授权");
            return;
        }
        MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
        try {
            projection = mpm.getMediaProjection(Projection.resultCode, Projection.data);
        } catch (Exception e) {
            Projection.clear();
            Log.add(this, "getMediaProjection 抛异常: " + e);
            toast("截屏授权已失效,请在 App 里重新点②授权\n" + e.getClass().getSimpleName() + ": " + e.getMessage());
            setStatus("截屏授权失效,请重新授权");
            return;
        }
        if (projection == null) {
            Projection.clear();
            Log.add(this, "getMediaProjection 返回 null");
            toast("拿不到截屏会话,请重新授权");
            setStatus("拿不到截屏会话");
            return;
        }
        Log.add(this, "getMediaProjection OK");
        DisplayMetrics dm = getResources().getDisplayMetrics();
        // 必须用"含系统栏的真实屏幕尺寸":截屏帧(MediaProjection)是**完整 Display**,
        // 若拿到的是"窗口可见区"(去掉了状态栏/导航栏)会导致裁剪坐标整体偏移。
        // getCurrentWindowMetrics() 在 Service 上下文里理论上就是整个显示区,但为保险起见
        // 跟 getMaximumWindowMetrics() 取较大者 —— 两者不同时把差异写进日志,便于事后排查。
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                WindowManager wmgr = (WindowManager) getSystemService(WINDOW_SERVICE);
                android.graphics.Rect cur = wmgr.getCurrentWindowMetrics().getBounds();
                android.graphics.Rect max = wmgr.getMaximumWindowMetrics().getBounds();
                screenW = Math.max(cur.width(), max.width());
                screenH = Math.max(cur.height(), max.height());
                if (cur.width() != max.width() || cur.height() != max.height()) {
                    Log.add(this, "⚠ 屏幕尺寸两处不一致:current=" + cur.width() + "x" + cur.height()
                            + " maximum=" + max.width() + "x" + max.height()
                            + ",取较大者(MediaProjection 是完整 Display)");
                }
            } else {
                DisplayMetrics real = new DisplayMetrics();
                ((WindowManager) getSystemService(WINDOW_SERVICE)).getDefaultDisplay().getRealMetrics(real);
                screenW = real.widthPixels;
                screenH = real.heightPixels;
            }
        } catch (Exception e) {
            screenW = dm.widthPixels;
            screenH = dm.heightPixels;
        }
        density = dm.densityDpi;
        Log.add(this, "屏幕尺寸 = " + screenW + "x" + screenH + " dpi=" + density);
        reader = ImageReader.newInstance(screenW, screenH, PixelFormat.RGBA_8888, 2);
        projection.registerCallback(new MediaProjection.Callback() {
            @Override
            public void onStop() {
                setStatus("截屏会话已结束,请回 App 重新授权");
            }
        }, ui);
        vd = projection.createVirtualDisplay("yswb-cap", screenW, screenH, density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, reader.getSurface(), null, ui);
        prefs.ensureCrop(screenH);
    }

    // ---------------- 悬浮面板 ----------------
    private void buildPanel() {
        // 建面板是纯 View 操作,出 bug 不该把整个进程带走(2026-09 就因为 chip() 里
        // 已经 addView 过一次、外面又 addView,抛 IllegalStateException 直接闪退)。
        // 这里兜住并把完整堆栈写进日志 —— App 里「日志」那一栏能看到,adb 也能 pull。
        try {
            buildPanelInner();
        } catch (Throwable t) {
            java.io.StringWriter sw = new java.io.StringWriter();
            t.printStackTrace(new java.io.PrintWriter(sw));
            ctlPanel = null;
            bodyPanel = null;
            Log.add(this, "💥 悬浮窗构建失败(已兜住,没有闪退):\n" + sw.toString());
            setStatus("悬浮窗构建失败,详见日志");
            toast("悬浮窗构建失败,已写进日志");
        }
    }

    private void buildPanelInner() {
        // 面板宽度:横屏时别占太宽(挡游戏),竖屏时也别窄到看不清图
        //
        // ⚠ dp() 是**物理尺寸**单位(= v * density),不是屏幕比例单位。它保证悬浮窗
        //   在各设备上"物理大小"一致,但不保证"占屏比例"一致。窄高屏手机
        //   (2400×1080 / 2772×1240,dpi 420~436)上同一 380dp 换算出的像素更多、
        //   占屏更宽,而屏高又比平板矮 —— 于是面板占屏 37%~42%、配图超过半屏,
        //   展开后整卡被顶出屏幕。(见 issue #2)
        //   所以每个尺寸都改成「固定 dp 与屏比例取小」,dp 退化为上限、比例做兜底。
        if (compactPhone()) {
            DisplayMetrics display = overlayMetrics();
            int shortSide = Math.min(display.widthPixels, display.heightPixels);
            // PYB110 这类高密度手机横屏:大信息卡只显示、不接收触摸;可点区缩到右侧小键列。
            panelW = dp(84);
            bodyW = Math.min(dp(214), shortSide - dp(12));
        } else {
            int want = Math.min(dp(380), (int) (screenW * 0.30f));
            int cap = (int) (screenW * (screenW > screenH ? 0.45f : 0.62f));
            panelW = Math.max(dp(220), Math.min(want, cap));
            // 平板继续保留较宽的信息显示层;它不接收触摸。
            bodyW = Math.max(panelW, Math.min(dp(590), (int) (screenW * 0.55f)));
        }

        buildCtl();
        buildBody();

        // 面板整体靠右:游戏的小地图在左上角,靠右才不会挡住它
        // (Gravity.RIGHT 时 lp.x 是「离右边多远」,拖拽方向要反过来算)
        int[] saved = compactPhone() ? prefs.phonePanelPos() : prefs.panelPos();
        int sx = saved[0] >= 0 ? saved[0]
                : dp(8);
        int sy = saved[1] >= 0 ? saved[1] : (compactPhone() ? dp(118) : dp(96));

        ctlLp = new WindowManager.LayoutParams(
                panelW, WindowManager.LayoutParams.WRAP_CONTENT,
                overlayType(), WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        allowCutout(ctlLp);     // 打孔在右侧的机型上,不声明的话面板会被 inset 从右边推离屏幕边缘
        ctlLp.gravity = Gravity.TOP | (compactPhone() ? Gravity.LEFT : Gravity.RIGHT);
        ctlLp.x = sx;
        ctlLp.y = sy;

        // ★ FLAG_NOT_TOUCHABLE:这一整层只看不摸,触摸直接落到游戏上
        bodyLp = new WindowManager.LayoutParams(
                bodyW, WindowManager.LayoutParams.WRAP_CONTENT,
                overlayType(), WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE,
                PixelFormat.TRANSLUCENT);
        allowCutout(bodyLp);
        bodyLp.gravity = ctlLp.gravity;
        bodyLp.x = sx;
        bodyLp.y = sy + Math.min(dp(210), (int) (screenH * 0.13f));   // 真正的值等 ctlPanel 量完高度再对齐

        if (compactPhone()) {
            int[] radar = prefs.phoneRegionPos("phoneRadar", sx + panelW + dp(5), sy + dp(3));
            int radarSize = dp(clamp(prefs.phoneRadarSize(), RADAR_MIN_DP, RADAR_MAX_DP));
            int[] target = prefs.phoneRegionPos("phoneTarget", radar[0] + radarSize + dp(5), sy);
            bodyLp.x = target[0];
            bodyLp.y = target[1];
            radarLp = phoneWindow(radarSize, radarSize, false);
            radarLp.x = radar[0];
            radarLp.y = radar[1];
            bodyLp.alpha = 0.8f;
            radarLp.alpha = 0.8f;
        }
        applyAlpha(prefs.panelAlpha(), false);
        try {
            if (radarLp != null) wm.addView(mapView, radarLp);
            wm.addView(bodyPanel, bodyLp);      // 先加显示层,保证按钮在上面
            wm.addView(ctlPanel, ctlLp);
            addPlusButtons();
            addVideoButton();
            if (radarLp != null) addRadarZoomButton();
            Log.add(this, "悬浮窗 按钮层=" + panelW + "px 显示层=" + bodyW + "px 屏幕=" + screenW + "x" + screenH + " dpi=" + density + " 位置=右" + sx + " 顶" + sy
                    + " 不透明度=" + prefs.panelAlpha() + "(显示层不接收触摸)");
        } catch (Exception e) {
            Log.add(this, "悬浮窗添加失败: " + e);
            toast("悬浮窗添加失败,请到系统设置里允许「显示在其他应用上层」:" + e.getMessage());
            ctlPanel = null;
            return;
        }
        ctlPanel.post(this::layoutWindows);
        if (compactPhone()) clampPanelOnScreen();
        ui.postDelayed(this::dumpGeom, 4000);     // 布局稳定后把真实坐标记一笔,方便调位置
        setStatus("就绪:点=定位一次,长按=连续跟随");
        refreshDialogueLoop();
    }

    /** 把各块的真实屏幕坐标写进日志 —— 调布局时别再靠截图目测 */
    private void dumpGeom() {
        try {
            int[] a = new int[2], b = new int[2], c = new int[2], d = new int[2];
            ctlPanel.getLocationOnScreen(a);
            bodyPanel.getLocationOnScreen(b);
            mapView.getLocationOnScreen(c);
            card.getLocationOnScreen(d);
            Log.add(this, String.format(Locale.US,
                    "几何 按钮层[%d,%d %dx%d] 显示层[%d,%d %dx%d] 地图[%d,%d %dx%d vis=%d] 卡片[%d,%d %dx%d]",
                    a[0], a[1], ctlPanel.getWidth(), ctlPanel.getHeight(),
                    b[0], b[1], bodyPanel.getWidth(), bodyPanel.getHeight(),
                    c[0], c[1], mapView.getWidth(), mapView.getHeight(), mapView.getVisibility(),
                    d[0], d[1], card.getWidth(), card.getHeight()));
        } catch (Exception e) {
            Log.add(this, "几何 dump 失败: " + e);
        }
    }

    /** 上下两个窗口对齐:x 一样;显示层贴在按钮层下面 —— 手机上是贴在第 4 行的**顶部**。 */
    private void layoutWindows() {
        if (ctlPanel == null || bodyPanel == null || ctlLp == null || bodyLp == null) return;
        if (radarLp != null) {
            bodyPanel.post(this::syncFloatingButtons);
            return;
        }
        int h = ctlPanel.getHeight();
        if (h <= 0) {
            if (++layoutTries < 60) ctlPanel.post(this::layoutWindows);   // 等第一次测量,别无限重试
            return;
        }
        layoutTries = 0;
        bodyLp.x = ctlLp.x;
        bodyLp.y = ctlLp.y + bodyTopInCtl();
        try { wm.updateViewLayout(bodyPanel, bodyLp); } catch (Exception ignored) {}
        bodyPanel.post(this::syncFloatingButtons);
    }

    /** 显示层相对按钮层顶部的纵向偏移。
     *  手机:对齐按钮区**第 4 行(botRow)的顶部** —— 那一行现在只剩状态提示
     *        (「附近 N 处未完成」2026-09-25 挪去 markRow 了),
     *        横向占的是按钮层那么宽,而小地图贴在显示层最左边,两者不打架;
     *        提上来之后省掉一整行高度,小地图正好落在第 4 行那一档。
     *  平板:保持原来的"整个按钮区下面 + 4dp",不动。 */
    private int bodyTopInCtl() {
        if (compactPhone()) return 0;              // 手机卡片与小按钮列并排
        if (!isTablet() && botRow != null && botRow.getTop() > 0) return botRow.getTop();
        return (ctlPanel == null ? 0 : ctlPanel.getHeight()) + dp(4);
    }

    private int totalHeight() {
        int a = ctlPanel == null ? 0 : ctlPanel.getHeight();
        int b = bodyPanel == null ? 0 : bodyPanel.getHeight();
        if (b <= 0) return a;
        // 手机上显示层是从按钮区**内部**开始的,两个窗口会重叠 —— 总高取并集,不能相加
        return Math.max(a, bodyTopInCtl() + b);
    }

    // ---------------- 手机横屏:窄触摸列 + 穿透信息卡 ----------------
    private void buildCtlPhone() {
        ctlPanel = new LinearLayout(this);
        ctlPanel.setOrientation(LinearLayout.VERTICAL);
        ctlPanel.setGravity(Gravity.CENTER_HORIZONTAL);
        ctlPanel.setPadding(dp(3), dp(3), dp(3), dp(3));

        LinearLayout top = phoneCtlRow(ctlPanel);
        ball = chip("📍", "#CC2E7D5B", top, 1f);
        ball.setTextSize(14);
        ball.setOnTouchListener(new DragTapListener());   // 点一下定位,长按跟随,拖动整组浮层
        btnExpand = chip("图", "#B3333333", top, 1f);
        btnExpand.setOnClickListener(v -> {
            if (cardHidden) toggleCard();
            else toggleDetail();
        });

        phoneMoreRows = new LinearLayout(this);
        phoneMoreRows.setOrientation(LinearLayout.VERTICAL);
        ctlPanel.addView(phoneMoreRows, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        LinearLayout nav = phoneCtlRow(phoneMoreRows);
        chip("‹", "#B3333333", nav, 1f).setOnClickListener(v -> step(-1));
        chip("›", "#B3333333", nav, 1f).setOnClickListener(v -> step(1));

        LinearLayout mark = phoneCtlRow(phoneMoreRows);
        btnLock = chip("锁", "#B3333333", mark, 1f);
        btnLock.setOnClickListener(v -> toggleLock());
        btnDone = chip("✓", "#CC1F6B45", mark, 1f);
        btnDone.setOnClickListener(v -> {
            JSONObject o = cur();
            if (o != null) setMark("done".equals(o.optString("state", "none")) ? "none" : "done");
        });

        LinearLayout extra = phoneCtlRow(phoneMoreRows);
        btnHide = chip("收起", "#B3333333", extra, 1f);
        btnHide.setOnClickListener(v -> toggleCard());
        btnScope = chip("未完成", "#B3333333", extra, 1f);
        btnScope.setOnClickListener(v -> {
            showDone = !showDone;
            locked = false;
            lockedRow = null;
            near.clear();
            nearIdx = 0;
            syncModeButtons();
            refreshCard();
            fetchNearby(lastLng, lastLat, true);
        });
        TextView settings = chip("设置", "#B3333333", extra, 1f);
        settings.setOnClickListener(v -> openPhoneSettings());
        for (TextView button : new TextView[]{btnHide, btnScope, settings}) {
            button.setPadding(0, dp(6), 0, dp(6));
            button.setSingleLine(true);
            button.setTextSize(8);
        }
    }

    private void openPhoneSettings() {
        if (phoneSettings != null || phonePortrait) return;
        LinearLayout menu = new LinearLayout(this);
        menu.setOrientation(LinearLayout.VERTICAL);
        menu.setPadding(dp(10), dp(6), dp(10), dp(10));
        menu.setBackground(roundBg("#F3182634", "#66FFFFFF"));
        menuAction(menu, "编辑布局", () -> { closePhoneSettings(); startPhoneLayout(); });
        menuAction(menu, "标定小地图", () -> { closePhoneSettings(); startCalibration(); });
        menuAction(menu, "坐标校正", () -> { closePhoneSettings(); calibrateHere(); });
        menuAction(menu, "从最近点开始", () -> { closePhoneSettings(); goFirst(); });
        TextView alpha = menuAction(menu, alphaLabel(), () -> {});
        alpha.setOnClickListener(v -> {
            cycleAlpha();
            alpha.setText(alphaLabel());
        });
        menuAction(menu, prefs.dialogueSkipEnabled() ? "自动跳过对话 · 开" : "自动跳过对话 · 关",
                () -> toggleDialogueSkip());
        menuAction(menu, "关闭", this::closePhoneSettings);
        WindowManager.LayoutParams lp = phoneWindow(dp(158), -2, true);
        lp.gravity = Gravity.CENTER;
        wm.addView(menu, lp);
        phoneSettings = menu;
    }

    private void toggleDialogueSkip() {
        closePhoneSettings();
        if (prefs.dialogueSkipEnabled()) {
            prefs.setDialogueSkipEnabled(false);
            refreshDialogueLoop();
            toast("自动跳过对话已关闭");
            return;
        }
        if (prefs.srvCapture() || reader == null) {
            toast("自动跳过对话需要本机截屏，请先授权并启动悬浮窗");
            return;
        }
        if (!DialogueTapService.ready()) {
            toast("请启用「原神截图定位 · 对话点击」，返回后再打开开关");
            Intent intent = new Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            return;
        }
        prefs.setDialogueSkipEnabled(true);
        refreshDialogueLoop();
        toast("自动跳过对话已开启");
    }

    private String alphaLabel() {
        return "透明度 · " + (100 - Math.round(prefs.panelAlpha() * 100)) + "%";
    }

    private TextView menuAction(LinearLayout menu, String label, Runnable action) {
        TextView button = chip(label, "#AA334455", null, 0);
        button.setTextSize(12);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, dp(34));
        lp.topMargin = dp(4);
        menu.addView(button, lp);
        button.setOnClickListener(v -> action.run());
        return button;
    }

    private void closePhoneSettings() {
        if (phoneSettings == null) return;
        wm.removeView(phoneSettings);
        phoneSettings = null;
    }

    private WindowManager.LayoutParams phoneWindow(int width, int height, boolean touchable) {
        int flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN;
        if (!touchable) flags |= WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                width, height, overlayType(), flags, PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.LEFT;
        allowCutout(lp);
        return lp;
    }

    private WindowManager.LayoutParams phoneRegion(int index) {
        switch (index) {
            case 0: return ctlLp;
            case 1: return radarLp;
            default: return bodyLp;
        }
    }

    private View phoneRegionView(int index) {
        switch (index) {
            case 0: return ctlPanel;
            case 1: return mapView;
            default: return bodyPanel;
        }
    }

    private int phoneRegionHeight(int index) {
        if (index == 1) return radarLp.height;
        return Math.max(dp(index == 0 ? 36 : 64), phoneRegionView(index).getHeight());
    }

    private void movePhoneRegion(int index, int x, int y) {
        DisplayMetrics dm = overlayMetrics();
        WindowManager.LayoutParams lp = phoneRegion(index);
        lp.x = clamp(x, 0, Math.max(0, dm.widthPixels - lp.width));
        lp.y = clamp(y, 0, Math.max(0, dm.heightPixels - phoneRegionHeight(index)));
        wm.updateViewLayout(phoneRegionView(index), lp);
    }

    private void clampPhoneRegions() {
        DisplayMetrics dm = overlayMetrics();
        boolean portrait = dm.widthPixels <= dm.heightPixels;
        if (portrait != phonePortrait) {
            phonePortrait = portrait;
            ctlPanel.setVisibility(portrait ? View.GONE : View.VISIBLE);
            bodyPanel.setVisibility(portrait ? View.GONE : View.VISIBLE);
            mapView.setVisibility(!portrait && !cardHidden && bitmapOf(mapView) != null
                    ? View.VISIBLE : View.GONE);
        }
        if (portrait) {
            syncFloatingButtons();
            return;
        }
        for (int i = 0; i < 3; i++) {
            WindowManager.LayoutParams lp = phoneRegion(i);
            movePhoneRegion(i, lp.x, lp.y);
        }
        updatePhoneTouchOpacity();
        layoutWindows();
        if (layoutEditor != null) layoutEditor.invalidate();
    }

    private void updatePhoneTouchOpacity() {
        boolean overlap = radarLp.x < bodyLp.x + bodyLp.width
                && radarLp.x + radarLp.width > bodyLp.x
                && radarLp.y < bodyLp.y + phoneRegionHeight(2)
                && radarLp.y + radarLp.height > bodyLp.y;
        // Android 合并重叠悬浮窗的不透明度。重叠时同时降到 0.55，保证能触到游戏。
        float opacity = overlap ? 0.55f : 0.8f;
        if (radarLp.alpha == opacity && bodyLp.alpha == opacity) return;
        radarLp.alpha = opacity;
        bodyLp.alpha = opacity;
        wm.updateViewLayout(mapView, radarLp);
        wm.updateViewLayout(bodyPanel, bodyLp);
    }

    private void startPhoneLayout() {
        if (layoutEditor != null || radarLp == null || calib != null) return;
        PhoneLayoutEditor editor = new PhoneLayoutEditor();
        layoutEditor = editor;
        try {
            wm.addView(editor, phoneWindow(-1, -1, true));
            syncFloatingButtons();
        } catch (RuntimeException e) {
            layoutEditor = null;
            Log.add(this, "打开布局编辑失败: " + e);
            toast("打开布局编辑失败");
        }
    }

    private void finishPhoneLayout(boolean save) {
        PhoneLayoutEditor editor = layoutEditor;
        if (editor == null) return;
        layoutEditor = null;
        try {
            wm.removeView(editor);
            if (save) {
                int[] x = new int[3], y = new int[3];
                for (int i = 0; i < 3; i++) {
                    x[i] = phoneRegion(i).x;
                    y[i] = phoneRegion(i).y;
                }
                int radarSizeDp = Math.round(radarLp.width / getResources().getDisplayMetrics().density);
                prefs.savePhoneLayout(x, y, radarSizeDp);
                toast("已保存悬浮窗布局");
            } else {
                radarLp.width = editor.originalRadarSize;
                radarLp.height = editor.originalRadarSize;
                for (int i = 0; i < 3; i++) {
                    WindowManager.LayoutParams lp = phoneRegion(i);
                    lp.x = editor.originalX[i];
                    lp.y = editor.originalY[i];
                    wm.updateViewLayout(phoneRegionView(i), lp);
                }
            }
            clampPhoneRegions();
        } catch (RuntimeException e) {
            Log.add(this, "退出布局编辑失败: " + e);
        }
    }

    private final class PhoneLayoutEditor extends View {
        private final String[] labels = {"按钮区", "雷达", "目标卡"};
        private final int[] originalX = new int[3], originalY = new int[3];
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF save = new RectF(), cancel = new RectF();
        private final RectF[] regions = {new RectF(), new RectF(), new RectF()};
        private final RectF[] selectors = {new RectF(), new RectF(), new RectF()};
        private final RectF labelBounds = new RectF();
        private final RectF radarHandle = new RectF();
        private final int originalRadarSize;
        private int startRadarSize;
        private boolean resizingRadar;
        private int selected = -1, dragging = -1;
        private float downX, downY;
        private int startX, startY;

        PhoneLayoutEditor() {
            super(OverlayService.this);
            originalRadarSize = radarLp.width;
            for (int i = 0; i < 3; i++) {
                originalX[i] = phoneRegion(i).x;
                originalY[i] = phoneRegion(i).y;
            }
        }

        @Override protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            int[] origin = new int[2];
            getLocationOnScreen(origin);
            canvas.save();
            canvas.translate(-origin[0], -origin[1]);
            DisplayMetrics dm = overlayMetrics();
            int bottom = dm.heightPixels - dp(14), middle = dm.widthPixels / 2;
            cancel.set(middle - dp(110), bottom - dp(42), middle - dp(5), bottom);
            save.set(middle + dp(5), bottom - dp(42), middle + dp(110), bottom);
            for (int i = 0; i < 3; i++) {
                WindowManager.LayoutParams lp = phoneRegion(i);
                RectF box = regions[i];
                box.set(lp.x, lp.y, lp.x + lp.width, lp.y + phoneRegionHeight(i));
                paint.setColor(i == selected ? 0x6659D6AD : 0x3922C6FF);
                canvas.drawRoundRect(box, dp(5), dp(5), paint);
                paint.setStyle(Paint.Style.STROKE);
                paint.setStrokeWidth(dp(2));
                paint.setColor(i == selected ? 0xFF67F4B0 : 0xFF7AE3FF);
                canvas.drawRoundRect(box, dp(5), dp(5), paint);
                paint.setStyle(Paint.Style.FILL);
                float labelTop = Math.max(0, box.top - dp(22));
                labelBounds.set(box.left, labelTop, box.left + dp(54), labelTop + dp(22));
                drawLabel(canvas, labelBounds, labels[i], 0xFF174757);
            }
            for (int i = 0; i < 3; i++) {
                int left = middle + (i - 1) * dp(76) - dp(35);
                selectors[i].set(left, dp(12), left + dp(70), dp(46));
                drawLabel(canvas, selectors[i], labels[i], i == selected ? 0xFF167657 : 0xFF174757);
            }
            radarHandle.setEmpty();
            if (selected == 1) {
                RectF radar = regions[1];
                radarHandle.set(radar.right - dp(24), radar.bottom - dp(24), radar.right, radar.bottom);
                drawLabel(canvas, radarHandle, "↘", 0xFF167657);
            }
            drawLabel(canvas, cancel, "取消", 0xFF333E48);
            drawLabel(canvas, save, "保存布局", 0xFF167657);
            canvas.restore();
        }

        private void drawLabel(Canvas canvas, RectF bounds, String label, int color) {
            paint.setColor(color);
            canvas.drawRoundRect(bounds, dp(5), dp(5), paint);
            paint.setColor(Color.WHITE);
            paint.setTextAlign(Paint.Align.CENTER);
            paint.setTextSize(dp(13));
            canvas.drawText(label, bounds.centerX(),
                    bounds.centerY() - (paint.ascent() + paint.descent()) / 2, paint);
        }

        @Override public boolean onTouchEvent(MotionEvent e) {
            float x = e.getRawX(), y = e.getRawY();
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    downX = x;
                    downY = y;
                    dragging = -1;
                    resizingRadar = radarHandle.contains(x, y)
                            && !save.contains(x, y) && !cancel.contains(x, y);
                    if (resizingRadar) {
                        startRadarSize = radarLp.width;
                        return true;
                    }
                    for (int i = 0; i < 3; i++) {
                        if (selectors[i].contains(x, y)) {
                            selected = i;
                            invalidate();
                            return true;
                        }
                    }
                    if (!save.contains(x, y) && !cancel.contains(x, y)) {
                        for (int i = 0; i < 3; i++) {
                            RectF box = regions[i];
                            if (box.contains(x, y)
                                    || (x >= box.left && x < box.left + dp(54)
                                        && y >= Math.max(0, box.top - dp(22)) && y < box.top)) {
                                dragging = i;
                                // 优先拖到同一位置时更小、更容易被覆盖的雷达。
                                if (i == 1) break;
                            }
                        }
                        if (selected >= 0 && regions[selected].contains(x, y)) dragging = selected;
                        if (dragging >= 0) {
                            selected = dragging;
                            startX = phoneRegion(dragging).x;
                            startY = phoneRegion(dragging).y;
                            invalidate();
                        }
                    }
                    return true;
                case MotionEvent.ACTION_MOVE:
                    if (resizingRadar) {
                        // 投影到对角线，以相同的量改变宽和高。
                        int delta = Math.round(((x - downX) + (y - downY)) / 2f);
                        int size = clamp(startRadarSize + delta, dp(RADAR_MIN_DP), dp(RADAR_MAX_DP));
                        if (size != radarLp.width) {
                            radarLp.width = size;
                            radarLp.height = size;
                            movePhoneRegion(1, radarLp.x, radarLp.y);
                            updatePhoneTouchOpacity();
                            invalidate();
                        }
                    } else if (dragging >= 0) {
                        movePhoneRegion(dragging, startX + Math.round(x - downX),
                                startY + Math.round(y - downY));
                        updatePhoneTouchOpacity();
                        invalidate();
                    }
                    return true;
                case MotionEvent.ACTION_UP:
                    if (save.contains(downX, downY) && save.contains(x, y)) finishPhoneLayout(true);
                    else if (cancel.contains(downX, downY) && cancel.contains(x, y)) finishPhoneLayout(false);
                    dragging = -1;
                    resizingRadar = false;
                    return true;
                case MotionEvent.ACTION_CANCEL:
                    dragging = -1;
                    resizingRadar = false;
                    return true;
                default:
                    return true;
            }
        }
    }

    private LinearLayout phoneCtlRow(LinearLayout parent) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER);
        parent.addView(row, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        return row;
    }

    private void buildBodyPhone() {
        bodyPanel = new LinearLayout(this);
        bodyPanel.setOrientation(LinearLayout.VERTICAL);
        bodyPanel.setGravity(Gravity.TOP | Gravity.LEFT);
        bodyPanel.setPadding(dp(3), dp(3), dp(3), dp(3));

        int cardWidth = bodyW - dp(6);

        card = new LinearLayout(this);
        card.setOrientation(LinearLayout.HORIZONTAL);
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setPadding(dp(5), dp(4), dp(5), dp(4));
        card.setBackground(roundBg("#A8070A10", "#77FFFFFF"));
        bodyPanel.addView(card, new LinearLayout.LayoutParams(cardWidth,
                LinearLayout.LayoutParams.WRAP_CONTENT));

        mapView = new PhoneRadarView(this);
        mapView.addOnLayoutChangeListener((v, left, top, right, bottom, oldLeft, oldTop,
                oldRight, oldBottom) -> syncRadarZoomButton());
        mapView.setVisibility(View.GONE);

        LinearLayout textCol = new LinearLayout(this);
        textCol.setOrientation(LinearLayout.VERTICAL);
        textCol.setGravity(Gravity.CENTER_VERTICAL);
        card.addView(textCol, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        cardIdx = new TextView(this);
        cardIdx.setTextSize(10);
        cardIdx.setTextColor(Color.parseColor("#8ECBFF"));
        cardIdx.setMaxLines(2);
        cardIdx.setEllipsize(android.text.TextUtils.TruncateAt.END);
        textCol.addView(cardIdx);

        cardTitle = new TextView(this);
        cardTitle.setTextSize(12);
        cardTitle.setTypeface(cardTitle.getTypeface(), android.graphics.Typeface.BOLD);
        cardTitle.setTextColor(Color.WHITE);
        cardTitle.setMaxLines(1);
        cardTitle.setEllipsize(android.text.TextUtils.TruncateAt.END);
        cardTitle.setMaxWidth(Math.max(dp(60), cardWidth - dp(72)));
        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        tlp.topMargin = dp(1);
        textCol.addView(cardTitle, tlp);

        cardDesc = new TextView(this);
        cardDesc.setTextSize(9);
        cardDesc.setTextColor(Color.parseColor("#D3DCE8"));
        cardDesc.setMaxLines(1);
        cardDesc.setEllipsize(android.text.TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        dlp.topMargin = dp(1);
        textCol.addView(cardDesc, dlp);

        cardTip = new TextView(this);
        cardTip.setVisibility(View.GONE);
        textCol.addView(cardTip);

        detailBox = new LinearLayout(this);
        detailBox.setOrientation(LinearLayout.VERTICAL);
        detailBox.setVisibility(View.GONE);
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        blp.topMargin = dp(2);
        textCol.addView(detailBox, blp);

        imgView = new ImageView(this);
        imgView.setScaleType(ImageView.ScaleType.FIT_START);
        android.widget.FrameLayout photoSlot = new android.widget.FrameLayout(this);
        photoSlotView = photoSlot;
        detailBox.addView(photoSlot, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(54)));
        android.widget.FrameLayout.LayoutParams picture = new android.widget.FrameLayout.LayoutParams(-1, -1);
        picture.rightMargin = dp(25);
        photoSlot.addView(imgView, picture);
        photoStatus = new TextView(this);
        photoStatus.setTextSize(10);
        photoStatus.setTextColor(Color.WHITE);
        photoStatus.setGravity(Gravity.CENTER);
        photoSlot.addView(photoStatus, new android.widget.FrameLayout.LayoutParams(-1, -1));

        status = new TextView(this);
        status.setText("就绪");
        status.setTextSize(8);
        status.setTextColor(Color.WHITE);
        status.setMaxLines(1);
        status.setEllipsize(android.text.TextUtils.TruncateAt.END);
        hugText(status);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
                cardWidth, LinearLayout.LayoutParams.WRAP_CONTENT);
        slp.topMargin = dp(2);
        bodyPanel.addView(status, slp);

        card.setVisibility(View.GONE);
        bodyPanel.getViewTreeObserver().addOnGlobalLayoutListener(this::syncFloatingButtons);
        bodyPanel.addOnLayoutChangeListener((v, l, t, r, b, oldL, oldT, oldR, oldB) -> {
            if (b - t != oldB - oldT) clampPanelOnScreen();
        });
    }

    // ---------------- 可点层:悬浮球 + 所有按钮 ----------------
    private void buildCtl() {
        if (compactPhone()) {
            buildCtlPhone();
            return;
        }
        ctlPanel = new LinearLayout(this);
        ctlPanel.setOrientation(LinearLayout.VERTICAL);
        ctlPanel.setGravity(Gravity.CENTER_HORIZONTAL);
        ctlPanel.setPadding(dp(5), dp(3), dp(5), dp(3));

        // 悬浮球不再独占第一行,跟「标定 / 不透明度 / 展开」横向并排,省一整行高度
        LinearLayout topRow = new LinearLayout(this);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        ctlPanel.addView(topRow);

        ball = new TextView(this);
        ball.setText("📍");
        ball.setTextSize(16);
        ball.setGravity(Gravity.CENTER);
        ball.setTextColor(Color.WHITE);
        ball.setBackground(roundBg("#CC2E7D5B", "#00000000"));
        ball.setPadding(dp(3), dp(5), dp(3), dp(5));
        LinearLayout.LayoutParams blp =
                new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 0.75f);
        blp.topMargin = dp(5);
        blp.rightMargin = dp(3);
        topRow.addView(ball, blp);
        ball.setOnTouchListener(new DragTapListener());

        chip("标定", "#B3333333", topRow, 0.75f).setOnClickListener(v -> startCalibration());
        btnCal = chip("🎯 校正", "#B3333333", topRow, 0.95f);
        btnCal.setOnClickListener(v -> calibrateHere());
        btnAlpha = chip("👻 85%", "#B3333333", topRow, 0.95f);
        btnAlpha.setOnClickListener(v -> cycleAlpha());
        btnExpand = chip("📷 展开", "#B3333333", topRow, 1.0f);
        btnExpand.setOnClickListener(v -> toggleDetail());

        LinearLayout markRow = new LinearLayout(this);
        markRow.setOrientation(LinearLayout.HORIZONTAL);
        ctlPanel.addView(markRow);
        // 2026-09-25 反馈:「进行中」状态整个停用 —— 按钮删掉,「附近 N 处未完成」
        // 挪上来占它的位置(原来在第 4 行),已完成跟着收窄让位。
        btnHide = chip("附近 0 处未完成", "#B3333333", markRow, 1.45f);
        btnDone = chip("✅ 已完成", "#CC1F6B45", markRow, 0.8f);
        btnUndo = chip("✕ 取消标记", "#CC5A2020", markRow, 1.05f);
        btnHide.setOnClickListener(v -> toggleCard());
        btnDone.setOnClickListener(v -> setMark("done"));
        btnUndo.setOnClickListener(v -> setMark("none"));

        navRow = new LinearLayout(this);
        navRow.setOrientation(LinearLayout.HORIZONTAL);
        ctlPanel.addView(navRow);
        chip("◀", "#B3333333", navRow, 0.45f).setOnClickListener(v -> step(-1));
        chip("▶", "#B3333333", navRow, 0.45f).setOnClickListener(v -> step(1));
        btnScope = chip("只看未完成", "#B3333333", navRow, 1.5f);
        btnScope.setOnClickListener(v -> {
            showDone = !showDone;
            btnScope.setText(showDone ? "含已完成" : "只看未完成");
            fetchNearby(lastLng, lastLat, true);
        });
        btnLock = chip("🔒 锁定", "#B3333333", navRow, 0.85f);
        btnLock.setOnClickListener(v -> toggleLock());
        btnFirst = chip("⏮ 第一条", "#B3333333", navRow, 0.85f);
        btnFirst.setOnClickListener(v -> goFirst());

        // 第 4 行只剩状态提示(✅/⏸/❌ 那行);「附近 N 处未完成」挪去 markRow 了,
        // 但显示层仍然对齐这一行的顶部(见 bodyTopInCtl),高度省不掉就照样省。
        LinearLayout botRow = new LinearLayout(this);
        botRow.setOrientation(LinearLayout.HORIZONTAL);
        botRow.setGravity(Gravity.CENTER_VERTICAL);
        ctlPanel.addView(botRow);
        this.botRow = botRow;

        status = new TextView(this);
        status.setTextSize(10);
        status.setTextColor(Color.WHITE);
        status.setText("就绪");
        status.setMaxLines(2);
        status.setEllipsize(android.text.TextUtils.TruncateAt.END);
        hugText(status);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        slp.topMargin = dp(4);
        slp.leftMargin = dp(4);
        botRow.addView(status, slp);
    }

    /** 循环切换面板不透明度,并记住 */
    private void cycleAlpha() {
        float cur = prefs.panelAlpha();
        int k = 0;
        for (int i = 0; i < ALPHAS.length; i++) if (Math.abs(ALPHAS[i] - cur) < 0.01f) k = i;
        applyAlpha(ALPHAS[(k + 1) % ALPHAS.length], true);
    }

    private void applyAlpha(float a, boolean save) {
        if (save) prefs.setPanelAlpha(a);
        if (btnAlpha != null) btnAlpha.setText("👻 " + Math.round(a * 100) + "%");
        if (ctlPanel != null) ctlPanel.setAlpha(a);
        if (bodyPanel != null) bodyPanel.setAlpha(a);
        if (radarLp != null && mapView != null) mapView.setAlpha(a);
        if (plusBtn != null) plusBtn.setAlpha(a);      // ＋ 也要跟着变淡,不然它最扎眼
        if (plusBtn2 != null) plusBtn2.setAlpha(a);
        if (videoBtn != null) videoBtn.setAlpha(a);
        if (videoRestoreBtn != null) videoRestoreBtn.setAlpha(a);
    }

    /** 配图右上角的小按钮「＋」/「V3＋」/「官＋」,点了才全屏放大。
     *  尺寸:**手机上压小一圈** —— 它是压在配图上的,太大就把攻略图本身挡住了;平板维持原尺寸。 */
    private int plusW() { return isTablet() ? 46 : 18; }
    private int plusH() { return isTablet() ? 30 : 20; }

    private TextView makePlus(String label, String color) {
        boolean big = isTablet();
        TextView t = new TextView(this);
        t.setText(label);
        t.setTextSize(label.length() > 1 ? (big ? 10 : 8) : (big ? 16 : 12));
        t.setTextColor(Color.WHITE);
        t.setGravity(Gravity.CENTER);
        android.graphics.drawable.GradientDrawable g = new android.graphics.drawable.GradientDrawable();
        g.setCornerRadius(dp(big ? 9 : 7));
        g.setColor(Color.parseColor(color));
        g.setStroke(dp(1), Color.parseColor("#CCFFFFFF"));
        t.setBackground(g);
        return t;
    }

    private WindowManager.LayoutParams plusLp(int w) {
        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                dp(w), dp(plusH()), overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        // 这几个小按钮是**绝对屏幕坐标**摆放的(位置由 getLocationOnScreen 算出来),
        // 窗口一旦被 cutout inset 挤偏,x/y 就全错位 —— 所以也得声明 SHORT_EDGES
        allowCutout(lp);
        lp.gravity = Gravity.TOP | Gravity.START;      // 绝对屏幕坐标,和 getLocationOnScreen 对齐
        return lp;
    }

    private void addPlusButtons() {
        plusBtn = makePlus("＋", "#CC1E6FD9");
        plusBtn2 = makePlus("官＋", "#CCB26A00");
        plusLp = plusLp(plusW());
        plusLp2 = plusLp(plusW());
        // 主按钮 = 正在显示的那张;第二个 = 米哈游官方那张(只有两张都有时才出现)
        plusBtn.setOnClickListener(v -> showZoom(imgUrl1, bitmapOf(imgView)));
        plusBtn2.setOnClickListener(v -> showZoom(imgUrl2, null));
        try {
            wm.addView(plusBtn, plusLp);
            wm.addView(plusBtn2, plusLp2);
            plusBtn.setAlpha(prefs.panelAlpha());
            plusBtn2.setAlpha(prefs.panelAlpha());
        } catch (Exception e) {
            Log.add(this, "「＋」按钮添加失败: " + e);
            plusBtn = plusBtn2 = null;
        }
        syncPlusButtons();
    }

    /** 标题右边的「▶ 视频」。跟「＋」一样必须是**单独一个可点窗口** ——
     *  它要显示在卡片上、又得能点,而卡片所在的显示层是 FLAG_NOT_TOUCHABLE
     *  (点上去要穿透到游戏),安卓没法在一个窗口里做局部穿透。 */
    private void addVideoButton() {
        videoBtn = new TextView(this);
        videoBtn.setText("▶");                 // 只要这个符号,不要文字
        videoBtn.setTextSize(16);
        videoBtn.setTextColor(Color.WHITE);
        videoBtn.setGravity(Gravity.CENTER);
        // 不加底色(点上去的时候只看得见符号)。加一层阴影纯粹是为了在浅色地图/雪地上
        // 还看得清 —— 它不是背景色,不占地方。
        videoBtn.setShadowLayer(dp(3), 0, dp(1), Color.parseColor("#CC000000"));
        videoBtn.setOnClickListener(v -> openVideo());
        videoLp = plusLp(30);
        try {
            wm.addView(videoBtn, videoLp);
            videoBtn.setAlpha(prefs.panelAlpha());
        } catch (Exception e) {
            Log.add(this, "「▶」视频按钮添加失败: " + e);
            videoBtn = null;
        }
        videoRestoreBtn = makePlus("↗", "#E51E6FD9");
        videoRestoreBtn.setContentDescription("恢复视频画面");
        videoRestoreBtn.setOnClickListener(v -> restoreVideoPlayer());
        videoRestoreBtn.setVisibility(View.GONE);
        videoRestoreLp = plusLp(25);
        try {
            wm.addView(videoRestoreBtn, videoRestoreLp);
            videoRestoreBtn.setAlpha(prefs.panelAlpha());
        } catch (Exception e) {
            videoRestoreBtn = null;
            Log.add(this, "视频恢复按钮添加失败: " + e);
        }
        syncVideoBtn();
    }

    /** 「＋」和「▶」是同一种东西 —— 都浮在卡片上的独立小窗口,显隐和位置都由卡片布局算出来。
     *  **必须一起重算**:以前只有「＋」挂在布局监听上,于是卡片收起时「＋」没了、
     *  「▶」还留在屏幕上(收起来之后那个三角形自己飘着,点不到卡片也去不掉)。
     *  凡是会改变卡片布局的地方,都从这个入口走。 */
    private void addRadarZoomButton() {
        radarZoomBtn = makePlus("↔", "#DA325366");
        radarZoomBtn.setContentDescription("拖动调整雷达视野");
        radarZoomBtn.setVisibility(View.GONE);
        radarZoomLp = phoneWindow(dp(24), dp(24), true);
        radarZoomBtn.setOnTouchListener(new View.OnTouchListener() {
            private float centerX, centerY, startDistance;
            private int startRadius, radius;

            @Override public boolean onTouch(View view, MotionEvent event) {
                if (!(mapView instanceof PhoneRadarView)) return false;
                PhoneRadarView radar = (PhoneRadarView) mapView;
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        int[] location = new int[2];
                        radar.getLocationOnScreen(location);
                        centerX = location[0] + radar.getWidth() / 2f;
                        centerY = location[1] + radar.getHeight() / 2f;
                        startDistance = distance(event);
                        startRadius = phoneRadarRadius();
                        radius = startRadius;
                        radarZoomDragging = true;
                        radar.setPreviewRadius(radius);
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        if (!radarZoomDragging) return false;
                        // Farther from the center magnifies the terrain and reduces the world radius.
                        float delta = distance(event) - startDistance;
                        double zoom = Math.exp(-delta / Math.max(dp(25), radar.getWidth() * 0.38f));
                        radius = clamp((int) Math.round(startRadius * zoom),
                                PhoneRadarView.MIN_RADIUS, PhoneRadarView.MAX_RADIUS);
                        radar.setPreviewRadius(radius);
                        return true;
                    case MotionEvent.ACTION_UP:
                        if (!radarZoomDragging) return false;
                        radarZoomDragging = false;
                        if (radius != startRadius) {
                            prefs.setPhoneRadarRadius(radius);
                            JSONObject point = cur();
                            if (point != null) loadMap(point);
                        } else radar.setPreviewRadius(0);
                        return true;
                    case MotionEvent.ACTION_CANCEL:
                        radarZoomDragging = false;
                        radar.setPreviewRadius(0);
                        return true;
                    default:
                        return true;
                }
            }

            private float distance(MotionEvent event) {
                return (float) Math.hypot(event.getRawX() - centerX, event.getRawY() - centerY);
            }
        });
        wm.addView(radarZoomBtn, radarZoomLp);
        syncRadarZoomButton();
    }

    private int phoneRadarRadius() {
        return clamp(prefs.phoneRadarRadius(), PhoneRadarView.MIN_RADIUS, PhoneRadarView.MAX_RADIUS);
    }

    private void syncRadarZoomButton() {
        if (radarZoomBtn == null) return;
        if (phonePortrait || cardHidden || layoutEditor != null || mapView == null
                || !mapView.isShown() || bitmapOf(mapView) == null || mapView.getWidth() == 0) {
            hide(radarZoomBtn);
            return;
        }
        int[] location = new int[2];
        mapView.getLocationOnScreen(location);
        DisplayMetrics screen = overlayMetrics();
        int x = location[0] + Math.round(mapView.getWidth() * 0.854f) - radarZoomLp.width / 2;
        int y = location[1] + Math.round(mapView.getHeight() * 0.854f) - radarZoomLp.height / 2;
        place(radarZoomBtn, radarZoomLp,
                clamp(x, 0, Math.max(0, screen.widthPixels - radarZoomLp.width)),
                clamp(y, 0, Math.max(0, screen.heightPixels - radarZoomLp.height)));
    }

    private void syncFloatingButtons() {
        syncRadarZoomButton();
        if (layoutEditor != null || phonePortrait) {
            hide(plusBtn);
            hide(plusBtn2);
            hide(videoBtn);
            hide(videoRestoreBtn);
            return;
        }
        syncPlusButtons();
        syncVideoBtn();
    }

    /** 摆到**标题右边**(不是卡片右边)—— 标题短的时候也得紧跟着它。
     *  没有视频、卡片收起来、或者还没量出宽度,就藏起来。 */
    private void syncVideoBtn() {
        if (videoBtn == null || videoLp == null) return;
        if (phonePortrait || layoutEditor != null) {
            hide(videoBtn);
            hide(videoRestoreBtn);
            return;
        }
        boolean titleVisible = card != null && card.isShown()
                && cardTitle != null && cardTitle.getWidth() > 0;
        boolean hasVideo = cur() != null && !optStr(cur(), "video").isEmpty();
        int[] loc = new int[2];
        if (titleVisible) {
            cardTitle.getLocationOnScreen(loc);
            int x = loc[0] + cardTitle.getWidth() + dp(4);
            int y = loc[1] + Math.max(0, (cardTitle.getHeight() - videoLp.height) / 2);
            if (hasVideo) place(videoBtn, videoLp, x, y);
            else hide(videoBtn);
            if (videoRestoreBtn != null && videoMinimized) {
                int restoreX = x + (hasVideo ? videoLp.width + dp(2) : 0);
                int maxX = overlayMetrics().widthPixels - videoRestoreLp.width;
                place(videoRestoreBtn, videoRestoreLp, Math.min(maxX, restoreX), y);
            } else hide(videoRestoreBtn);
        } else {
            hide(videoBtn);
            if (videoRestoreBtn != null && videoMinimized && ctlPanel != null) {
                ctlPanel.getLocationOnScreen(loc);
                int maxX = overlayMetrics().widthPixels - videoRestoreLp.width;
                int x = loc[0] + ctlPanel.getWidth() + dp(4);
                if (x > maxX) x = Math.max(0, loc[0] - videoRestoreLp.width - dp(4));
                place(videoRestoreBtn, videoRestoreLp, x, loc[1] + dp(5));
            } else hide(videoRestoreBtn);
        }
    }

    /** 把「＋」摆到**图实际画出来的**右上角(不是那个宽框的右上角 —— 框比图宽得多,
     * 摆在框角会让按钮飘在图右边老远)。两张图时第二个排在左边。 */
    private void syncPlusButtons() {
        if (layoutEditor != null || phonePortrait || plusBtn == null || plusLp == null) return;
        boolean open = detailOn && card != null && card.getVisibility() == View.VISIBLE
                && imgView != null && imgView.getVisibility() == View.VISIBLE
                && imgView.getWidth() > 0;
        Bitmap bm = open ? bitmapOf(imgView) : null;
        if (compactPhone()) {
            syncPhonePhotoButtons();
            return;
        }
        if (bm == null) {
            hide(plusBtn);
            hide(plusBtn2);
            return;
        }
        int[] loc = new int[2];
        imgView.getLocationOnScreen(loc);
        int boxW = imgView.getWidth(), boxH = imgView.getHeight();
        // FIT_START:等比缩放后左对齐、垂直居中 —— 算出真正画出来的矩形
        float sc = Math.min(boxW / (float) bm.getWidth(), boxH / (float) bm.getHeight());
        int drawW = Math.max(1, Math.round(bm.getWidth() * sc));
        int drawH = Math.max(1, Math.round(bm.getHeight() * sc));
        int right = loc[0] + drawW;
        int ny = loc[1] + (boxH - drawH) / 2 + dp(3);

        boolean second = imgUrl2 != null && plusBtn2 != null;
        place(plusBtn, plusLp, second ? right - plusLp.width - plusLp2.width - dp(9)
                : right - plusLp.width - dp(3), ny);
        if (second) place(plusBtn2, plusLp2, right - plusLp2.width - dp(3), ny);
        else hide(plusBtn2);
    }

    private void syncPhonePhotoButtons() {
        boolean show = detailOn && !cardHidden && card.isShown()
                && photoSlotView != null && photoSlotView.getWidth() > 0 && imgUrl1 != null;
        if (!show) {
            hide(plusBtn);
            hide(plusBtn2);
            return;
        }
        int[] loc = new int[2];
        photoSlotView.getLocationOnScreen(loc);
        int x = loc[0] + photoSlotView.getWidth() - plusLp.width - dp(2);
        int y = loc[1] + dp(4);
        place(plusBtn, plusLp, x, y);
        if (imgUrl2 != null && plusBtn2 != null) place(plusBtn2, plusLp2, x, y + dp(25));
        else hide(plusBtn2);
    }

    private void place(View plus, WindowManager.LayoutParams lp, int nx, int ny) {
        try {
            if (lp.x != nx || lp.y != ny) {
                lp.x = nx;
                lp.y = ny;
                wm.updateViewLayout(plus, lp);
            }
            if (plus.getVisibility() != View.VISIBLE) plus.setVisibility(View.VISIBLE);
        } catch (Exception ignored) {}
    }

    private void hide(View v) {
        if (v != null && v.getVisibility() != View.GONE) v.setVisibility(View.GONE);
    }

    private Bitmap bitmapOf(View v) {
        if (!(v instanceof ImageView)) return null;
        android.graphics.drawable.Drawable d = ((ImageView) v).getDrawable();
        return d instanceof android.graphics.drawable.BitmapDrawable
                ? ((android.graphics.drawable.BitmapDrawable) d).getBitmap() : null;
    }

    /**
     * 读 JSON 字符串,**把 JSON null 当成空**。
     *
     * ⚠ org.json 的 `optString(key, 默认值)` 只在**键不存在**时返回默认值;
     * 键存在但值是 JSON `null` 时,它返回的是**字符串 "null"**。
     * 这个坑让「只有一张图」的点位多出一个 `null＋` 按钮,点下去还会去下载一个叫 "null" 的地址。
     */
    private String optStr(JSONObject o, String key) {
        if (o == null || o.isNull(key)) return "";
        String s = o.optString(key, "");
        return (s == null || "null".equals(s)) ? "" : s.trim();
    }

    /** 日志里只写**一行摘要**。
     *  以前是把整个响应 JSON(含 5 条 nearest)原样写进去,而连续跟随时每 700ms 就写一行 ——
     *  实测 3 天把 log.txt 撑到了 **140 MB**。完整响应随时能在 /latest 里看到,日志不需要存它。 */
    private String summarize(JSONObject j, String body) {
        try {
            if (j.optBoolean("ok")) {
                JSONArray p = j.optJSONArray("pos");
                String pos = (p != null && p.length() == 2)
                        ? String.format(Locale.US, "[%.0f,%.0f]", p.optDouble(0), p.optDouble(1)) : "[]";
                String area = optStr(j, "area");
                return String.format(Locale.US, "ok n_q=%d n_in=%d a=%.0f b=%.0f %s map=%s pos=%s",
                        j.optInt("n_q"), j.optInt("n_in"), j.optDouble("a"), j.optDouble("b"),
                        area.isEmpty() ? "" : area, j.optString("map_id", "2"), pos);
            }
            String why = optStr(j, "why");
            return (j.optBoolean("skipped") ? "跳过: " : "失败: ") + why
                    + (why.isEmpty() ? body.substring(0, Math.min(400, body.length())) : "");
        } catch (Exception e) {
            return body.length() > 400 ? body.substring(0, 400) : body;
        }
    }

    // ---------------- 纯显示层:小地图 + 文字 + 配图(不接收触摸) ----------------
    private void buildBody() {
        if (compactPhone()) {
            buildBodyPhone();
            return;
        }
        bodyPanel = new LinearLayout(this);
        bodyPanel.setOrientation(LinearLayout.VERTICAL);
        bodyPanel.setPadding(dp(5), 0, dp(5), dp(4));

        int inner = Math.max(dp(160), bodyW - dp(14));       // 可用宽度(按显示层的宽度算)

        // 小地图 + 文字 + 配图**全都在 card 里** —— 这样「附近 N 处未完成」那个按钮
        // 一按就是整块显示/隐藏,不用东一块西一块地开关。
        card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams clp =
                new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT);
        bodyPanel.addView(card, clp);

        // 第一行原来是「坐标」那一行,现在让给小地图 —— 不用展开就能看到地形。
        // **左对齐**:显示层很宽(1475px),居中的话它会悬在中间,跟下面的文字也对不齐。
        // 上限还要再压一道屏高比例:窄高屏(1080)上 dp(118)=310px 已经占屏高 29%,
        // 加上按钮层就快占满屏。(见 issue #2)
        int mapSide = Math.min(dp(118),
                Math.max(dp(80), Math.min((int) (inner * 0.30f), (int) (screenH * 0.22f))));
        mapView = new ImageView(this);
        mapView.setScaleType(ImageView.ScaleType.FIT_XY);

        // 展开区**只剩配图**了:
        //   · 小地图搬到了 body 顶上(不用展开就能看)
        //   · 完整说明删了 —— 它和上面 cardDesc 是同一段文字,展开再显示一遍没意义
        //   · 「半径 150 · 红=目标…」那行也删了
        detailBox = new LinearLayout(this);
        detailBox.setOrientation(LinearLayout.VERTICAL);
        detailBox.setVisibility(View.GONE);

        // 配图:**不要背景色**,而且**左对齐**(FIT_START)—— 框比图宽得多,
        // FIT_CENTER 会把图摆在正中间,两边留一大片空;两个「＋」也跟着图一起靠左。
        imgView = new ImageView(this);
        imgView.setScaleType(ImageView.ScaleType.FIT_START);

        // 手机:配图摆到**小地图右边**,高度锁死 = 小地图边长。
        //   竖着排的话展开后卡片会长高一整块图,窄高屏上直接被顶出屏幕(见 issue #2);
        //   横着排卡片高度完全不变,展开只是"小地图右边多出一块"。
        // 平板:横向空间富余,保持原来的"配图在下方"。配图和它的「＋」是同一套坐标
        //   (syncPlusButtons 按 imgView 实际画出来的矩形算),所以配图挪到哪按钮自动跟到哪。
        boolean sideBySide = !isTablet();
        if (sideBySide) {
            LinearLayout topRow = new LinearLayout(this);
            topRow.setOrientation(LinearLayout.HORIZONTAL);
            LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            tlp.topMargin = dp(3);
            card.addView(topRow, tlp);

            topRow.addView(mapView, new LinearLayout.LayoutParams(mapSide, mapSide));

            // 配图吃掉小地图右边剩下的宽度(收起来时它 GONE,不占位)
            LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(
                    0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
            dlp.leftMargin = dp(4);
            topRow.addView(detailBox, dlp);
            detailBox.addView(imgView, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, mapSide));
        } else {
            LinearLayout.LayoutParams mlp = new LinearLayout.LayoutParams(mapSide, mapSide);
            mlp.topMargin = dp(3);
            card.addView(mapView, mlp);

            // 高度:dp(230) 是上限,再压一道 inner 比例和**屏高比例** ——
            // 窄高屏上 dp(230)=604px 会占屏高 56%,展开后整卡放不下。(见 issue #2)
            LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    Math.min(dp(230), Math.min((int) (inner * 0.55f), (int) (screenH * 0.28f))));
            ilp.topMargin = dp(4);
            detailBox.addView(imgView, ilp);
        }

        cardIdx = new TextView(this);
        cardIdx.setTextSize(9);
        cardIdx.setTextColor(Color.parseColor("#8ECBFF"));
        addHugged(card, cardIdx, 3);

        // 标题。右边的「▶ 视频」按钮**不在这个层里** —— 显示层是 FLAG_NOT_TOUCHABLE
        // (点上去要穿透到游戏),所以那个按钮跟配图的「＋」一样,是单独一个可点小窗口,
        // 由 syncVideoBtn() 摆到标题右边。这里用 maxWidth 给按钮留出位置。
        cardTitle = new TextView(this);
        cardTitle.setTextSize(14);
        cardTitle.setTypeface(cardTitle.getTypeface(), android.graphics.Typeface.BOLD);
        cardTitle.setTextColor(Color.WHITE);
        cardTitle.setMaxLines(2);
        cardTitle.setEllipsize(android.text.TextUtils.TruncateAt.END);
        cardTitle.setMaxWidth(Math.max(dp(60), inner - dp(36)));
        addHugged(card, cardTitle, 2);

        cardDesc = new TextView(this);
        cardDesc.setTextSize(10);
        cardDesc.setTextColor(Color.parseColor("#C8D4E4"));
        cardDesc.setMaxLines(4);
        cardDesc.setEllipsize(android.text.TextUtils.TruncateAt.END);
        addHugged(card, cardDesc, 2);

        cardTip = new TextView(this);
        cardTip.setTextSize(9);
        cardTip.setTextColor(Color.parseColor("#9FB2CC"));
        addHugged(card, cardTip, 2);

        // 平板:配图在这一排文字**下面**;手机已经在上面跟小地图并排加好了
        if (!sideBySide) card.addView(detailBox);

        card.setVisibility(View.GONE);
        // 布局一变(展开/换点/收起)就重新摆「＋」和「▶」
        bodyPanel.getViewTreeObserver().addOnGlobalLayoutListener(this::syncFloatingButtons);
    }

    /** 文字贴身的半透明底:只有文字底下有色块,四周透出游戏画面 */
    private void hugText(TextView t) {
        t.setBackground(roundBg("#8C070A10", "#00000000"));
        t.setPadding(dp(5), dp(2), dp(5), dp(2));
    }

    /** 加一块「自己带底」的文字:宽度按文字实际量出来,不铺满整行 */
    private void addHugged(LinearLayout parent, TextView t, int topMarginDp) {
        hugText(t);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(topMarginDp);
        parent.addView(t, lp);
    }

    /** 卡片显隐(外面那个按钮同时充当「附近 N 处未完成」的标题) */
    private void toggleCard() {
        cardHidden = !cardHidden;
        card.setVisibility(cardHidden ? View.GONE : View.VISIBLE);
        if (compactPhone()) {
            if (phoneMoreRows != null) phoneMoreRows.setVisibility(cardHidden ? View.GONE : View.VISIBLE);
            if (status != null) status.setVisibility(cardHidden ? View.GONE : View.VISIBLE);
            mapView.setVisibility(!cardHidden && bitmapOf(mapView) != null ? View.VISIBLE : View.GONE);
            syncModeButtons();
        }
        // 卡片 GONE 后不一定会有布局回调,「＋」和「▶」得立刻自己收掉 ——
        // 否则那个三角形会留在屏幕上(它不在卡片这一层,是单独的可点小窗口)
        syncFloatingButtons();
        if (!cardHidden) clampPanelOnScreen();
        if (!cardHidden && near.isEmpty() && !Double.isNaN(lastLng)) fetchNearby(lastLng, lastLat, true);
    }

    /** 展开详情后整体会变高,横屏时容易顶出屏幕下沿 —— 撑出去就把上面那层往上挪,显示层跟着走 */
    private void clampPanelOnScreen() {
        if (ctlPanel == null || ctlLp == null) return;
        ctlPanel.post(() -> {
            try {
                if (radarLp != null) {
                    clampPhoneRegions();
                    return;
                }
                int h = totalHeight();
                if (h <= 0) return;
                boolean moved = false;
                // gravity=RIGHT 时 x 是离右边多远;两组窗口共用 x,所以按**更宽的显示层**来限位
                DisplayMetrics display = compactPhone() ? overlayMetrics() : null;
                int width = display == null ? screenW : display.widthPixels;
                int height = display == null ? screenH : display.heightPixels;
                int maxX = Math.max(0, width - Math.max(panelW, bodyW));
                if (ctlLp.x < 0) { ctlLp.x = 0; moved = true; }
                if (ctlLp.x > maxX) { ctlLp.x = maxX; moved = true; }
                int maxY = height - h - dp(6);
                if (ctlLp.y > maxY) { ctlLp.y = Math.max(0, maxY); moved = true; }
                if (ctlLp.y < 0) { ctlLp.y = 0; moved = true; }
                if (moved) {
                    wm.updateViewLayout(ctlPanel, ctlLp);
                    if (!compactPhone()) prefs.setPanelPos(ctlLp.x, ctlLp.y);
                }
                layoutWindows();
            } catch (Exception ignored) { /* 还没上屏就算了 */ }
        });
    }

    private TextView chip(String text, String bg, LinearLayout parent, float weight) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(10);
        t.setTextColor(Color.WHITE);
        t.setGravity(Gravity.CENTER);
        t.setBackground(roundBg(bg, "#00000000"));
        t.setPadding(dp(3), dp(6), dp(3), dp(6));
        if (parent != null) {
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0,
                    LinearLayout.LayoutParams.WRAP_CONTENT, weight);
            lp.rightMargin = dp(3);
            lp.topMargin = dp(5);
            parent.addView(t, lp);
        }
        return t;
    }

    private android.graphics.drawable.GradientDrawable roundBg(String fill, String stroke) {
        android.graphics.drawable.GradientDrawable g = new android.graphics.drawable.GradientDrawable();
        g.setColor(Color.parseColor(fill));
        g.setCornerRadius(dp(5));
        if (!"#00000000".equals(stroke)) {
            g.setStroke(dp(1), Color.parseColor(stroke));
        }
        return g;
    }

    /** 卡片当前显示的那一条。锁定时是冻结下来的那条 —— 它可能已经不在附近列表里了,
     *  但既然是「锁定」,就一直显示它。 */
    private JSONObject cur() {
        if (locked && lockedRow != null) return lockedRow;
        if (near.isEmpty()) return null;
        return near.get(Math.min(Math.max(0, nearIdx), near.size() - 1));
    }

    /** 锁定行是快照,它自己的 state 是旧的 —— 要拿最新列表里的实时状态 */
    private String liveStateOf(JSONObject locked) {
        String k = locked.optString("key", "");
        for (JSONObject p : near) {
            if (k.equals(p.optString("key", ""))) return p.optString("state", "none");
        }
        return locked.optString("state", "none");
    }

    /** 锁定 / 解锁当前这一条 */
    private void toggleLock() {
        locked = !locked;
        if (locked) {
            lockedRow = cur();
            pinFirst = false;
        } else {
            lockedRow = null;
        }
        syncModeButtons();
        refreshCard();
    }

    /** 永远第一条:跳回最近的,并且之后每次刷新也自动跳回去 */
    private void goFirst() {
        locked = false;
        lockedRow = null;
        pinFirst = true;
        nearIdx = 0;
        syncModeButtons();
        refreshCard();
        if (near.isEmpty() && !Double.isNaN(lastLng)) fetchNearby(lastLng, lastLat, true);
    }

    private void syncModeButtons() {
        if (btnLock != null)
            btnLock.setBackground(roundBg(locked ? "#FF8A5A10" : "#B3333333", "#00000000"));
        if (btnFirst != null)
            btnFirst.setBackground(roundBg(pinFirst ? "#FF2E6D9B" : "#B3333333", "#00000000"));
        if (compactPhone()) {
            if (btnLock != null) btnLock.setText(locked ? "已锁" : "锁");
            if (btnHide != null) btnHide.setText(cardHidden ? "显示" : "收起");
            if (btnScope != null) btnScope.setText(showDone ? "已完成" : "未完成");
            if (btnExpand != null) btnExpand.setText(cardHidden ? "显示" : (detailOn ? "收图" : "图"));
        } else if (btnHide != null) {
            btnHide.setText(locked ? "🔒 已锁定"
                    : "附近 " + nearUnfinished + " 处未完成");
        }
    }

    /** 卡片翻页(翻页 = 你要自己挑,所以会解除锁定和「永远第一条」) */
    private void step(int d) {
        if (near.isEmpty()) return;
        if (locked) { locked = false; lockedRow = null; }
        pinFirst = false;
        nearIdx = (nearIdx + d + near.size()) % near.size();
        syncModeButtons();
        refreshCard();
    }

    /** 拉取附近点位(米哈游统一口径 lng/lat,r 单位=米)
     *  连续跟随时定位是每 700ms 一次,但「附近点位」没必要跟着那么勤:
     *  人没怎么动就不重拉,而且重拉时要保住用户正在看的那一条(否则卡片一直跳回第 1 条)。 */
    private void fetchNearby(double lng, double lat) {
        fetchNearby(lng, lat, false);
    }

    private void fetchNearby(double lng, double lat, boolean force) {
        if (Double.isNaN(lng) || Double.isNaN(lat)) return;
        lastLng = lng;
        lastLat = lat;
        if (!prefs.nearbyOn()) return;
        long now = System.currentTimeMillis();
        if (!force && !Double.isNaN(fetchLng)
                && Math.hypot(lng - fetchLng, lat - fetchLat) < NEAR_MOVE
                && now - nearbyAt < NEAR_MIN_MS) {
            return;                       // 没怎么动、还没到间隔 → 不重拉
        }
        fetchLng = lng;
        fetchLat = lat;
        nearbyAt = now;
        final String curKey = near.isEmpty() ? null : near.get(Math.min(nearIdx, near.size() - 1)).optString("key");
        final boolean requestedDone = showDone;
        final String doneMode = requestedDone ? (compactPhone() ? "only" : "1") : "0";
        new Thread(() -> {
            try {
                String url = prefs.server() + "/api/nearby?lng=" + lng + "&lat=" + lat
                        + "&r=" + prefs.nearR() + "&limit=40&done=" + doneMode
                        + "&map_id=" + lastMapId;
                JSONObject j = new JSONObject(get(url));
                JSONArray rows = j.optJSONArray("rows");
                final List<JSONObject> list = new ArrayList<>();
                if (rows != null) for (int i = 0; i < rows.length(); i++) list.add(rows.getJSONObject(i));
                final int total = j.optInt("total"), undone = j.optInt("unfinished");
                ui.post(() -> {
                    if (requestedDone != showDone) return;
                    near.clear();
                    near.addAll(list);
                    nearTotal = total;
                    nearUnfinished = undone;
                    int keep = 0;                     // 原来在看的那一条还在的话,停在原地
                    for (int k = 0; k < list.size(); k++) {
                        if (curKey != null && curKey.equals(list.get(k).optString("key"))) { keep = k; break; }
                    }
                    if (pinFirst) keep = 0;           // 「永远第一条」:不管你之前在看哪条
                    nearIdx = Math.min(keep, Math.max(0, list.size() - 1));
                    // 别在这里强制展开:用户按「附近 N 处未完成」收起来之后,
                    // 每次刷新又弹回去的话那个按钮就废了(以前确实是这么写的)
                    if (card != null && !cardHidden) {
                        card.setVisibility(View.VISIBLE);
                        clampPanelOnScreen();
                    }
                    syncModeButtons();
                    refreshCard();
                });
            } catch (Exception e) {
                Log.add(this, "附近点位拉取失败: " + e);
                ui.post(() -> {
                    // 「服务未就绪」写在按钮上(那个一直可见),所以不用为了让用户看到错误
                    // 就把卡片强行弹开 —— 那样用户按「附近 N 处未完成」收起就白收了
                    btnHide.setText(compactPhone() ? "服务" : "附近:服务未就绪");
                    if (compactPhone()) setStatus("点位服务未就绪");
                    if (near.isEmpty() && card != null && !cardHidden) {
                        nearTotal = 0; nearUnfinished = 0;
                        card.setVisibility(View.VISIBLE);
                        refreshCard();
                        if (cardTip != null) cardTip.setText("拉取失败:" + e.getMessage());
                    } else if (cardTip != null && !near.isEmpty()) {
                        cardTip.setText("刷新失败:" + e.getMessage());
                    }
                });
            }
        }, "yswb-nearby").start();
    }

    /** 卡片重绘 */
    private void refreshCard() {
        if (cardIdx == null) return;
        // 锁定那条**变成已完成就自动解锁** —— 都标完了还锁着没有意义
        if (locked && lockedRow != null && "done".equals(liveStateOf(lockedRow))) {
            Log.add(this, "锁定点已完成,自动解锁");
            locked = false;
            lockedRow = null;
            syncModeButtons();
        }
        JSONObject o = cur();
        if (o == null) {
            if (compactPhone()) {
                mapView.setImageDrawable(null);
                mapView.setTag(null);
                mapView.setVisibility(View.GONE);
                cardIdx.setText("附近 " + nearTotal + " 处 · 半径 " + prefs.nearR() + "m");
                cardTitle.setText("附近暂无目标");
                cardDesc.setText("点📍定位后显示周围点位");
                cardTip.setText("");
                cardTip.setVisibility(View.GONE);
                if (btnDone != null) btnDone.setEnabled(false);
            } else {
                cardIdx.setText("附近 " + nearTotal + " 处 · 半径 " + prefs.nearR());
                cardTitle.setText("这附近没有待处理的宝箱/挑战/神瞳");
                cardDesc.setText("走近一点再点一次悬浮球;或者点下面「含已完成」看看已标记的");
                cardTip.setText("");
            }
            applyDetailState();
            return;
        }
        String state = o.optString("state", "none");
        String tag = "none".equals(state) ? "未标记" : ("doing".equals(state) ? "⏳ 进行中" : "✅ 已完成");
        String head = locked ? "锁定"
                : String.format(Locale.US, "#%d/%d", nearIdx + 1, compactPhone() ? near.size() : Math.max(nearTotal, near.size()));
        String trend = mapView instanceof PhoneRadarView
                ? ((PhoneRadarView) mapView).trend(o.optDouble("lng"), o.optDouble("lat")) : "";
        cardIdx.setText(compactPhone()
                ? String.format(Locale.US, "%s · %s%s", head, bearing(o), trend)
                : String.format(Locale.US, "%s · %s · %s", head, bearing(o), tag));
        String title = o.optString("title", "?");
        String category = optStr(o, "cat");
        cardTitle.setText(compactPhone() && !category.isEmpty() ? category + " · " + title : title);
        // 攻略视频(v3 raw_json.videoPath,9610 个点有)。有才把按钮摆出来 ——
        // 12.8 万个 v3 点里只有 9 千个带视频,大多数点位不该占着标题右边。
        if (cardTitle != null) cardTitle.post(this::syncFloatingButtons);
        String desc = o.optString("desc", "");
        if (desc == null || desc.trim().isEmpty()) desc = "这个点位没有文字说明 · " + o.optString("cat", "");
        cardDesc.setText(desc.trim());
        cardDesc.setVisibility(View.VISIBLE);
        if (btnUndo != null) btnUndo.setVisibility("none".equals(state) ? View.GONE : View.VISIBLE);
        if (btnDone != null) {
            btnDone.setEnabled(true);
            if (compactPhone()) btnDone.setText("done".equals(state) ? "↶" : "✓");
            btnDone.setBackground(roundBg("done".equals(state) ? "#FF1F9B65" : "#CC1F6B45", "#00000000"));
        }
        cardTip.setText(idLine(o));
        if (compactPhone()) cardTip.setVisibility(View.GONE);
        // 换了点位**不再自动收起** —— 展开是你按的,就该一直是展开的,只是内容换成新点位
        String key = o.optString("key", "");
        if (!key.equals(detailKey)) detailKey = key;
        applyDetailState();
        loadDetail(o);      // 地图常驻,必须每次都刷(loadImg 内部自己判断要不要加载配图)
    }

    private static final String BILI_MOBILE_PLAYER = "/blackboard/webplayer/mbplayer.html";

    private void openVideo() {
        android.net.Uri playerUrl = biliPlayerUrl(optStr(cur(), "video"));
        if (playerUrl == null) {
            toast("该链接无法用浮窗播放器打开");
            return;
        }

        if (videoPanel != null) {
            if (playerUrl.equals(activeVideoUrl)) {
                restoreVideoPlayer();
                return;
            }
            closeVideoPlayer();
        }
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setBackgroundColor(0xFF101820);
        LinearLayout toolbar = new LinearLayout(this);
        panel.addView(toolbar, new LinearLayout.LayoutParams(-1, dp(34)));
        chip("最小化 −", "#AA334455", toolbar, 1f).setOnClickListener(v -> minimizeVideoPlayer());
        chip("关闭 ×", "#AA334455", toolbar, 1f).setOnClickListener(v -> closeVideoPlayer());

        android.webkit.WebView player = null;
        WindowManager.LayoutParams layout = null;
        try {
            player = new android.webkit.WebView(this);
            player.setBackgroundColor(Color.BLACK);
            player.getSettings().setJavaScriptEnabled(true);
            player.getSettings().setDomStorageEnabled(true);
            player.getSettings().setAllowFileAccess(false);
            player.getSettings().setAllowContentAccess(false);
            player.getSettings().setMediaPlaybackRequiresUserGesture(true);
            player.setWebViewClient(new android.webkit.WebViewClient() {
                @Override public boolean shouldOverrideUrlLoading(
                        android.webkit.WebView view, android.webkit.WebResourceRequest request) {
                    android.net.Uri uri = request.getUrl();
                    return !"https".equals(uri.getScheme()) || (request.isForMainFrame()
                            && !("www.bilibili.com".equals(uri.getHost())
                            && BILI_MOBILE_PLAYER.equals(uri.getPath())));
                }

                @Override public void onPageFinished(android.webkit.WebView view, String url) {
                    android.net.Uri page = android.net.Uri.parse(url);
                    if (view != videoPlayer || !"https".equals(page.getScheme())
                            || !"www.bilibili.com".equals(page.getHost())
                            || !BILI_MOBILE_PLAYER.equals(page.getPath())) return;
                    try (InputStream in = getAssets().open("bili_video_gestures.js");
                         ByteArrayOutputStream script = new ByteArrayOutputStream()) {
                        byte[] buffer = new byte[4096];
                        int count;
                        while ((count = in.read(buffer)) != -1) script.write(buffer, 0, count);
                        view.evaluateJavascript(script.toString("UTF-8"), null);
                    } catch (java.io.IOException e) {
                        Log.add(OverlayService.this, "加载长按倍速手势失败: " + e);
                    }
                }

                @Override public void onReceivedError(android.webkit.WebView view,
                        android.webkit.WebResourceRequest request, android.webkit.WebResourceError error) {
                    if (request.isForMainFrame()) toast("B 站播放器加载失败");
                }
            });
            panel.addView(player, new LinearLayout.LayoutParams(-1, 0, 1));
            DisplayMetrics display = overlayMetrics();
            int width = Math.min(dp(410), display.widthPixels - dp(20));
            int height = Math.min(display.heightPixels - dp(20), width * 9 / 16 + dp(40));
            layout = phoneWindow(width, height, true);
            layout.flags |= WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED;
            layout.gravity = Gravity.CENTER;
            wm.addView(panel, layout);
            videoPanel = panel;
            videoPlayer = player;
            activeVideoUrl = playerUrl;
            player.loadUrl(playerUrl.toString());
        } catch (RuntimeException e) {
            if (videoPanel != null) closeVideoPlayer();
            else if (player != null) {
                panel.removeView(player);
                player.destroy();
            }
            toast("无法打开浮窗播放器");
            Log.add(this, "浮窗视频启动失败: " + e);
        }
    }

    private android.net.Uri biliPlayerUrl(String value) {
        android.net.Uri source = android.net.Uri.parse(value);
        String host = source.getHost();
        if (!source.isHierarchical() || host == null
                || !(host.equals("bilibili.com") || host.endsWith(".bilibili.com"))) return null;
        List<String> parts = source.getPathSegments();
        String id;
        if (parts.size() >= 2 && "video".equals(parts.get(0))) id = parts.get(1);
        else id = source.getQueryParameter("bvid");
        if (id == null) return null;
        android.net.Uri.Builder builder = android.net.Uri.parse("https://www.bilibili.com" + BILI_MOBILE_PLAYER)
                .buildUpon().appendQueryParameter("autoplay", "0").appendQueryParameter("danmaku", "0");
        if (id.matches("BV[A-Za-z0-9]{10}")) builder.appendQueryParameter("bvid", id);
        else if (id.matches("av[0-9]+")) builder.appendQueryParameter("aid", id.substring(2));
        else return null;
        String page = source.getQueryParameter("p"), time = source.getQueryParameter("t");
        if (page != null && page.matches("[1-9][0-9]*")) builder.appendQueryParameter("p", page);
        if (time != null && time.matches("[0-9]+([.][0-9]+)?")) builder.appendQueryParameter("t", time);
        return builder.build();
    }

    private void minimizeVideoPlayer() {
        if (videoPanel == null || videoMinimized) return;
        videoMinimized = true;
        // 保留 WebView 和媒体缓冲，停在当前进度。
        videoPlayer.evaluateJavascript(
                "document.querySelectorAll('video').forEach(v => v.pause())", null);
        videoPanel.setVisibility(View.GONE);
        syncVideoBtn();
    }

    private void restoreVideoPlayer() {
        if (videoPanel == null || !videoMinimized || phonePortrait) return;
        videoMinimized = false;
        videoPanel.setVisibility(View.VISIBLE);
        syncVideoBtn();
    }

    private void closeVideoPlayer() {
        if (videoPanel == null) return;
        wm.removeView(videoPanel);
        videoPanel.removeView(videoPlayer);
        videoPlayer.onPause();
        videoPlayer.stopLoading();
        videoPlayer.destroy();
        videoPanel = null;
        videoPlayer = null;
        activeVideoUrl = null;
        videoMinimized = false;
        hide(videoRestoreBtn);
    }

    /** 展开状态与按钮文字必须永远一致 —— 之前换点时把 detailBox 藏了却没改按钮,
     *  于是出现「按钮写着收起、其实是收起的,一点反而展开」的怪事。 */
    private void applyDetailState() {
        if (detailBox != null) detailBox.setVisibility(detailOn ? View.VISIBLE : View.GONE);
        if (compactPhone() && cardDesc != null) cardDesc.setMaxLines(detailOn ? 3 : 1);
        if (btnExpand != null) {
            if (compactPhone()) btnExpand.setText(cardHidden ? "显示" : (detailOn ? "收图" : "图"));
            else btnExpand.setText(detailOn ? "📷 收起" : "📷 展开");
        }
        syncFloatingButtons();
    }

    /** 最后一行:两侧 id 各自跟上自己的标记状态 —— 两站可能不一样,分开显示 */
    private String idLine(JSONObject o) {
        StringBuilder sb = new StringBuilder();
        sb.append("v3:").append(o.isNull("v3_id") ? "–" : o.optString("v3_id"));
        if (!o.isNull("v3_id")) sb.append(' ').append(markEmoji(o.optString("v3_state", null)));
        sb.append("   mhy:").append(o.isNull("mhy_id") ? "–" : o.optString("mhy_id"));
        if (!o.isNull("mhy_id")) sb.append(' ').append(markEmoji(o.optString("mhy_state", null)));
        if (o.isNull("v3_id") || o.isNull("mhy_id")) sb.append("  单站点位");
        return sb.toString();
    }

    /** 已完成 / 进行中 / 未标记;null = 这一侧没有对应点位 */
    private String markEmoji(String state) {
        if (state == null || state.isEmpty() || "null".equals(state)) return "";
        if ("done".equals(state)) return "✅";
        if ("doing".equals(state)) return "⏳";
        return "⬜";
    }

    private void toggleDetail() {
        if (cur() == null) { detailOn = false; applyDetailState(); return; }
        detailOn = !detailOn;
        if (detailOn && failedPhotoUrl != null) {
            if (failedPhotoUrl.equals(imgView.getTag())) imgView.setTag(null);
            failedPhotoUrl = null;
        }
        refreshCard();          // 显示状态统一由 refreshCard + applyDetailState 决定,避免两边打架
        clampPanelOnScreen();
    }

    /**
     * 刷新详情。
     *
     * **小地图是常驻的**(放在 body 顶上,不用展开),所以它必须每次都刷 ——
     * 以前整个 loadDetail 只在 detailOn 时调用,结果刚启动时地图一直是空的,
     * 得点一下「📷 展开/收起」才出现。配图则只在展开时才需要加载。
     */
    private void loadDetail(JSONObject o) {
        loadMap(o);
        if (detailOn) loadImg(o);
    }

    /** ① 俯视地形图:米哈游官方瓦片拼的,把附近点位一起带过去画。常驻,和展开无关。 */
    private void loadMap(JSONObject o) {
        if (radarLp != null && (cardHidden || phonePortrait || radarZoomDragging)) return;
        if (!o.isNull("lat") && !o.isNull("lng")) {
            double lat = o.optDouble("lat"), lng = o.optDouble("lng");
            if (!Double.isFinite(lat) || !Double.isFinite(lng)) return;
            StringBuilder pts = new StringBuilder();
            for (int i = 0; i < near.size() && i < 30; i++) {
                JSONObject p = near.get(i);
                if (p.isNull("lat") || p.isNull("lng")) continue;
                if (pts.length() > 0) pts.append(';');
                pts.append(p.optDouble("lat")).append(',').append(p.optDouble("lng")).append(',')
                        .append(p.optString("state", "none"));
            }
            int rad = radarLp != null ? phoneRadarRadius() : Math.max(40, Math.min(400, prefs.nearR()));
            // 圆心是**当前卡片那个点位**,所以还得单独告诉服务端"角色自己在哪":
            // 服务端会在图上多画一个品红标记,超出 r 就贴圆边内侧只表示方向。
            // lastLng/lastLat 就是定位结果 j.pos,和 near 里每条的 lat/lng 同一套口径;
            // 换地图时会置成 NaN,这时候不发,服务端就当没有。
            String me = (radarLp != null || Double.isNaN(lastLng) || Double.isNaN(lastLat))
                    ? "" : "&me=" + lastLat + "," + lastLng;
            String url = prefs.server() + "/poi_map?lat=" + lat + "&lng=" + lng
                    + "&r=" + rad + "&size=420&map_id=" + lastMapId
                    + me
                    + (pts.length() > 0 ? "&pts=" + pts : "");
            mapView.setVisibility(View.VISIBLE);
            loadImage(url, mapView);
        } else {
            mapView.setVisibility(View.GONE);
        }
    }

    /** ② 配图:默认显示 v3 的实景图(有的话),官方的排第二张,右上角两个「＋」分别放大 */
    private void loadImg(JSONObject o) {
        String img = optStr(o, "img");
        String img2 = optStr(o, "img2");
        if (img2.equals(img)) img2 = "";
        imgUrl1 = img.isEmpty() ? null : img;
        imgUrl2 = img2.isEmpty() ? null : img2;

        // 「＋」上标出来源:只有一张时不加前缀,两张时分别是 V3 / 官
        if (plusBtn != null) {
            String t1 = optStr(o, "img_tag");
            if (compactPhone()) {
                plusBtn.setText("");
                boolean official = "官方".equals(t1);
                plusBtn.setBackground(roundBg(official ? "#E5D5A51E" : "#E51E6FD9", "#AAFFFFFF"));
                plusBtn.setContentDescription(official ? "官方配图" : "V3 配图");
            } else plusBtn.setText(imgUrl2 != null && !t1.isEmpty() ? t1 + "＋" : "＋");
        }
        if (plusBtn2 != null) {
            String t2 = optStr(o, "img2_tag");
            if (compactPhone()) {
                plusBtn2.setText("");
                plusBtn2.setBackground(roundBg("#E5D5A51E", "#AAFFFFFF"));
                plusBtn2.setContentDescription("官方配图");
            } else plusBtn2.setText(t2.isEmpty() ? "官＋" : t2 + "＋");
        }

        if (imgUrl1 == null) {
            imgView.setTag(null);
            imgView.setImageDrawable(null);
            imgView.setVisibility(View.GONE);
            setPhotoStatus("此点位没有配图");
        } else {
            loadImage(imgUrl1, imgView);
        }
        syncPlusButtons();
    }

    /**
     * 全屏放大。官方配图 10% 是**动图 GIF**(实测最多 230 帧 / 29MB),所以这里优先拿原始
     * 字节交给 ImageDecoder —— 它按内容返回 AnimatedImageDrawable(动的)或 BitmapDrawable(静的)。
     *
     * 原字节可能因为太大没被缓存,那就**先把静态图显示出来**,同时在后台下整张,
     * 下完再换成会动的。这样点下去立刻有反应,也不会为了缓存一张 29MB 的动图把内存吃光。
     */
    private void showZoom(String url, Bitmap fallback) {
        if (zoomView != null) return;
        if (url == null && fallback == null) return;
        byte[] raw = (Build.VERSION.SDK_INT >= 28 && url != null) ? rawCache.get(url) : null;

        zoomView = new ImageView(this);
        zoomView.setScaleType(ImageView.ScaleType.FIT_CENTER);
        zoomView.setBackgroundColor(Color.parseColor("#F0000000"));
        if (raw == null && fallback != null) zoomView.setImageBitmap(fallback);  // 先贴静态图顶着
        zoomView.setOnClickListener(v -> hideZoom());
        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT,
                overlayType(), WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        allowCutout(lp);        // 全屏放大层同理,打孔屏上不然会露边
        lp.gravity = Gravity.TOP | Gravity.START;
        try {
            wm.addView(zoomView, lp);
        } catch (Exception e) {
            Log.add(this, "放大失败: " + e);
            zoomView = null;
            return;
        }
        zoomUrl = url;
        if (Build.VERSION.SDK_INT < 28 || url == null) {
            Log.add(this, "放大查看 静图(系统 < 9,不支持动图)");
            return;
        }
        if (raw != null) {
            applyZoomBitmap(raw);
        } else {
            Log.add(this, "放大查看 下面这张原图还没缓存,先显示静态图并后台下载");
            downloadForZoom(url);
        }
    }

    /** 把原始字节解成 drawable 贴上去;是动图就自动播 */
    private void applyZoomBitmap(byte[] raw) {
        if (zoomView == null || Build.VERSION.SDK_INT < 28) return;
        try {
            Drawable d = GifPlay.decode(raw);
            if (zoomView == null) return;
            zoomView.setImageDrawable(d);
            zoomDrawable = d;
            GifPlay.start(d);
            Log.add(this, "放大查看 " + (GifPlay.isAnimated(d) ? "动图" : "静图")
                    + " " + Math.max(1, raw.length / 1024) + "KB");
        } catch (Exception e) {
            Log.add(this, "动图解码失败,保持静态图: " + e);
        }
    }

    /** 放大时现下原图(只为了动图;静态图不需要) */
    private void downloadForZoom(final String url) {
        new Thread(() -> {
            try {
                byte[] raw = download(url);
                ui.post(() -> {
                    cacheRaw(url, raw);
                    if (zoomView != null && url.equals(zoomUrl)) applyZoomBitmap(raw);
                });
            } catch (Exception e) {
                Log.add(this, "放大下载失败: " + e);
            }
        }, "yswb-zoom").start();
    }

    private void hideZoom() {
        if (zoomView == null) return;
        if (Build.VERSION.SDK_INT >= 28 && zoomDrawable != null) {
            try { GifPlay.stop(zoomDrawable); } catch (Exception ignored) {}
        }
        zoomDrawable = null;
        zoomUrl = null;
        try { zoomView.setImageDrawable(null); } catch (Exception ignored) {}
        try { wm.removeView(zoomView); } catch (Exception ignored) {}
        zoomView = null;
    }

    /** 按总字节预算缓存原图字节(动图能到 29MB,按条数淘汰会爆内存) */
    private void cacheRaw(String url, byte[] raw) {
        if (raw == null || url == null || raw.length > RAW_BUDGET) return;
        byte[] old = rawCache.put(url, raw);
        rawCacheBytes += raw.length - (old == null ? 0 : old.length);
        java.util.Iterator<java.util.Map.Entry<String, byte[]>> it = rawCache.entrySet().iterator();
        while (rawCacheBytes > RAW_BUDGET && it.hasNext()) {
            java.util.Map.Entry<String, byte[]> e = it.next();
            if (e.getKey().equals(url)) continue;               // 别把刚放进去的踢掉
            rawCacheBytes -= e.getValue().length;
            it.remove();
        }
    }

    /**
     * ImageDecoder / AnimatedImageDrawable 是 API 28 才有的。单独塞进这个类里,
     * 老机器根本不会加载它(ART 按需解析),不会 NoClassDefFoundError。
     */
    @android.annotation.TargetApi(28)
    private static class GifPlay {
        static Drawable decode(byte[] raw) throws Exception {
            android.graphics.ImageDecoder.Source src =
                    android.graphics.ImageDecoder.createSource(java.nio.ByteBuffer.wrap(raw));
            return android.graphics.ImageDecoder.decodeDrawable(src, (decoder, info, s) -> {
                int longSide = Math.max(info.getSize().getWidth(), info.getSize().getHeight());
                int sample = 1;
                while (longSide / (sample * 2) >= 1400) sample *= 2;   // 3000px 的原图别整张解出来
                if (sample > 1) decoder.setTargetSampleSize(sample);
            });
        }

        static boolean isAnimated(Drawable d) {
            return d instanceof android.graphics.drawable.AnimatedImageDrawable;
        }

        static void start(Drawable d) {
            if (d instanceof android.graphics.drawable.AnimatedImageDrawable) {
                ((android.graphics.drawable.AnimatedImageDrawable) d).start();
            }
        }

        static void stop(Drawable d) {
            if (d instanceof android.graphics.drawable.AnimatedImageDrawable) {
                ((android.graphics.drawable.AnimatedImageDrawable) d).stop();
            }
        }
    }

    /**
     * 后台取图贴到 ImageView。
     * 三条规矩,都是为了「同一张图不要闪」:
     *   ① URL 没变 → 什么都不做(以前每 3.5s 重下一次,还先置空,所以看着一黑一亮)
     *   ② URL 变了 → **不清空旧图**,等新图解好直接替换,中间不断档
     *   ③ 解过的图进内存缓存,翻回来秒出
     */
    private void loadImage(final String url, final ImageView v) {
        if (url == null || url.isEmpty()) {
            v.setTag(null);
            v.setVisibility(View.GONE);
            return;
        }
        String cur = v.getTag() instanceof String ? (String) v.getTag() : null;
        if (url.equals(cur)) {                          // ① 还是同一张
            // 中间可能被别的点位藏起来过(那个点没配图),这里要能重新露出来
            if (v.getVisibility() != View.VISIBLE && bitmapOf(v) != null) {
                v.setVisibility(View.VISIBLE);
                syncPlusButtons();
            }
            return;
        }

        // 卡片里只放缩略图:走本机服务,动图只取第一帧。原图 29MB -> 缩略图几十 KB。
        // 原图 URL 仍然记在 tag 里 —— 「＋」放大时要拿它去下会动的原图。
        String show = url;
        boolean isThumb = false;
        if (v == imgView) {
            try {
                show = prefs.server() + "/img?u=" + java.net.URLEncoder.encode(url, "UTF-8") + "&w=900";
                isThumb = true;
            } catch (Exception ignored) { }
        }
        final String fetchFrom = show;
        final boolean thumb = isThumb;

        if (v == imgView) {
            v.setImageDrawable(null);
            setPhotoStatus("正在加载配图…");
        }
        Bitmap hit = imgCache.get(url);
        v.setTag(url);
        v.setVisibility(View.VISIBLE);
        if (hit != null) {                              // ③ 缓存命中,直接换
            v.setImageBitmap(hit);
            if (v instanceof PhoneRadarView) ((PhoneRadarView) v).setMapImageGeometry(url);
            if (v == imgView) setPhotoStatus("");
            syncPlusButtons();
            return;
        }
        final int target = v == mapView ? 520 : 900;    // 解码目标边长,避免 3000px 大图撑爆内存
        new Thread(() -> {
            try {
                final byte[] raw = download(fetchFrom);
                // 先只读尺寸,再按需要下采样解码
                android.graphics.BitmapFactory.Options op = new android.graphics.BitmapFactory.Options();
                op.inJustDecodeBounds = true;
                android.graphics.BitmapFactory.decodeByteArray(raw, 0, raw.length, op);
                int sample = 1;
                while (op.outWidth / (sample * 2) >= target && op.outHeight / (sample * 2) >= target) sample *= 2;
                op.inJustDecodeBounds = false;
                op.inSampleSize = sample;
                op.inPreferredConfig = Bitmap.Config.ARGB_8888;
                final Bitmap bm = android.graphics.BitmapFactory.decodeByteArray(raw, 0, raw.length, op);
                Log.add(this, "取图 " + op.outWidth + "x" + op.outHeight + " sample=" + sample
                        + " -> " + (bm == null ? "null" : bm.getWidth() + "x" + bm.getHeight())
                        + " " + (raw.length / 1024) + "KB");
                ui.post(() -> {
                    if (!url.equals(v.getTag())) return;      // 期间又换了一张,这张作废
                    if (bm != null) {
                        imgCache.put(url, bm);
                        // 只有真的下了原图才留原字节(缩略图不能拿去播动图)
                        if (!thumb) cacheRaw(url, raw);
                        v.setImageBitmap(bm);                 // ② 直接替换,中间不清空
                        if (v instanceof PhoneRadarView) ((PhoneRadarView) v).setMapImageGeometry(url);
                        if (v == imgView) setPhotoStatus("");
                    } else {
                        imageLoadFailed(v, url);
                    }
                    syncFloatingButtons();
                });
            } catch (Exception e) {
                Log.add(this, "取图失败 " + url + " : " + e);
                ui.post(() -> {
                    if (!url.equals(v.getTag())) return;
                    imageLoadFailed(v, url);
                    syncFloatingButtons();
                });
            }
        }, "yswb-img").start();
    }

    private void setPhotoStatus(String message) {
        if (photoStatus == null) return;
        photoStatus.setText(message);
        photoStatus.setVisibility(message.isEmpty() ? View.INVISIBLE : View.VISIBLE);
    }

    private void imageLoadFailed(ImageView view, String url) {
        if (view == imgView) {
            failedPhotoUrl = url;
            view.setImageDrawable(null);
            setPhotoStatus("配图加载失败，收起后可重试");
        } else if (view instanceof PhoneRadarView && bitmapOf(view) != null) {
            view.setTag(null);
            ((PhoneRadarView) view).setPreviewRadius(0);
        } else {
            view.setTag(null);
            view.setVisibility(View.GONE);
        }
    }

    /** 方位:显示成「东北 33m(北32 东15)」这种 —— 比单给一个直线距离好找路。
     *  统一口径里 +lat 是南、+lng 是东,所以北 = lat 差值取反。
     *
     *  **距离用当前位置实时算**,不用服务端返回的 dist/north/east ——
     *  那是"拉列表那一刻"的值,锁定一个点之后你在动,它就定死了。
     *  服务端字段只在拿不到坐标时兜底。 */
    private String bearing(JSONObject o) {
        double lat = o.optDouble("lat", Double.NaN), lng = o.optDouble("lng", Double.NaN);
        double n, e;
        if (!Double.isNaN(lat) && !Double.isNaN(lng) && !Double.isNaN(lastLat) && !Double.isNaN(lastLng)) {
            n = lastLat - lat;                 // 正 = 北
            e = lng - lastLng;                 // 正 = 东
        } else {
            n = o.optDouble("north", 0);
            e = o.optDouble("east", 0);
        }
        double d = Math.hypot(e, n);
        String dir = o.optString("dir", "");
        if (dir.isEmpty() || !Double.isNaN(lat)) dir = dir8(n, e);
        if (Math.abs(n) < 0.5 && Math.abs(e) < 0.5) return String.format(Locale.US, "%.0fm · 脚下", d);
        StringBuilder sb = new StringBuilder();
        sb.append(dir).append(' ').append(String.format(Locale.US, "%.0fm", d)).append('(');
        if (Math.abs(n) >= 0.5) sb.append(n >= 0 ? '北' : '南').append(String.format(Locale.US, "%.0f", Math.abs(n)));
        if (Math.abs(n) >= 0.5 && Math.abs(e) >= 0.5) sb.append(' ');
        if (Math.abs(e) >= 0.5) sb.append(e >= 0 ? '东' : '西').append(String.format(Locale.US, "%.0f", Math.abs(e)));
        sb.append(')');
        return sb.toString();
    }

    private String dir8(double north, double east) {
        if (Math.abs(north) < 0.5 && Math.abs(east) < 0.5) return "脚下";
        double a = Math.toDegrees(Math.atan2(east, north));
        if (a < 0) a += 360;
        String[] d = {"北", "东北", "东", "东南", "南", "西南", "西", "西北"};
        return d[(int) Math.round(a / 45) % 8];
    }

    /** 写状态到本地库;配对点位两侧一起写,网页端靠 /api/marks/since 增量同步 */
    private void setMark(String state) {
        final JSONObject o = cur();
        if (o == null) return;
        final String name = o.optString("title", "?");
        final boolean unlockAfter = "done".equals(state) && locked;
        cardTip.setText("提交中…");
        new Thread(() -> {
            try {
                JSONObject req = new JSONObject();
                req.put("state", state);
                req.put("map_id", lastMapId);
                if (!o.isNull("v3_id")) req.put("v3_id", o.optInt("v3_id"));
                if (!o.isNull("mhy_id")) req.put("mhy_id", o.optInt("mhy_id"));
                JSONObject r = new JSONObject(postJson(prefs.server() + "/api/mark/set", req.toString()));
                // 提示精简(2026-09-25 反馈):不带括号内容,rev 只进日志
                final String msg = "已" + ("done".equals(state) ? "完成" : "取消标记") + ":" + name;
                Log.add(this, "标记 " + msg + " (rev " + r.optInt("rev") + ") " + req);
                ui.post(() -> {
                    if (compactPhone()) setStatus(msg);
                    else cardTip.setText(msg);
                    // 标完了就没必要继续锁着这个点
                    if (unlockAfter) {
                        Log.add(this, "「" + name + "」已标完成,自动解锁");
                        locked = false;
                        lockedRow = null;
                        syncModeButtons();
                    }
                });
                fetchNearby(lastLng, lastLat, true);
            } catch (Exception e) {
                Log.add(this, "标记失败: " + e);
                ui.post(() -> {
                    if (compactPhone()) setStatus("标记失败: " + e.getMessage());
                    else cardTip.setText("❌ " + e.getMessage());
                });
            }
        }, "yswb-mark").start();
    }

    private int overlayType() {        return Build.VERSION.SDK_INT >= 26
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;
    }

    /** API 27+ 的窗口默认是 LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT —— **不允许覆盖挖孔区**。
     *  横屏打孔在短边(左侧)时,系统会把窗口整体右移一个 inset、宽度相应收窄,于是:
     *    · 遮罩只画到 getWidth() → 左边露一条缝,透出游戏;
     *    · 触摸的 getX() 变成"窗口相对坐标",而截图/裁剪用的是 MediaProjection 的
     *      **屏幕绝对坐标**(帧是完整 Display,含挖孔区)→ 标定框与上传图差一个 leftInset。
     *  统一声明 SHORT_EDGES,允许窗口伸进短边的挖孔区。无挖孔的设备上它等效默认,行为不变。
     *  (见 issue #3) */
    private void allowCutout(WindowManager.LayoutParams lp) {
        if (Build.VERSION.SDK_INT >= 27) {
            lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }
    }

    /** 是不是平板 —— 安卓惯例按 sw600dp 分界。
     *  平板 2560×1600@274 -> sw≈934dp;手机 2772×1240@436 -> sw≈455dp、2400×1080@420 -> sw≈411dp。
     *  目前只用来决定配图放哪儿:平板横向富余,配图留在下方;手机改成跟小地图并排。 */
    private boolean isTablet() {
        return getResources().getConfiguration().smallestScreenWidthDp >= 600;
    }

    private boolean compactPhone() {
        return !isTablet();
    }

    private DisplayMetrics overlayMetrics() {
        DisplayMetrics metrics = new DisplayMetrics();
        wm.getDefaultDisplay().getRealMetrics(metrics);
        return metrics;
    }

    @Override
    public void onConfigurationChanged(android.content.res.Configuration config) {
        super.onConfigurationChanged(config);
        if (layoutEditor != null) finishPhoneLayout(false);
        closePhoneSettings();
        minimizeVideoPlayer();
        if (compactPhone()) clampPanelOnScreen();
        if (calib != null) {
            DisplayMetrics display = overlayMetrics();
            if (calib.displayWidth != display.widthPixels || calib.displayHeight != display.heightPixels) {
                calib.close();
            }
        }
    }

    /** 悬浮球:拖动 + 单击 + 长按 */
    private class DragTapListener implements View.OnTouchListener {
        private float downX, downY;
        private int startX, startY;
        private boolean moved;

        @Override
        public boolean onTouch(View v, MotionEvent e) {
            switch (e.getAction()) {
                case MotionEvent.ACTION_DOWN:
                    downX = e.getRawX();
                    downY = e.getRawY();
                    startX = ctlLp.x;
                    startY = ctlLp.y;
                    moved = false;
                    longPressed = false;
                    longPress = () -> {
                        longPressed = true;
                        toggleContinuous();
                    };
                    ui.postDelayed(longPress, 600);
                    return true;
                case MotionEvent.ACTION_MOVE:
                    float dx = e.getRawX() - downX, dy = e.getRawY() - downY;
                    if (Math.abs(dx) > 12 || Math.abs(dy) > 12) {
                        moved = true;
                        ui.removeCallbacks(longPress);
                    }
                    if (moved) {
                        // 面板挂在屏幕右边,x 是「离右边多远」,所以往右拖 x 要变小
                        DisplayMetrics display = compactPhone() ? overlayMetrics() : null;
                        int width = display == null ? screenW : display.widthPixels;
                        int height = display == null ? screenH : display.heightPixels;
                        float horizontal = display == null ? -dx : dx;
                        ctlLp.x = clamp((int) (startX + horizontal), 0,
                                Math.max(0, width - (radarLp == null ? Math.max(panelW, bodyW) : panelW)));
                        ctlLp.y = clamp((int) (startY + dy), 0, Math.max(0, height - dp(60)));
                        try { wm.updateViewLayout(ctlPanel, ctlLp); } catch (Exception ignored) {}
                        layoutWindows();          // 显示层跟着按钮层一起走
                    }
                    return true;
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    ui.removeCallbacks(longPress);
                    if (moved) {
                        if (compactPhone()) prefs.setPhonePanelPos(ctlLp.x, ctlLp.y);
                        else prefs.setPanelPos(ctlLp.x, ctlLp.y);
                        clampPanelOnScreen();
                    } else if (!longPressed) captureAndSend();
                    return true;
            }
            return false;
        }
    }

    private void toggleContinuous() {
        continuous = !continuous;
        ui.removeCallbacks(loop);
        if (continuous) {
            setStatus("🔁 连续跟随 开 · 每 " + prefs.interval() + "ms");
            ui.post(loop);
        } else {
            setStatus("连续跟随 已关");
        }
    }

    private void captureAndSend() {
        captureAndSend(null);
    }

    /**
     * 以「现在卡片上这条点位」为真值校正圆心。
     *
     * 为什么要这么改:以前要在 App 里手输米哈游网页地图上的 lng,lat ——
     * 但你基本不开网页端,根本不知道那个坐标是多少。而你**站在某个点位上**这件事
     * 本身就是真值:你踩在这个宝箱/仙灵上,它的坐标库里就有。
     * 所以只要走到一个点位旁边、点这个按钮就行。
     *
     * 默认拿最近的那条(列表按距离排序),也就是「我脚下这个」。
     */
    private void calibrateHere() {
        JSONObject o = cur();
        if (o == null) {
            setStatus("🎯 附近还没有点位可当基准 —— 先定位一次,走到一个宝箱/仙灵旁边再点");
            return;
        }
        if (o.isNull("lat") || o.isNull("lng")) {
            setStatus("🎯 这条没有坐标,换一条");
            return;
        }
        double lng = o.optDouble("lng"), lat = o.optDouble("lat");
        String name = o.optString("title", "?");
        String dist = bearing(o);
        // 提示精简(2026-09-25 反馈):一行说完,不带括号解释
        setStatus("🎯 校正:真值=「" + name + "」,当前显示 " + dist + ",校正后应为「脚下」");
        Log.add(this, "🎯 坐标校正:真值取当前点 " + name + " lng=" + lng + " lat=" + lat
                + "  (当前显示 " + dist + ")");
        captureAndSend(lng + "," + lat);
    }

    /** query 参数拼接:非首个才补 & */
    private static StringBuilder sep(StringBuilder sb) {
        if (sb.length() > 0) sb.append('&');
        return sb;
    }

    // ---------------- 截一帧并上传 ----------------
    private void captureAndSend(String truth) {
        if (busy || calib != null || layoutEditor != null || phonePortrait
                || (videoPanel != null && !videoMinimized)) return;
        // 服务端截图模式(2026-09-28):游戏串流到手机、电脑那边既跑服务又开原神,
        // 截屏改由电脑截 —— 本机不抓帧、不依赖截屏授权,把标定框/缩放尺寸原样发过去
        // (游戏分辨率与标定时一致,框的像素直接复用)。
        final boolean srv = prefs.srvCapture();
        if (!srv && reader == null) {
            setStatus("截屏未就绪,请回 App 重新授权");
            return;
        }
        if (!srv && !syncCaptureSize()) return;
        busy = true;
        new Thread(() -> {
            try {
                byte[] jpg = null;
                String desc = "";
                if (!srv) {
                    Image img = null;
                    for (int i = 0; i < 6 && img == null; i++) {
                        img = reader.acquireLatestImage();
                        if (img == null) Thread.sleep(60);
                    }
                    if (img == null) {
                        setStatus("没抓到画面,让游戏动一下再试");
                        return;
                    }
                    Bitmap full;
                    try {
                        Image.Plane p = img.getPlanes()[0];
                        ByteBuffer buf = p.getBuffer();
                        int rowStride = p.getRowStride(), pixStride = p.getPixelStride();
                        int w = rowStride / pixStride;
                        Bitmap raw = Bitmap.createBitmap(w, screenH, Bitmap.Config.ARGB_8888);
                        raw.copyPixelsFromBuffer(buf);
                        full = w == screenW ? raw : Bitmap.createBitmap(raw, 0, 0, screenW, screenH);
                    } finally {
                        img.close();
                    }

                    // 裁剪**只用标定框**,不留任何"校正偏移"的余地:
                    // 截图内容必须与校正状态完全无关,否则坐标误差会被转嫁到截图上,
                    // 偏移一大就被 clamp 钉在屏幕角、框再也动不了(见 issue #1)。
                    int[] c = prefs.crop();
                    int x0 = clamp(c[0], 0, screenW - 16), y0 = clamp(c[1], 0, screenH - 16);
                    int cw = clamp(c[2] - c[0], 16, screenW - x0), ch = clamp(c[3] - c[1], 16, screenH - y0);
                    Bitmap crop = Bitmap.createBitmap(full, x0, y0, cw, ch);
                    int out = prefs.outSize();
                    int outH = Math.max(16, Math.round(ch * (float) out / cw));
                    Bitmap small = Bitmap.createScaledBitmap(crop, out, outH, true);   // 保持长宽比,只做等比缩放

                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    small.compress(Bitmap.CompressFormat.JPEG, 88, bos);
                    jpg = bos.toByteArray();
                    desc = "截图 " + cw + "x" + ch + " -> " + out + "x" + outH + " " + (jpg.length / 1024) + "KB";
                }

                // 坐标修正量一起回传(绝对值,上传图像素):服务端把它加进框心算玩家位置。
                // 它不参与裁剪,所以这里不需要任何 手机像素↔上传像素 的换算。
                // 参数统一收集:srv 和本机只有 path 与 box/out 不同,corr/truth 拼法共用。
                int[] cr = prefs.correction();
                StringBuilder ps = new StringBuilder();
                if (srv) {
                    int[] c = prefs.crop();
                    ps.append("box=").append(c[0]).append(',').append(c[1])
                      .append(',').append(c[2]).append(',').append(c[3])
                      .append("&out=").append(prefs.outSize());
                    desc = "服务端截图 box=" + c[0] + "," + c[1] + "," + c[2] + "," + c[3]
                            + " out=" + prefs.outSize();
                }
                if (cr[0] != 0 || cr[1] != 0) {
                    sep(ps).append("corr=").append(cr[0]).append(',').append(cr[1]);
                }
                if (truth != null && truth.trim().length() > 0) {
                    // 真值是**当前这张图**的原生坐标(旧日之海/霜月跟提瓦特不是一套),
                    // 所以要把 map_id 一起发过去,服务端才知道拿哪个换算反推。
                    sep(ps).append("truth=").append(java.net.URLEncoder.encode(truth.trim(), "UTF-8"))
                           .append("&map_id=").append(lastMapId);
                }
                String url = prefs.server() + (srv ? "/locate_screen" : "/locate_raw")
                        + (ps.length() > 0 ? "?" + ps : "");
                long t0 = System.currentTimeMillis();
                String body = post(url, srv ? new byte[0] : jpg);
                long cost = System.currentTimeMillis() - t0;
                JSONObject j = new JSONObject(body);
                if (j.has("offset_px")) {
                    org.json.JSONArray off = j.getJSONArray("offset_px");
                    // **覆盖,不累加**。服务端量到的永远是"框心相对真值差多少"这个绝对值,
                    // 累加是没有意义的,而且正是旧版越点越偏的根源。
                    int nx = (int) Math.round(off.getDouble(0));
                    int ny = (int) Math.round(off.getDouble(1));
                    prefs.setCorrection(nx, ny);
                    prefs.setTruth(truth);
                    Log.add(this, "坐标校正:修正量 (" + nx + ", " + ny + ") 上传图像素(覆盖,不累加);追踪 "
                            + j.optString("tracked") + " 真值 map" + optStr(j, "truth_map")
                            + " " + j.optString("truth"));
                    // 校正完立刻再拍一张,让用户直接看到修正后的位置(这一张不带 truth,不会递归)
                    ui.postDelayed(OverlayService.this::captureAndSend, 500);
                }
                if (j.optBoolean("ok")) {
                    // 这次落在哪张地图上:服务端拿最近的几个 v3 点投票判地区,
                    // 再查 region_map 得出 map_id(2=提瓦特 / 40=霜月…)。
                    // map 40 这种"独立坐标平面"的地区,点位和瓦片都得按它自己的口径取。
                    String mid = optStr(j, "map_id");
                    if (mid.isEmpty()) mid = "2";
                    final String area = optStr(j, "area");
                    if (!mid.equals(lastMapId)) {
                        Log.add(this, "换地图:map_id " + lastMapId + " -> " + mid
                                + (area.isEmpty() ? "" : "(地区 " + area + ")"));
                        lastMapId = mid;
                        near.clear();                 // 旧图那批点位的坐标是另一套,不能混着显示
                        fetchLng = Double.NaN;        // 强制重拉一次
                        nearbyAt = 0;
                    }
                    // pos = 当前地图自己平面里的 [lng, lat];没有专属换算时服务端给的就是 mhy。
                    // 非提瓦特图(远古圣山 map 36)上 mhy 是 [null,null] —— 占位,不是坐标。
                    JSONArray pos = j.optJSONArray("pos");
                    if (pos == null || pos.length() != 2) pos = j.optJSONArray("mhy");
                    boolean hasPos = pos != null && pos.length() == 2
                            && !pos.isNull(0) && !pos.isNull(1);
                    // 2026-09-25 反馈:状态行不显示坐标(「坐标」没人看)—— a/b/图坐标全去掉,
                    // 只留 ✅ + 点数/耗时/地区;完整 a/b 在日志(summarize)和 /latest 里都有。
                    // a/b 的读取一起删了:2026-09-24 远古圣山那类 null-a 帧(mhy_to_v3 返 NaN
                    // -> 服务端转 null)现在连读都不读,那条崩溃面随之消失。
                    final String areaTip = area.isEmpty() ? "" : (" · " + area);
                    setStatus(String.format(Locale.US, "✅ %d点 %dms%s",
                            j.optInt("n_in"), cost, areaTip));
                    // 定位成功 -> 顺手把这附近的待处理点位拉出来。
                    if (hasPos) {
                        fetchNearby(pos.getDouble(0), pos.getDouble(1));
                        lastLng = pos.getDouble(0);
                        lastLat = pos.getDouble(1);
                    }
                    // 有位置了就把卡片露出来(小地图也跟着出来)—— 除非用户自己收起来了。
                    // 「附近点位提示」关掉时 fetchNearby 会直接返回,所以这里也得管一下。
                    //
                    // ⚠ 必须走 ui.post:下面这段跑在 yswb-capture 线程上,而 setVisibility
                    //   是 View 操作。卡片本来是 GONE(刚建好面板 / 用户收起来时)会触发
                    //   invalidate -> ViewRootImpl.checkThread() -> CalledFromWrongThreadException。
                    //   卡片本来就是 VISIBLE 时 mVisibility 没变、不 invalidate,所以不报 ——
                    //   这就是它看起来"偶尔才失败"的原因(实测日志里 13 次,每次前面一行
                    //   都是「几何 … 卡片[… 0x0]」,即卡片尺寸为 0)。
                    if (card != null && !cardHidden) {
                        ui.post(() -> {
                            if (card != null && !cardHidden) {
                                card.setVisibility(View.VISIBLE);
                                clampPanelOnScreen();
                            }
                        });
                    }
                    // 每定位一次就重画一遍卡片:方位/距离是拿当前位置实时算的,
                    // 这样锁定的那个点也会随你走动一直更新,而不是定死
                    final String fixMap = mid;
                    final double fixLng = hasPos ? pos.optDouble(0) : Double.NaN;
                    final double fixLat = hasPos ? pos.optDouble(1) : Double.NaN;
                    ui.post(() -> {
                        if (mapView instanceof PhoneRadarView && hasPos) {
                            ((PhoneRadarView) mapView).recordFix(fixMap, fixLng, fixLat);
                            ui.removeCallbacks(expireRadarMotion);
                            ui.postDelayed(expireRadarMotion, 3800);
                        }
                        refreshCard();
                    });
                } else if (j.optBoolean("skipped")) {
                    // 画面里没有小地图中心的玩家箭头 —— 不在游戏画面(背包/地图/对话/黑屏),
                    // 服务端直接跳过不做匹配。这是正常情况,不当作错误,联网页也不跳。
                    setStatus("⏸ 没看到小地图箭头");
                } else {
                    setStatus("❌ " + j.optString("why"));
                }
                Log.add(this, desc + " -> " + summarize(j, body));
            } catch (Exception e) {
                setStatus("❌ " + e.getClass().getSimpleName() + ": " + e.getMessage());
                Log.add(this, "截图/上传失败: " + e);
            } finally {
                busy = false;
            }
        }, "yswb-capture").start();
    }

    private String post(String url, byte[] body) throws Exception {
        return postBytes(url, body, "image/jpeg");
    }

    /** 整张读下来;动图能有几十 MB,所以读超时给足 */
    private byte[] download(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(5000);
        c.setReadTimeout(60000);
        c.setRequestProperty("User-Agent", "Mozilla/5.0 yswb");
        try (InputStream in = c.getInputStream()) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
        }
    }

    private String postBytes(String url, byte[] body, String ctype) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setConnectTimeout(4000);
        c.setReadTimeout(15000);
        c.setRequestProperty("Content-Type", ctype);
        c.setFixedLengthStreamingMode(body.length);
        try (OutputStream os = c.getOutputStream()) {
            os.write(body);
        }
        return read(c);
    }

    private String postJson(String url, String json) throws Exception {
        return postBytes(url, json.getBytes("UTF-8"), "application/json");
    }

    private String get(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(4000);
        c.setReadTimeout(8000);
        return read(c);
    }

    private String read(HttpURLConnection c) throws Exception {
        StringBuilder sb = new StringBuilder();
        InputStream is = c.getResponseCode() >= 400 ? c.getErrorStream() : c.getInputStream();
        if (is == null) throw new Exception("HTTP " + c.getResponseCode());
        try (InputStream in = is) {
            byte[] b = new byte[4096];
            int n;
            while ((n = in.read(b)) > 0) sb.append(new String(b, 0, n, "UTF-8"));
        }
        return sb.toString();
    }

    /** 复用已授权的 VirtualDisplay，使截图像素与当前标定框一致。 */
    private boolean syncCaptureSize() {
        DisplayMetrics display = overlayMetrics();
        if (screenW == display.widthPixels && screenH == display.heightPixels) return true;
        ImageReader next = null;
        try {
            next = ImageReader.newInstance(display.widthPixels, display.heightPixels,
                    PixelFormat.RGBA_8888, 2);
            vd.resize(display.widthPixels, display.heightPixels, display.densityDpi);
            vd.setSurface(next.getSurface());
            reader.close();
            reader = next;
            screenW = display.widthPixels;
            screenH = display.heightPixels;
            density = display.densityDpi;
            return true;
        } catch (Exception e) {
            if (next != null) next.close();
            Log.add(this, "调整截屏尺寸失败: " + e);
            setStatus("截屏尺寸调整失败，请重新授权");
            return false;
        }
    }

    // ---------------- 标定:全屏拖框 ----------------
    private void startCalibration() {
        if (calib != null) return;
        DisplayMetrics display = overlayMetrics();
        if (compactPhone() && display.widthPixels <= display.heightPixels) {
            toast("请切到横屏原神，点悬浮窗里的「标定」");
            return;
        }
        calib = new CalibView(this, display.widthPixels, display.heightPixels);
        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT,
                overlayType(), WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT);
        allowCutout(lp);        // 必须:否则打孔屏上窗口被 inset 挤偏,遮罩露缝 + 标定框错位
        lp.gravity = Gravity.TOP | Gravity.START;
        wm.addView(calib, lp);
    }

    private class CalibView extends View {
        final RectF r = new RectF();
        final Paint dim = new Paint(), line = new Paint(), txt = new Paint(), box = new Paint();
        int mode = 0;                       // 1=移动, 2=左上 3=右上 4=左下 5=右下
        float lastX, lastY;
        final RectF btnSave = new RectF(), btnCancel = new RectF();
        final float touch = 90f;
        /** 方框的最小边长。框是拿来套小地图那个**圆**的,所以永远保持正方形。 */
        final float MIN_SIDE = 90f;
        /** 每帧都会画的三支笔。提成字段:标定界面常驻 60fps,
         *  原来在 onDraw 里每帧 new 三个 Paint,纯给 GC 喂饭。 */
        final Paint guide = new Paint(), cross = new Paint(), pb = new Paint();

        final int displayWidth, displayHeight;

        CalibView(Context c, int width, int height) {
            super(c);
            displayWidth = width;
            displayHeight = height;
            int[] p = prefs.crop();
            if (p[0] < 0) {
                // 从没标过:给一个**正方形**默认框,居中
                float side = Math.min(displayWidth, displayHeight) * 0.27f;
                float x0 = (displayWidth - side) / 2f, y0 = (displayHeight - side) / 2f;
                r.set(x0, y0, x0 + side, y0 + side);
            } else {
                // 标过:沿用保存的框,但**以中心为准**收成正方形 ——
                // 中心就是红十字(会被当成玩家位置的那个点),不能动;
                // 边长取宽高里较小的那个,等于原来的内切圆直径,套住的圆不变。
                float cx = (p[0] + p[2]) / 2f, cy = (p[1] + p[3]) / 2f;
                float side = Math.max(MIN_SIDE, Math.min(p[2] - p[0], p[3] - p[1]));
                r.set(cx - side / 2f, cy - side / 2f, cx + side / 2f, cy + side / 2f);
            }
            dim.setColor(0x99000000);
            line.setColor(0xFF00E5A0);
            line.setStyle(Paint.Style.STROKE);
            line.setStrokeWidth(4);
            box.setColor(0x3300E5A0);
            txt.setColor(Color.WHITE);
            txt.setTextSize(40);
            txt.setAntiAlias(true);
            // 内切圆辅助线(虚线)
            guide.setColor(0xFF00E5A0);
            guide.setStyle(Paint.Style.STROKE);
            guide.setStrokeWidth(3);
            guide.setPathEffect(new android.graphics.DashPathEffect(new float[]{18, 14}, 0));
            guide.setAntiAlias(true);
            // 红十字 = 会被当成"玩家位置"的那个点
            cross.setColor(0xFFFF3B30);
            cross.setStrokeWidth(4);
            cross.setStyle(Paint.Style.STROKE);
            cross.setAntiAlias(true);
            pb.setColor(0xCC2E7D5B);
        }

        @Override
        protected void onDraw(Canvas cv) {
            // 全程按**屏幕绝对坐标**画,和 r 保持同一套基准:
            //   · r 来自 prefs.crop(),而截图/裁剪用的是 MediaProjection 的完整 Display 坐标
            //   · 先把画布平移掉窗口原点 —— 窗口若被 cutout / 系统栏 inset 挪过位置,画出来才和 r 对得上
            //   · 铺满用 displayWidth/displayHeight,不用 getWidth()/getHeight():后者在 layout 完成前是 0,
            //     窗口没铺满时还会直接露出缝(见 issue #3)
            int[] o = new int[2];
            getLocationOnScreen(o);
            cv.save();
            cv.translate(-o[0], -o[1]);
            // 只压暗方框以外
            cv.drawRect(0, 0, displayWidth, r.top, dim);
            cv.drawRect(0, r.bottom, displayWidth, displayHeight, dim);
            cv.drawRect(0, r.top, r.left, r.bottom, dim);
            cv.drawRect(r.right, r.top, displayWidth, r.bottom, dim);
            cv.drawRect(r, box);
            cv.drawRect(r, line);
            // 内切圆辅助线:把方框调成"绿圆正好套住小地图圆",圆心就自动等于框心
            cv.drawCircle(r.centerX(), r.centerY(), Math.min(r.width(), r.height()) / 2f - 2, guide);
            // 红十字 = 会被当成"玩家位置"的那个点,必须对准小地图正中的玩家箭头
            float cx = r.centerX(), cy = r.centerY();
            cv.drawLine(cx - 46, cy, cx + 46, cy, cross);
            cv.drawLine(cx, cy - 46, cx, cy + 46, cross);
            cv.drawCircle(cx, cy, 14, cross);
            float bh = 90, bw = 240;
            // 按钮也用屏幕坐标摆(画布已平移),这样触摸测试和绘制天然同一套基准
            btnSave.set(displayWidth / 2f - bw - 20, displayHeight - bh - 60, displayWidth / 2f - 20, displayHeight - 60);
            btnCancel.set(displayWidth / 2f + 20, displayHeight - bh - 60, displayWidth / 2f + bw + 20, displayHeight - 60);
            pb.setColor(0xCC2E7D5B);
            cv.drawRect(btnSave, pb);
            pb.setColor(0xCC444444);
            cv.drawRect(btnCancel, pb);
            txt.setTextAlign(Paint.Align.CENTER);
            // 每组文字前**显式**设字号:onDraw 末尾会把 txt 调成 30 画提示语,
            // 而构造函数里那个 40 只对第一帧有效 —— 不设回来的话
            // 「保存/取消」从第二帧起一直是 30px。
            txt.setTextSize(40);
            cv.drawText("保存", btnSave.centerX(), btnSave.centerY() + 15, txt);
            cv.drawText("取消", btnCancel.centerX(), btnCancel.centerY() + 15, txt);
            txt.setTextSize(30);
            cv.drawText("调方框让【绿圈正好套住小地图圆】,红十字落在圆心的玩家箭头上",
                    displayWidth / 2f, 70, txt);
            cv.restore();       // 收掉 onDraw 开头那次 translate
        }

        @Override
        public boolean onTouchEvent(MotionEvent e) {
            // getX/getY 是**窗口相对坐标**;窗口原点未必在 (0,0)(挖孔/系统栏 inset 会挪它),
            // 而 r、btnSave/btnCancel 都是屏幕坐标 —— 不换算的话点「保存」会点不中,
            // 存进 prefs 的框也会整体缺一个 inset(见 issue #3)
            int[] o = new int[2];
            getLocationOnScreen(o);
            float x = e.getX() + o[0], y = e.getY() + o[1];
            switch (e.getAction()) {
                case MotionEvent.ACTION_DOWN:
                    lastX = x; lastY = y;
                    if (btnSave.contains(x, y)) {
                        prefs.setCrop(Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom));
                        prefs.clearCorrection();  // 框变了,基于旧框心量出来的修正量作废
                        Log.add(OverlayService.this, "标定已保存:crop=" + prefs.crop()[0] + "," + prefs.crop()[1]
                                + " - " + prefs.crop()[2] + "," + prefs.crop()[3] + " (坐标修正量已清零)");
                        Toast.makeText(OverlayService.this, "已保存裁剪框,请再做一次「🎯 校正」", Toast.LENGTH_LONG).show();
                        close();
                        return true;
                    }
                    if (btnCancel.contains(x, y)) { close(); return true; }
                    float h = hit();
                    if (near(x, y, r.left, r.top, h)) mode = 2;
                    else if (near(x, y, r.right, r.top, h)) mode = 3;
                    else if (near(x, y, r.left, r.bottom, h)) mode = 4;
                    else if (near(x, y, r.right, r.bottom, h)) mode = 5;
                    else if (r.contains(x, y)) mode = 1;
                    else mode = 0;
                    return true;
                case MotionEvent.ACTION_MOVE:
                    if (mode == 1) {
                        // 平移要限位:框被拖出屏幕再保存,服务端裁剪会被截断而框心
                        // 仍按没夹过的值算 -> 中心凭空偏掉(见 giatrack/locate.py 的
                        // 裁剪框四边 clamp)。保证至少 60px 留在屏内,贴边对齐也够用。
                        float nl = r.left + (x - lastX), nt = r.top + (y - lastY);
                        nl = Math.max(0, Math.min(nl, displayWidth - r.width()));
                        nt = Math.max(0, Math.min(nt, displayHeight - r.height()));
                        r.offset(nl - r.left, nt - r.top);   // 整体平移,尺寸不变
                    } else if (mode >= 2) {
                        // 拖角:**对角那个角**当锚点不动,宽高取同一个边长 —— 方框永远是正方形。
                        // 框是拿来套小地图那个圆(内切圆辅助线就是按它画的),圆是正圆,
                        // 所以框也必须正方;以前宽高各拖各的,一拖就成扁的。
                        // ⚠ 锚点必须在改 r 之前取出来(改 left 就会影响后面读 right 的那种顺序坑)。
                        final float ax = (mode == 2 || mode == 4) ? r.right : r.left;
                        final float ay = (mode == 2 || mode == 3) ? r.bottom : r.top;
                        float side = Math.max(Math.abs(x - ax), Math.abs(y - ay));
                        if (side < MIN_SIDE) side = MIN_SIDE;
                        if (side > Math.max(displayWidth, displayHeight)) side = Math.max(displayWidth, displayHeight);
                        if (mode == 2 || mode == 4) r.left = ax - side; else r.right = ax + side;
                        if (mode == 2 || mode == 3) r.top = ay - side; else r.bottom = ay + side;
                    }
                    lastX = x; lastY = y;
                    invalidate();
                    return true;
            }
            return true;
        }

        /** 角的判定半径。必须跟着方框缩 —— MIN_SIDE(90) == touch(90) 时,整个框
         *  都落在左上角的判定区里,而判定链里**角排在 r.contains 前面**,
         *  于是 mode=2 恒成立、mode=1 永远够不着:方框一缩到最小就再也拖不动了。
         *  方框 ≥270px(正常默认尺寸)时结果和以前完全一致。 */
        private float hit() {
            return Math.min(touch, Math.min(r.width(), r.height()) / 3f);
        }

        private boolean near(float x, float y, float cx, float cy, float rad) {
            return Math.abs(x - cx) < rad && Math.abs(y - cy) < rad;
        }

        private void close() {
            try { wm.removeView(calib); } catch (Exception ignored) {}
            calib = null;
            setStatus("就绪");
        }
    }

    // ---------------- 小工具 ----------------
    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    private int clamp(int v, int lo, int hi) {
        return Math.max(lo, Math.min(hi, v));
    }

    private void setStatus(String s) {
        Projection.setStatus(s);
        ui.post(() -> {
            if (status != null) status.setText(s);
        });
    }

    private void toast(String s) {
        ui.post(() -> Toast.makeText(this, s, Toast.LENGTH_LONG).show());
    }
}
