package com.yswb.locate;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

/** 设置持久化:服务器地址、小地图裁剪框、截屏授权、连续跟随参数 */
public class Prefs {
    private final SharedPreferences sp;

    public Prefs(Context c) {
        sp = c.getSharedPreferences("yswb", Context.MODE_PRIVATE);
    }

    public String server() {
        // Remove a trailing slash to avoid generating a double slash before API paths.
        String s = sp.getString("server", "").trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    public void setServer(String s) {
        String v = s == null ? "" : s.trim();
        while (v.endsWith("/")) v = v.substring(0, v.length() - 1);
        sp.edit().putString("server", v).apply();
    }

    /** 小地图裁剪框(屏幕像素):x0,y0,x1,y1 */
    public int[] crop() {
        return new int[]{
                sp.getInt("x0", -1), sp.getInt("y0", -1),
                sp.getInt("x1", -1), sp.getInt("y1", -1)};
    }

    public void setCrop(int x0, int y0, int x1, int y1) {
        sp.edit().putInt("x0", x0).putInt("y0", y0).putInt("x1", x1).putInt("y1", y1)
                .putBoolean("hasCrop", true).apply();
    }

    public boolean hasCrop() {
        return sp.getBoolean("hasCrop", false);
    }

    /** 按屏幕尺寸给一个默认裁剪框(小地图惯例在左上角,直径约屏高 0.27) */
    public void ensureCrop(int screenH) {
        if (hasCrop()) return;
        int size = (int) (screenH * 0.27);
        int m = (int) (screenH * 0.05);
        setCrop(m, m, m + size, m + size);
    }

    public int outSize() {
        return sp.getInt("out", 380);   // 与 PC 端标定时的小地图尺寸对齐
    }

    /** 坐标修正量(上传图像素,**绝对值**):玩家位置 = 框心 + 它。
     *  它表示"缓存坐标系 → 米哈游坐标系"那次线性拟合的区域起伏带来的系统误差。
     *
     *  ⚠ 它**只用在校正坐标计算里,绝不用来平移裁剪框**。以前是拿它去挪截图位置,
     *    等于把坐标误差转嫁到了截图内容上:偏移一旦超过屏幕,clamp 会把框钉在角上动不了,
     *    而"还差多少"帧帧相同又被继续累加 —— 越点越偏,上传图恒从 (0,0) 截。
     *    现在裁剪只认标定框,修正量是绝对值,不存在累加发散路径。 */
    public int[] correction() {
        return new int[]{sp.getInt("corrx", 0), sp.getInt("corry", 0)};
    }

    /** 覆盖存储(绝对值语义 —— 每帧量到的都是相对框心的总误差,不是增量) */
    public void setCorrection(int x, int y) {
        sp.edit().putInt("corrx", x).putInt("corry", y).apply();
    }

    public void clearCorrection() {
        setCorrection(0, 0);
        // 顺手抹掉旧版那个"裁剪框平移量",免得它留在存储里让人以为是活的
        sp.edit().remove("offx").remove("offy").apply();
    }

    public String truth() {
        return sp.getString("truth", "");
    }

    public void setTruth(String s) {
        sp.edit().putString("truth", s).apply();
    }

    public void setOutSize(int v) {
        sp.edit().putInt("out", v).apply();
    }

    public int interval() {
        return sp.getInt("interval", 700);
    }

    public void setInterval(int v) {
        sp.edit().putInt("interval", v).apply();
    }

    /** 服务端截图模式(2026-09-28):游戏串流到手机、电脑那边既跑定位服务又开原神,
     *  截屏改由电脑截(用这里存的裁剪框,游戏分辨率一致时像素直接复用)。
     *  开着时安卓端不抓帧、不需要截屏授权,标定③照常在手机上标。 */
    public boolean srvCapture() {
        return sp.getBoolean("srvCapture", false);
    }

    public void setSrvCapture(boolean v) {
        sp.edit().putBoolean("srvCapture", v).apply();
    }

    /** 附近点位提示:定位成功后自动拉取 */
    public boolean nearbyOn() {
        return sp.getBoolean("nearbyOn", true);
    }

    public void setNearbyOn(boolean v) {
        sp.edit().putBoolean("nearbyOn", v).apply();
    }

    /** 提示半径(米;米哈游统一口径 1 单位 ≈ 1 米) */
    public int nearR() {
        return sp.getInt("nearR", 150);
    }

    public void setNearR(int v) {
        sp.edit().putInt("nearR", v).apply();
    }

    /** 面板位置(相对屏幕右上角;x 是离右边多远,y 是离顶多远)。-1 = 还没摆过 */
    public int[] panelPos() {
        return new int[]{sp.getInt("panelx", -1), sp.getInt("panely", -1)};
    }

    public void setPanelPos(int x, int y) {
        sp.edit().putInt("panelx", x).putInt("panely", y).apply();
    }

    /** 手机紧凑面板位置，以左上角为原点。 */
    public int[] phonePanelPos() {
        return new int[]{sp.getInt("phonePanelX", -1), sp.getInt("phonePanelY", -1)};
    }

    public void setPhonePanelPos(int x, int y) {
        sp.edit().putInt("phonePanelX", x).putInt("phonePanelY", y).apply();
    }

    public int[] phoneRegionPos(String region, int x, int y) {
        return new int[]{sp.getInt(region + "X", x), sp.getInt(region + "Y", y)};
    }

    public int phoneRadarRadius() {
        return sp.getInt("phoneRadarRadius", 75);
    }

    public void setPhoneRadarRadius(int radius) {
        sp.edit().putInt("phoneRadarRadius", radius).apply();
    }

    public int phoneRadarSize() {
        return sp.getInt("phoneRadarSizeDp", 56);
    }

    public void savePhoneLayout(int[] x, int[] y, int radarSizeDp) {
        sp.edit().putInt("phonePanelX", x[0]).putInt("phonePanelY", y[0])
                .putInt("phoneRadarX", x[1]).putInt("phoneRadarY", y[1])
                .putInt("phoneTargetX", x[2]).putInt("phoneTargetY", y[2])
                .putInt("phoneRadarSizeDp", radarSizeDp).apply();
    }

    public boolean dialogueSkipEnabled() {
        return sp.getBoolean("dialogueSkipEnabled", false);
    }

    public void setDialogueSkipEnabled(boolean enabled) {
        sp.edit().putBoolean("dialogueSkipEnabled", enabled).apply();
    }

    /** 面板整体不透明度(0.35 ~ 1.0)—— 调低一点,尽量别挡游戏画面 */
    public float panelAlpha() {
        return sp.getFloat("panelAlpha", 0.85f);
    }

    public void setPanelAlpha(float v) {
        sp.edit().putFloat("panelAlpha", Math.max(0.25f, Math.min(1f, v))).apply();
    }


    public void saveProjection(int code, Intent data) {
        sp.edit().putInt("pcode", code)
                .putString("pdata", data.toUri(Intent.URI_INTENT_SCHEME)).apply();
    }

    public int projectionCode() {
        return sp.getInt("pcode", -1);
    }

    public Intent projectionData() {
        String s = sp.getString("pdata", null);
        if (s == null) return null;
        try {
            return Intent.parseUri(s, Intent.URI_INTENT_SCHEME);
        } catch (Exception e) {
            return null;
        }
    }

    public boolean hasProjection() {
        return projectionCode() != -1 && projectionData() != null;
    }
}
