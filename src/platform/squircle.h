#pragma once

// Two tangent cubic segments per L4 quadrant. The join is exactly
// (2^-1/4, 2^-1/4). The fitted handles keep unit L4 error below 0.00017.
// (x,y) is the center, (u,v) the starting radius in clockwise screen order.
typedef struct { double x, y; } NativeCornerPoint;

static inline void nativeSquircleCorner(NativeCornerPoint out[7], double x, double y, double u, double v) {
    const double d = 0.8408964152537145, a = 0.38921, b = 0.16778;
    const double points[7][2] = {
        {1, 0}, {1, a}, {d+b, d-b}, {d, d}, {d-b, d+b}, {a, 1}, {0, 1}
    };
    for (int i = 0; i < 7; ++i) {
        out[i].x = x + u * points[i][0] - v * points[i][1];
        out[i].y = y + v * points[i][0] + u * points[i][1];
    }
}
