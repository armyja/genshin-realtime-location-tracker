package com.yswb.locate;

import android.content.Context;
import android.os.Build;

import java.io.OutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;

/**
 * 闪退兜底:装一个 UncaughtExceptionHandler,把堆栈
 *   ① 写进 App 自己的日志文件(界面「日志」那栏能看到)
 *   ② POST 到用户配置的本地 tracker /crash (stored on that computer)
 *   ③ 弹个 Toast,免得你完全不知道发生了什么
 *
 * 为什么不只靠 adb logcat:手机不一定插在电脑上。而定位本来就要连本地 tracker,
 * 这条路一定是通的。
 *
 * 上报是**同步**做的 —— 反正进程马上就死了,但超时给短一点,别卡住系统。
 */
public class Crash {

    private static boolean installed = false;

    public static synchronized void install(final Context ctx) {
        if (installed) return;
        installed = true;
        final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((t, e) -> {
            String trace = dump(t, e);
            try { Log.add(ctx, trace); } catch (Throwable ignored) { }
            try { report(ctx, trace); } catch (Throwable ignored) { }
            try {
                final Context app = ctx.getApplicationContext();
                new android.os.Handler(android.os.Looper.getMainLooper()).post(() ->
                        android.widget.Toast.makeText(app, "崩溃了,堆栈已写进日志",
                                android.widget.Toast.LENGTH_LONG).show());
            } catch (Throwable ignored) { }
            if (prev != null) prev.uncaughtException(t, e);
        });
    }

    private static String dump(Thread t, Throwable e) {
        StringWriter sw = new StringWriter();
        PrintWriter pw = new PrintWriter(sw);
        pw.println("💥 FATAL 线程=" + t.getName() + "  版本=" + Build.VERSION.RELEASE
                + " SDK=" + Build.VERSION.SDK_INT);
        e.printStackTrace(pw);
        pw.flush();
        return sw.toString();
    }

    /** 短超时同步上报 —— 进程正在死,不能等 */
    private static void report(Context ctx, String trace) throws Exception {
        String base = new Prefs(ctx).server();
        if (base == null || base.isEmpty()) return;
        HttpURLConnection c = (HttpURLConnection) new URL(base + "/crash?tag="
                + URLEncoder.encode("android", "UTF-8")).openConnection();
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setConnectTimeout(1500);
        c.setReadTimeout(1500);
        c.setRequestProperty("Content-Type", "text/plain; charset=utf-8");
        byte[] body = trace.getBytes("UTF-8");
        c.setFixedLengthStreamingMode(body.length);
        try (OutputStream os = c.getOutputStream()) {
            os.write(body);
        }
        c.getResponseCode();
        c.disconnect();
    }
}
