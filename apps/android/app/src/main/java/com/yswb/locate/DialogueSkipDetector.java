package com.yswb.locate;

import android.graphics.Point;
import android.media.Image;

import java.nio.ByteBuffer;

/** The two enabled conditions from the user's PYB110 dialogue scene. */
final class DialogueSkipDetector {
    static final int WIDTH = 2772;
    static final int HEIGHT = 1272;
    // Luminance samples every three pixels from the exported dialogue indicator.
    private static final int TEMPLATE_WIDTH = 39, TEMPLATE_HEIGHT = 21;
    private static final int[][] TEMPLATE = {
        {251, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255},
        {255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255},
        {255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255},
        {255, 245, 137, 186, 253, 251, 164, 142, 249, 255, 210, 122, 218},
        {255, 222, 99, 135, 244, 237, 121, 104, 235, 255, 164, 100, 183},
        {255, 249, 213, 232, 255, 255, 223, 214, 255, 255, 246, 201, 247},
        {255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255},
    };

    Point find(Image image) {
        if (image.getWidth() != WIDTH || image.getHeight() != HEIGHT) return null;
        Image.Plane plane = image.getPlanes()[0];
        if (plane.getPixelStride() != 4) return null;
        ByteBuffer pixels = plane.getBuffer();
        int stride = plane.getRowStride();

        int x = 1717, bestY = -1;
        int samples = TEMPLATE.length * TEMPLATE[0].length;
        int bestError = samples * 19;
        for (int y = 631; y + TEMPLATE_HEIGHT <= 869; y++) {
            int error = 0;
            for (int j = 0; j < TEMPLATE_HEIGHT && error < bestError; j += 3) {
                int offset = (y + j) * stride + x * 4;
                for (int i = 0; i < TEMPLATE_WIDTH; i += 3) {
                    int p = offset + i * 4;
                    int actual = luma(pixels.get(p) & 255, pixels.get(p + 1) & 255,
                            pixels.get(p + 2) & 255);
                    error += Math.abs(actual - TEMPLATE[j / 3][i / 3]);
                }
            }
            if (error < bestError) {
                bestError = error;
                bestY = y;
            }
        }
        if (bestY >= 0) return new Point(x + TEMPLATE_WIDTH / 2, bestY + TEMPLATE_HEIGHT / 2);

        // The two nearby yellow samples together are more specific than either one alone.
        if (matches(pixels, stride, 1385, 1202, 0xffffc000)
                && matches(pixels, stride, 1386, 1190, 0xffffbc00)) {
            return new Point(1385, 1202);
        }
        return null;
    }

    private static int luma(int r, int g, int b) {
        return (77 * r + 150 * g + 29 * b) >> 8;
    }

    private static boolean matches(ByteBuffer pixels, int stride, int x, int y, int rgb) {
        int offset = y * stride + x * 4;
        return Math.abs((pixels.get(offset) & 255) - ((rgb >> 16) & 255)) <= 10
                && Math.abs((pixels.get(offset + 1) & 255) - ((rgb >> 8) & 255)) <= 10
                && Math.abs((pixels.get(offset + 2) & 255) - (rgb & 255)) <= 10;
    }
}
