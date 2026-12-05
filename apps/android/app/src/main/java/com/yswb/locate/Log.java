package com.yswb.locate;

import android.content.Context;

import java.io.File;
import java.io.FileWriter;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.Date;
import java.util.Locale;

/**
 * 极简日志:内存里留最近 60 条给界面看,同时追加到 Android/data/包名/files/log.txt。
 *
 * <p>⚠ 文件**必须有上限**。以前只 append 从不删,而连续跟随时每 700ms 就写一行
 * (每行还带着整个响应 JSON),实测跑 3 天把 log.txt 撑到了 **140 MB** —— 手机存储
 * 白占,而且真要看的时候根本没法读。现在超过 {@link #MAX_BYTES} 只保留最后
 * {@link #KEEP_BYTES},用 {@link RandomAccessFile} 从尾部读,几百 MB 也不会整份读进内存。
 */
public class Log {
    private static final ArrayDeque<String> LINES = new ArrayDeque<>();
    private static final SimpleDateFormat FMT = new SimpleDateFormat("HH:mm:ss.SSS", Locale.US);
    private static final long MAX_BYTES = 2L * 1024 * 1024;   // 超过这个就裁
    private static final long KEEP_BYTES = 1024 * 1024;       // 裁完留这么多
    private static File file;

    public static synchronized void add(Context ctx, String s) {
        String line = FMT.format(new Date()) + "  " + s;
        LINES.addLast(line);
        while (LINES.size() > 60) LINES.removeFirst();
        try {
            if (file == null && ctx != null) {
                File dir = ctx.getExternalFilesDir(null);
                if (dir != null) file = new File(dir, "log.txt");
            }
            if (file != null) {
                try (FileWriter w = new FileWriter(file, true)) {
                    w.write(line + "\n");
                }
                if (file.length() > MAX_BYTES) trim();
            }
        } catch (Exception ignored) {
        }
    }

    /** 只保留文件最后 KEEP_BYTES 字节,并且从下一个换行开始(免得留下半行/半个汉字) */
    private static void trim() {
        byte[] buf;
        long start;
        try {
            long len = file.length();
            start = Math.max(0, len - KEEP_BYTES);
            buf = new byte[(int) (len - start)];
            try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
                raf.seek(start);
                raf.readFully(buf);
            }
        } catch (Exception e) {
            return;
        }
        String tail = new String(buf, StandardCharsets.UTF_8);
        if (start > 0) {
            int nl = tail.indexOf('\n');
            tail = nl >= 0 ? tail.substring(nl + 1) : tail;
        }
        try (FileWriter w = new FileWriter(file, false)) {
            w.write(tail);
        } catch (Exception ignored) {
        }
    }

    public static synchronized String text() {
        StringBuilder sb = new StringBuilder();
        for (String s : LINES) sb.append(s).append('\n');
        return sb.toString();
    }

    public static synchronized void clear() {
        LINES.clear();
    }

    public static String path() {
        return file == null ? "(未创建)" : file.getAbsolutePath();
    }
}
