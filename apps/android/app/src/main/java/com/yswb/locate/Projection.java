package com.yswb.locate;

import android.content.Intent;

/**
 * 截屏授权令牌的持有者。
 *
 * 两个坑都记在这:
 *  1. MediaProjection 的授权 Intent 里带的是 Binder 令牌,toUri() 存进 SharedPreferences
 *     再 parseUri() 回来令牌就没了 —— 所以只能用进程内静态字段持有。
 *  2. 不能用 -1 当"未授权"的哨兵值: Activity.RESULT_OK 本身就是 -1,
 *     会导致"授权成功却判定为没授权"。所以额外用一个 has 标记。
 */
public class Projection {
    public static boolean has = false;
    public static int resultCode = 0;
    public static Intent data = null;
    public static String status = "(服务未启动)";

    public static void set(int code, Intent d) {
        resultCode = code;
        data = d;
        has = (d != null);
    }

    public static boolean ready() {
        return has && data != null;
    }

    public static void clear() {
        has = false;
        resultCode = 0;
        data = null;
    }

    public static void setStatus(String s) {
        status = s;
    }
}
