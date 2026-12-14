const std = @import("std");
const geometry = @import("geometry");

const ObjectId = u64;
const ImageId = u64;

pub const Color = struct {
    r: f32 = 0,
    g: f32 = 0,
    b: f32 = 0,
    a: f32 = 1,

    pub fn rgba(r: f32, g: f32, b: f32, a: f32) Color {
        return .{ .r = r, .g = g, .b = b, .a = a };
    }

    pub fn rgb8(r: u8, g: u8, b: u8) Color {
        return rgba8(r, g, b, 255);
    }

    pub fn rgba8(r: u8, g: u8, b: u8, a: u8) Color {
        return .{
            .r = @as(f32, @floatFromInt(r)) / 255.0,
            .g = @as(f32, @floatFromInt(g)) / 255.0,
            .b = @as(f32, @floatFromInt(b)) / 255.0,
            .a = @as(f32, @floatFromInt(a)) / 255.0,
        };
    }
};

pub const Affine = struct {
    a: f32 = 1,
    b: f32 = 0,
    c: f32 = 0,
    d: f32 = 1,
    tx: f32 = 0,
    ty: f32 = 0,

    pub fn identity() Affine {
        return .{};
    }

    pub fn translate(x: f32, y: f32) Affine {
        return .{ .tx = x, .ty = y };
    }

    pub fn scale(x: f32, y: f32) Affine {
        return .{ .a = x, .d = y };
    }

    pub fn multiply(self: Affine, other: Affine) Affine {
        return .{
            .a = self.a * other.a + self.c * other.b,
            .b = self.b * other.a + self.d * other.b,
            .c = self.a * other.c + self.c * other.d,
            .d = self.b * other.c + self.d * other.d,
            .tx = self.a * other.tx + self.c * other.ty + self.tx,
            .ty = self.b * other.tx + self.d * other.ty + self.ty,
        };
    }

    pub fn transformPoint(self: Affine, point: geometry.PointF) geometry.PointF {
        return .{
            .x = self.a * point.x + self.c * point.y + self.tx,
            .y = self.b * point.x + self.d * point.y + self.ty,
        };
    }

    pub fn transformRect(self: Affine, rect: geometry.RectF) geometry.RectF {
        const normalized = rect.normalized();
        return boundsFromPoints(&.{
            self.transformPoint(normalized.topLeft()),
            self.transformPoint(normalized.topRight()),
            self.transformPoint(normalized.bottomLeft()),
            self.transformPoint(normalized.bottomRight()),
        }) orelse geometry.RectF.zero();
    }

    pub fn inverse(self: Affine) ?Affine {
        const determinant = self.a * self.d - self.b * self.c;
        if (@abs(determinant) <= 0.000001) return null;
        const inv = 1 / determinant;
        return .{
            .a = self.d * inv,
            .b = -self.b * inv,
            .c = -self.c * inv,
            .d = self.a * inv,
            .tx = (self.c * self.ty - self.d * self.tx) * inv,
            .ty = (self.b * self.tx - self.a * self.ty) * inv,
        };
    }
};

pub const CornerShape = enum(u8) {
    circular,
    squircle,

    /// L4 has the same axis intercepts as L2, with fuller corners.
    pub fn norm(self: CornerShape, x: f32, y: f32) f32 {
        const xx = x * x;
        const yy = y * y;
        return switch (self) {
            .circular => @sqrt(xx + yy),
            .squircle => @sqrt(@sqrt(xx * xx + yy * yy)),
        };
    }
};

pub const Radius = struct {
    shape: CornerShape = .circular,
    top_left: f32 = 0,
    top_right: f32 = 0,
    bottom_right: f32 = 0,
    bottom_left: f32 = 0,

    pub fn hasCorners(self: Radius) bool {
        return @max(self.top_left, self.top_right, self.bottom_left, self.bottom_right) > 0;
    }

    pub fn all(value: f32) Radius {
        return .{
            .top_left = value,
            .top_right = value,
            .bottom_right = value,
            .bottom_left = value,
        };
    }
};

pub fn pointInRoundedRect(point: geometry.PointF, rect: geometry.RectF, radius: Radius) bool {
    const normalized = rect.normalized();
    if (!normalized.containsPoint(point)) return false;
    const max_radius = @min(normalized.width, normalized.height) * 0.5;
    const top_left = std.math.clamp(@max(0, radius.top_left), 0, max_radius);
    const top_right = std.math.clamp(@max(0, radius.top_right), 0, max_radius);
    const bottom_right = std.math.clamp(@max(0, radius.bottom_right), 0, max_radius);
    const bottom_left = std.math.clamp(@max(0, radius.bottom_left), 0, max_radius);

    if (point.x < normalized.x + top_left and point.y < normalized.y + top_left) {
        return pointInCorner(point, geometry.PointF.init(normalized.x + top_left, normalized.y + top_left), top_left, radius.shape);
    }
    if (point.x >= normalized.maxX() - top_right and point.y < normalized.y + top_right) {
        return pointInCorner(point, geometry.PointF.init(normalized.maxX() - top_right, normalized.y + top_right), top_right, radius.shape);
    }
    if (point.x >= normalized.maxX() - bottom_right and point.y >= normalized.maxY() - bottom_right) {
        return pointInCorner(point, geometry.PointF.init(normalized.maxX() - bottom_right, normalized.maxY() - bottom_right), bottom_right, radius.shape);
    }
    if (point.x < normalized.x + bottom_left and point.y >= normalized.maxY() - bottom_left) {
        return pointInCorner(point, geometry.PointF.init(normalized.x + bottom_left, normalized.maxY() - bottom_left), bottom_left, radius.shape);
    }
    return true;
}

fn pointInCorner(point: geometry.PointF, center: geometry.PointF, radius: f32, shape: CornerShape) bool {
    if (radius <= 0) return false;
    const dx = point.x - center.x;
    const dy = point.y - center.y;
    return if (shape == .squircle) shape.norm(dx, dy) <= radius else dx * dx + dy * dy <= radius * radius;
}

pub fn scaleRadius(radius: Radius, transform: Affine) Radius {
    const scale = transformScale(transform);
    return .{
        .shape = radius.shape,
        .top_left = radius.top_left * scale,
        .top_right = radius.top_right * scale,
        .bottom_right = radius.bottom_right * scale,
        .bottom_left = radius.bottom_left * scale,
    };
}

pub fn transformScale(transform: Affine) f32 {
    const x_scale = @sqrt(transform.a * transform.a + transform.b * transform.b);
    const y_scale = @sqrt(transform.c * transform.c + transform.d * transform.d);
    return @max(0.0001, @max(x_scale, y_scale));
}

pub const GradientStop = struct {
    offset: f32,
    color: Color,
};

pub const LinearGradient = struct {
    start: geometry.PointF,
    end: geometry.PointF,
    stops: []const GradientStop = &.{},
};

pub const Fill = union(enum) {
    color: Color,
    linear_gradient: LinearGradient,
};

pub const Stroke = struct {
    fill: Fill,
    width: f32 = 1,
};

pub const Clip = struct {
    id: ObjectId = 0,
    rect: geometry.RectF,
    radius: Radius = .{},
};

pub const FillRect = struct {
    id: ObjectId = 0,
    rect: geometry.RectF,
    fill: Fill,
};

pub const StrokeRect = struct {
    id: ObjectId = 0,
    rect: geometry.RectF,
    radius: Radius = .{},
    stroke: Stroke,
};

pub const FillRoundedRect = struct {
    id: ObjectId = 0,
    rect: geometry.RectF,
    radius: Radius,
    fill: Fill,
};

pub const Line = struct {
    id: ObjectId = 0,
    from: geometry.PointF,
    to: geometry.PointF,
    stroke: Stroke,
};

pub const PathVerb = enum {
    move_to,
    line_to,
    quad_to,
    cubic_to,
    close,
};

pub const PathElement = struct {
    verb: PathVerb,
    points: [3]geometry.PointF = [_]geometry.PointF{geometry.PointF.zero()} ** 3,
};

pub const FillPath = struct {
    id: ObjectId = 0,
    elements: []const PathElement = &.{},
    fill: Fill,
};

/// Stroke end-cap shape for open subpaths. `butt` ends the stroke
/// exactly at the endpoint (the SVG default and what the packet hosts
/// draw when no cap is specified); `round` extends it with a
/// half-stroke-width semicircle — the stroke-icon dialect and the house
/// spinner arc are authored for round caps. Closed subpaths have no
/// ends, so the cap never affects them.
pub const LineCap = enum {
    butt,
    round,
};

pub const StrokePath = struct {
    id: ObjectId = 0,
    elements: []const PathElement = &.{},
    stroke: Stroke,
    /// End-cap shape for the path's open subpaths. Lives on the command
    /// (not on `Stroke`) because caps are a property of path stroking:
    /// rect strokes are closed contours and `draw_line` keeps its
    /// historical semantics, so a cap field there would be ignored.
    cap: LineCap = .butt,
};

pub const ImageFit = enum {
    stretch,
    contain,
    cover,
};

/// The `contain` destination rect: the largest `source_width` x
/// `source_height`-proportioned rect that fits inside `dst`, centered —
/// the remainder is the caller's letterbox/pillarbox. Non-positive
/// source dimensions (an unloaded stream) answer the whole `dst`
/// unchanged, so callers never divide by zero on unknown geometry.
pub fn containDestinationRect(dst: geometry.RectF, source_width: f32, source_height: f32) geometry.RectF {
    const normalized = dst.normalized();
    if (normalized.isEmpty() or source_width <= 0 or source_height <= 0) return normalized;
    const source_aspect = source_width / source_height;
    const dst_aspect = normalized.width / normalized.height;
    var width = normalized.width;
    var height = normalized.height;
    if (dst_aspect > source_aspect) {
        width = height * source_aspect;
    } else {
        height = width / source_aspect;
    }
    return geometry.RectF.init(
        normalized.x + (normalized.width - width) * 0.5,
        normalized.y + (normalized.height - height) * 0.5,
        width,
        height,
    );
}

pub const ImageSampling = enum {
    nearest,
    linear,
};

pub const DrawImage = struct {
    id: ObjectId = 0,
    image_id: ImageId,
    src: ?geometry.RectF = null,
    dst: geometry.RectF,
    opacity: f32 = 1,
    fit: ImageFit = .stretch,
    sampling: ImageSampling = .linear,
    /// Rounded-corner mask in destination space: pixels outside the
    /// rounded `dst` rect are not drawn (the avatar circle clip). Zero —
    /// the default — keeps the plain rectangular draw. Carried on the
    /// draw itself because the render plan flattens clip stacks to
    /// rectangles, which would drop a rounded clip's corners.
    radius: Radius = .{},
};

pub const Shadow = struct {
    id: ObjectId = 0,
    rect: geometry.RectF,
    radius: Radius = .{},
    offset: geometry.OffsetF = .{},
    blur: f32 = 0,
    spread: f32 = 0,
    color: Color,
};

pub const Blur = struct {
    id: ObjectId = 0,
    rect: geometry.RectF,
    radius: f32 = 0,
};

pub fn strokeBounds(rect: geometry.RectF, width: f32) geometry.RectF {
    return rect.normalized().inflate(geometry.InsetsF.all(nonNegative(width) * 0.5));
}

pub fn shadowBounds(value: Shadow) geometry.RectF {
    const spread = nonNegative(@abs(value.spread));
    const blur_radius = nonNegative(value.blur);
    return value.rect
        .normalized()
        .translate(value.offset)
        .inflate(geometry.InsetsF.all(spread + blur_radius));
}

pub fn pathBounds(elements: []const PathElement) ?geometry.RectF {
    var has_point = false;
    var min_x: f32 = 0;
    var min_y: f32 = 0;
    var max_x: f32 = 0;
    var max_y: f32 = 0;
    for (elements) |element| {
        const point_count: usize = switch (element.verb) {
            .move_to, .line_to => 1,
            .quad_to => 2,
            .cubic_to => 3,
            .close => 0,
        };
        for (element.points[0..point_count]) |point| {
            if (!has_point) {
                has_point = true;
                min_x = point.x;
                min_y = point.y;
                max_x = point.x;
                max_y = point.y;
            } else {
                min_x = @min(min_x, point.x);
                min_y = @min(min_y, point.y);
                max_x = @max(max_x, point.x);
                max_y = @max(max_y, point.y);
            }
        }
    }
    if (!has_point) return null;
    return geometry.RectF.init(min_x, min_y, max_x - min_x, max_y - min_y);
}

fn boundsFromPoints(points: []const geometry.PointF) ?geometry.RectF {
    if (points.len == 0) return null;
    var min_x = points[0].x;
    var min_y = points[0].y;
    var max_x = points[0].x;
    var max_y = points[0].y;
    for (points[1..]) |point| {
        min_x = @min(min_x, point.x);
        min_y = @min(min_y, point.y);
        max_x = @max(max_x, point.x);
        max_y = @max(max_y, point.y);
    }
    return geometry.RectF.init(min_x, min_y, max_x - min_x, max_y - min_y);
}

fn nonNegative(value: f32) f32 {
    return @max(0, value);
}
