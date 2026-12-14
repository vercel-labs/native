const std = @import("std");
const geometry = @import("geometry");
const canvas = @import("root.zig");
const drawing_model = @import("drawing.zig");
const token_model = @import("tokens.zig");
const widget_model = @import("widgets.zig");
const event_model = @import("events.zig");
const equality_model = @import("equality.zig");
const widget_tree = @import("widget_tree.zig");
const widget_access = @import("widget_access.zig");
const portable = @import("widget_routing_policy.zig");

const Error = canvas.Error;
const ObjectId = canvas.ObjectId;
const Affine = drawing_model.Affine;
const DesignTokens = token_model.DesignTokens;
const Widget = widget_model.Widget;
const WidgetLayoutNode = event_model.WidgetLayoutNode;
const WidgetHit = event_model.WidgetHit;
const WidgetKind = widget_model.WidgetKind;
const WidgetPointerEvent = event_model.WidgetPointerEvent;
const WidgetKeyboardEvent = event_model.WidgetKeyboardEvent;
const WidgetFileDropEvent = event_model.WidgetFileDropEvent;
const WidgetDragEvent = event_model.WidgetDragEvent;
const WidgetEventPhase = event_model.WidgetEventPhase;
const WidgetEventRouteEntry = event_model.WidgetEventRouteEntry;
const WidgetEventRoute = event_model.WidgetEventRoute;
const WidgetKeyboardRoute = event_model.WidgetKeyboardRoute;
const WidgetFocusDirection = event_model.WidgetFocusDirection;
const WidgetFocusTarget = event_model.WidgetFocusTarget;
const affinesEqual = equality_model.affinesEqual;
const widgetIndexById = widget_tree.widgetIndexById;
const isWidgetHiddenInAncestors = widget_tree.isWidgetHiddenInAncestors;

const max_widget_depth: usize = 32;

/// Which widgets a hit test may land on: the interactive policy is the
/// engine's classic one (presses, washes, cursor, text selection); the
/// hover policy additionally sees hover-Msg listeners, and ONLY the
/// hover-containment resolution uses it — so binding hover never moves
/// a wash or steals a click, even from an overlapping sibling.
pub const HitTestPolicy = enum {
    interactive,
    hover_msgs,
    file_drop,

    fn admits(comptime self: HitTestPolicy, widget: Widget) bool {
        return switch (self) {
            .interactive => widget_access.isHitTarget(widget),
            .file_drop => widget_access.isDropTarget(widget),
            .hover_msgs => widget_access.isHoverMsgHitTarget(widget),
        };
    }
};

pub fn hitTestWidgetLayout(layout: anytype, point: geometry.PointF, tokens: DesignTokens) ?WidgetHit {
    return hitTestWidgetLayoutWithPolicy(layout, point, tokens, .interactive);
}

pub fn hitTestWidgetLayoutWithPolicy(layout: anytype, point: geometry.PointF, tokens: DesignTokens, comptime policy: HitTestPolicy) ?WidgetHit {
    const routing = if (policy == .file_drop or tokens.corner_shape == .squircle) null else tokens.widget_routing_policy orelse portable.owner(layout);
    if (routing) |owner| {
        const result = portable.query(layout, owner, if (policy == .interactive) 0 else 1, 0, null, null, point, tokens, 0, {});
        return hitFromPortableResult(layout, result.target);
    }
    // Window-level surfaces paint in the late z-pass — topmost — so they
    // hit-test FIRST, in reverse window-surface paint order.
    const surface_count = widget_tree.widgetLayoutWindowSurfaceCount(layout);
    var tested: usize = 0;
    var previous: ?widget_tree.WidgetPaintOrder = null;
    while (tested < surface_count) : (tested += 1) {
        const index = widget_tree.previousWidgetLayoutWindowSurface(layout, tokens, previous) orelse break;
        previous = widget_tree.widgetLayoutWindowSurfaceOrder(layout, index, tokens);
        if (isWidgetHiddenInAncestors(layout, index)) continue;
        if (widget_tree.isWidgetConcealedByDisclosure(layout, index)) continue;
        if (hitTestWidgetLayoutNode(layout, index, point, tokens, policy)) |hit| return hit;
    }
    return hitTestWidgetLayoutChildren(layout, null, point, tokens, policy);
}

fn hitTestWidgetLayoutChildren(layout: anytype, parent_index: ?usize, point: geometry.PointF, tokens: DesignTokens, comptime policy: HitTestPolicy) ?WidgetHit {
    const child_count = widget_tree.widgetLayoutDirectChildCount(layout, parent_index);
    var tested: usize = 0;
    var previous: ?widget_tree.WidgetPaintOrder = null;
    while (tested < child_count) : (tested += 1) {
        const child_index = widget_tree.previousWidgetLayoutPaintChild(layout, parent_index, tokens, previous) orelse return null;
        // Window-level surfaces live in the hoisted pre-pass above, never
        // at their tree position.
        if (!widget_tree.widgetEscapesAncestorClips(layout.nodes[child_index].widget)) {
            if (hitTestWidgetLayoutNode(layout, child_index, point, tokens, policy)) |hit| return hit;
        }
        previous = .{ .layer = widget_tree.widgetPaintLayer(layout.nodes[child_index].widget, tokens), .index = child_index };
    }
    return null;
}

fn hitTestWidgetLayoutNode(layout: anytype, node_index: usize, point: geometry.PointF, tokens: DesignTokens, comptime policy: HitTestPolicy) ?WidgetHit {
    if (node_index >= layout.nodes.len) return null;
    const node = layout.nodes[node_index];
    if (node.widget.semantics.hidden) return null;

    const local_point = widgetLocalHitPoint(node.widget, point) orelse return null;
    const inside = node.frame.normalized().containsPoint(local_point) and
        (tokens.corner_shape == .circular or insideCorner(layout, node_index, local_point, tokens));
    if (widget_tree.widgetClipsContent(node.widget) and !inside) return null;
    // Concealed disclosure content is inert: a closed — or still
    // revealing — accordion hit-tests as ONE leaf (its trigger band),
    // so a press inside a partially revealed region cannot reach
    // content the reveal has not finished delivering, and the full-size
    // content a closed item keeps laid out below its header never
    // shadows the widgets that actually occupy that space.
    const content_interactive = !widget_tree.widgetKindDisclosureAnimated(node.widget.kind) or widget_tree.disclosureSettledOpen(layout, node_index);
    if (content_interactive) {
        if (hitTestWidgetLayoutChildren(layout, node_index, local_point, tokens, policy)) |hit| {
            // A decorative child can delegate its press back to this widget.
            // Independent controls in unclipped content still own their hits.
            if (policy == .interactive and tokens.corner_shape == .squircle and !inside and
                node.frame.normalized().containsPoint(local_point) and widget_access.widgetClaimsPress(node.widget) and
                widgetPressTargetIndexFromNode(layout, hit.index) == node_index) return null;
            return hit;
        }
    }

    if (!policy.admits(node.widget)) return null;
    if (!inside) return null;
    return widgetHitFromNode(node, node_index);
}

fn insideCorner(layout: anytype, index: usize, point: geometry.PointF, tokens: DesignTokens) bool {
    const render = @import("widget_render.zig");
    const node = layout.nodes[index];
    var widget = node.widget;
    widget.frame = node.frame;
    widget.group_segment = render.referencePaintWalkSegment(layout, index, tokens);
    const radius = render.widgetCornerRadius(widget, tokens);
    return drawing_model.pointInRoundedRect(point, node.frame, radius);
}

fn widgetLocalHitPoint(widget: Widget, point: geometry.PointF) ?geometry.PointF {
    const transform = widget_tree.widgetTransform(widget);
    if (affinesEqual(transform, Affine.identity())) return point;
    return if (transform.inverse()) |inverse| inverse.transformPoint(point) else null;
}

fn widgetHitFromNode(node: WidgetLayoutNode, index: usize) WidgetHit {
    return .{
        .id = node.widget.id,
        .kind = node.widget.kind,
        .bounds = node.frame,
        .depth = node.depth,
        .index = index,
        .state = node.widget.state,
        .role = node.widget.semantics.role,
    };
}

/// The widget a press that hit `hit` actually lands on: the deepest
/// widget on the hit path (the target itself, then its ancestors) that
/// claims presses (`widgetClaimsPress`). Plain text, icons, decorations,
/// and layout containers let the press fall through; interactive kinds,
/// editable text, scroll containers, overlay surfaces, and any widget
/// with a bound press/toggle/drag handler stop the walk. Returns null when
/// nothing on the path claims — the press dispatches to no one, exactly
/// like a click on dead space.
pub fn widgetPressTargetIndexFromNode(layout: anytype, node_index: usize) ?usize {
    if (portable.owner(layout)) |owner| return portable.query(layout, owner, 2, 0, node_index, null, .{}, .{}, 0, {}).target;
    var current: ?usize = node_index;
    while (current) |index| {
        if (index >= layout.nodes.len) return null;
        if (widget_access.widgetClaimsPress(layout.nodes[index].widget)) return index;
        current = layout.nodes[index].parent_index;
    }
    return null;
}

pub fn widgetPressTargetForHit(layout: anytype, hit: WidgetHit) ?WidgetHit {
    const index = widgetPressTargetIndexFromNode(layout, hit.index) orelse return null;
    return widgetHitFromNode(layout.nodes[index], index);
}

/// The widget a HOVER that hit `hit` visually belongs to: the same
/// target-then-ancestors walk as the press fall-through, so the hover
/// wash and the pointer cursor track exactly where a click would land.
/// A composite row is ONE interactive surface — a hit on plain text, an
/// icon, or a badge inside a list row attributes hover to the row, so
/// the wash never drops out over the row's own content. Links keep their
/// own hover (the pointer cursor is the link's affordance even inside a
/// pressable ancestor), and a hit with no claiming ancestor keeps itself
/// (static text keeps its selection affordance).
pub fn widgetHoverTargetForHit(layout: anytype, hit: WidgetHit) WidgetHit {
    if (portable.owner(layout)) |owner| {
        const facts: u8 = @as(u8, @intFromBool(hit.role == .link)) | (@as(u8, @intFromBool(hit.state.disabled)) << 1) | (@as(u8, @intFromBool(hit.kind == .data_cell)) << 2);
        const result = portable.query(layout, owner, 3, facts, hit.index, null, .{}, .{}, 0, {});
        return if (result.keep_hit) hit else hitFromPortableResult(layout, result.target) orelse hit;
    }
    if (hit.role == .link and !hit.state.disabled) return hit;
    const target = widgetPressTargetForHit(layout, hit) orelse hit;
    // A table row hovers as ONE unit: a hit that resolves to a cell (a
    // plain cell claims nothing, so the fall-through keeps the raw hit)
    // attributes hover to its `data_row`, the full-width row wash. A
    // cell with its own press handler still routes the CLICK to itself;
    // only the wash lifts to the row.
    if (target.kind == .data_cell) {
        if (widgetAncestorHitOfKind(layout, target.index, .data_row)) |row_hit| return row_hit;
    }
    return target;
}

/// The hover-Msg containment chain for a raw hit: every widget on the
/// hit path (the target itself, then its ancestors) whose bound
/// hover-enter/hover-leave handlers are live
/// (`widget_access.widgetListensForHoverMsgs`), written into `output`
/// OUTERMOST FIRST — the DOM's mouseenter order, so a diff against the
/// previously delivered chain fires enters outermost-first and leaves
/// innermost-first by construction. Nested listeners each track their
/// own containment: moving from a listening card onto a listening row
/// inside it keeps the card's entry (the pointer never left the card),
/// exactly like the browser pair this models. The chain is empty for
/// apps that bind no hover handlers, so unbound trees pay nothing.
pub fn widgetHoverMsgChainFromNode(layout: anytype, node_index: usize, output: []ObjectId) []const ObjectId {
    if (portable.owner(layout)) |owner| {
        const result = portable.query(layout, owner, 4, 0, node_index, null, .{}, .{}, output.len, {});
        for (0..result.len) |i| output[i] = layout.nodes[result.indices[i]].widget.id;
        return output[0..result.len];
    }
    var chain: [max_widget_depth]ObjectId = undefined;
    var chain_len: usize = 0;
    var current: ?usize = node_index;
    while (current) |index| {
        if (index >= layout.nodes.len) break;
        if (widget_access.widgetListensForHoverMsgs(layout.nodes[index].widget) and chain_len < chain.len) {
            chain[chain_len] = layout.nodes[index].widget.id;
            chain_len += 1;
        }
        current = layout.nodes[index].parent_index;
    }
    const len = @min(chain_len, output.len);
    // The walk collected innermost-first; deliver outermost-first.
    for (0..len) |index| {
        output[index] = chain[chain_len - 1 - index];
    }
    return output[0..len];
}

/// The nearest ancestor of `node_index` with the given kind, as a hit.
fn widgetAncestorHitOfKind(layout: anytype, node_index: usize, kind: WidgetKind) ?WidgetHit {
    var current: ?usize = if (node_index < layout.nodes.len) layout.nodes[node_index].parent_index else null;
    while (current) |index| {
        if (index >= layout.nodes.len) return null;
        if (layout.nodes[index].widget.kind == kind) return widgetHitFromNode(layout.nodes[index], index);
        current = layout.nodes[index].parent_index;
    }
    return null;
}

/// The window-drag region a press that hit `node_index` lands on, if
/// any: the same target-then-ancestors walk as the press fall-through,
/// but a press-CLAIMING widget encountered first wins the gesture for
/// itself (a button inside a drag header stays a button) and stops the
/// walk. A widget that both claims presses and marks `window_drag`
/// keeps its press — authored handlers outrank the drag surface.
pub fn widgetWindowDragTargetIndexFromNode(layout: anytype, node_index: usize) ?usize {
    if (portable.owner(layout)) |owner| return portable.query(layout, owner, 5, 0, node_index, null, .{}, .{}, 0, {}).target;
    var current: ?usize = node_index;
    while (current) |index| {
        if (index >= layout.nodes.len) return null;
        if (widget_access.widgetClaimsPress(layout.nodes[index].widget)) return null;
        if (widget_access.isWindowDragRegion(layout.nodes[index].widget)) return index;
        current = layout.nodes[index].parent_index;
    }
    return null;
}

fn isPointVisibleInWidgetAncestors(layout: anytype, node_index: usize, point: geometry.PointF) bool {
    var current: usize = node_index;
    while (true) {
        // A window-level surface escapes its ancestors' clip regions, so
        // the walk stops here.
        if (widget_tree.widgetEscapesAncestorClips(layout.nodes[current].widget)) return true;
        const parent_index = layout.nodes[current].parent_index orelse return true;
        if (parent_index >= layout.nodes.len) return true;
        const parent = layout.nodes[parent_index];
        if (widget_tree.widgetClipsContent(parent.widget) and !parent.frame.normalized().containsPoint(point)) return false;
        current = parent_index;
    }
}

fn isWidgetFrameVisibleInWidgetAncestors(layout: anytype, node_index: usize) bool {
    if (node_index >= layout.nodes.len) return false;
    const frame = layout.nodes[node_index].frame.normalized();
    if (frame.isEmpty()) return false;
    var current: usize = node_index;
    while (true) {
        // Window-level surfaces escape ancestor clips, keeping their focus
        // targets live outside the authored container's bounds.
        if (widget_tree.widgetEscapesAncestorClips(layout.nodes[current].widget)) return true;
        const parent_index = layout.nodes[current].parent_index orelse return true;
        if (parent_index >= layout.nodes.len) return true;
        const parent = layout.nodes[parent_index];
        if (widget_tree.widgetClipsContent(parent.widget) and geometry.RectF.intersection(frame, parent.frame.normalized()).isEmpty()) return false;
        current = parent_index;
    }
}

pub fn routeWidgetPointerEvent(layout: anytype, event: WidgetPointerEvent, tokens: DesignTokens, output: []WidgetEventRouteEntry) Error!WidgetEventRoute {
    const routing = if (tokens.corner_shape == .squircle) null else tokens.widget_routing_policy orelse portable.owner(layout);
    if (routing) |owner| {
        const phase: u8 = switch (event.phase) {
            .hover => 0,
            .down => 1,
            .move => 2,
            .up => 3,
            .cancel => 4,
            .wheel => 5,
        };
        const result = portable.query(layout, owner, 6, phase, null, event.captured_id, event.point, tokens, output.len, {});
        const entries = try result.copy(layout, output);
        return .{ .target = hitFromPortableResult(layout, result.target), .press_target = hitFromPortableResult(layout, result.press), .entries = entries };
    }
    const target = if (eventUsesPointerCapture(event)) blk: {
        break :blk capturedWidgetPointerTarget(layout, event) orelse return .{ .entries = output[0..0] };
    } else hitTestWidgetLayout(layout, event.point, tokens) orelse return .{ .entries = output[0..0] };
    const entries = try routeWidgetEventPath(layout, target.index, output);
    var press = widgetPressTargetForHit(layout, target);
    if (tokens.corner_shape == .squircle and event.phase == .up and event.captured_id != null and press != null) {
        // Capture delivers the release for cleanup. Only activate if the
        // visible hit still delegates to the same control.
        const hit = hitTestWidgetLayout(layout, event.point, tokens);
        const released = if (hit) |raw| widgetPressTargetForHit(layout, raw) else null;
        if (released == null or released.?.index != press.?.index) press = null;
    }
    return .{
        .target = target,
        .press_target = press,
        .entries = entries,
    };
}

fn eventUsesPointerCapture(event: WidgetPointerEvent) bool {
    if (event.captured_id == null) return false;
    return switch (event.phase) {
        .move, .up, .cancel => true,
        .hover, .down, .wheel => false,
    };
}

fn capturedWidgetPointerTarget(layout: anytype, event: WidgetPointerEvent) ?WidgetHit {
    const id = event.captured_id orelse return null;
    return switch (event.phase) {
        .move, .up, .cancel => widgetPointerTargetById(layout, id),
        .hover, .down, .wheel => null,
    };
}

fn widgetPointerTargetById(layout: anytype, id: ObjectId) ?WidgetHit {
    const index = widgetIndexById(layout, id) orelse return null;
    const node = layout.nodes[index];
    if (!widget_access.isHitTarget(node.widget)) return null;
    if (isWidgetHiddenInAncestors(layout, index)) return null;
    if (widget_tree.isWidgetConcealedByDisclosure(layout, index)) return null;
    if (!isWidgetFrameVisibleInWidgetAncestors(layout, index)) return null;
    return widgetHitFromNode(node, index);
}

pub fn routeWidgetKeyboardEvent(layout: anytype, event: WidgetKeyboardEvent, output: []WidgetEventRouteEntry, scroll_semantics_fn: anytype) Error!WidgetKeyboardRoute {
    if (portable.owner(layout)) |owner| {
        const result = portable.query(layout, owner, 7, 0, null, event.focused_id, .{}, .{}, output.len, scroll_semantics_fn);
        const entries = try result.copy(layout, output);
        return .{ .target = focusFromPortableResult(layout, result.target), .entries = entries };
    }
    const focused_id = event.focused_id orelse return .{ .entries = output[0..0] };
    const target_index = widgetIndexById(layout, focused_id) orelse return .{ .entries = output[0..0] };
    const target = focusTargetFromLayoutNode(layout, target_index, scroll_semantics_fn) orelse return .{ .entries = output[0..0] };
    const entries = try routeWidgetEventPath(layout, target.index, output);
    return .{ .target = target, .entries = entries };
}

pub fn routeWidgetFileDropEvent(layout: anytype, event: WidgetFileDropEvent, tokens: DesignTokens, output: []WidgetEventRouteEntry) Error!WidgetEventRoute {
    if (tokens.corner_shape == .squircle) {
        if (event.paths.len == 0) return .{ .entries = output[0..0] };
        const target = hitTestWidgetLayoutWithPolicy(layout, event.point, tokens, .file_drop) orelse return .{ .entries = output[0..0] };
        return .{ .target = target, .entries = try routeWidgetEventPath(layout, target.index, output) };
    }
    if (portable.owner(layout)) |owner| {
        const result = portable.query(layout, owner, 8, @intFromBool(event.paths.len != 0), null, null, event.point, .{}, output.len, {});
        const entries = try result.copy(layout, output);
        return .{ .target = hitFromPortableResult(layout, result.target), .entries = entries };
    }
    if (event.paths.len == 0) return .{ .entries = output[0..0] };
    const target_index = widgetDropTargetIndexAtPoint(layout, event.point) orelse return .{ .entries = output[0..0] };
    const entries = try routeWidgetEventPath(layout, target_index, output);
    return .{ .target = widgetHitFromNode(layout.nodes[target_index], target_index), .entries = entries };
}

pub fn routeWidgetDragEvent(layout: anytype, event: WidgetDragEvent, output: []WidgetEventRouteEntry) Error!WidgetEventRoute {
    if (portable.owner(layout)) |owner| {
        const result = portable.query(layout, owner, 9, 0, null, event.source_id, .{}, .{}, output.len, {});
        const entries = try result.copy(layout, output);
        return .{ .target = hitFromPortableResult(layout, result.target), .entries = entries };
    }
    const target_index = widgetDragSourceIndex(layout, event.source_id) orelse return .{ .entries = output[0..0] };
    const entries = try routeWidgetEventPath(layout, target_index, output);
    return .{ .target = widgetHitFromNode(layout.nodes[target_index], target_index), .entries = entries };
}

fn widgetDropTargetIndexAtPoint(layout: anytype, point: geometry.PointF) ?usize {
    var index = layout.nodes.len;
    while (index > 0) {
        index -= 1;
        const node = layout.nodes[index];
        if (!widget_access.isDropTarget(node.widget)) continue;
        if (isWidgetHiddenInAncestors(layout, index)) continue;
        if (widget_tree.isWidgetConcealedByDisclosure(layout, index)) continue;
        if (!node.frame.normalized().containsPoint(point)) continue;
        if (!isPointVisibleInWidgetAncestors(layout, index, point)) continue;
        return index;
    }
    return null;
}

fn widgetDragSourceIndex(layout: anytype, id: ObjectId) ?usize {
    if (id == 0) return null;
    var current = widgetIndexById(layout, id);
    while (current) |index| {
        const node = layout.nodes[index];
        if (widget_access.isDragSource(node.widget)) {
            if (isWidgetHiddenInAncestors(layout, index)) return null;
            if (widget_tree.isWidgetConcealedByDisclosure(layout, index)) return null;
            if (!isWidgetFrameVisibleInWidgetAncestors(layout, index)) return null;
            return index;
        }
        current = node.parent_index;
    }
    return null;
}

fn routeWidgetEventPath(layout: anytype, target_index: usize, output: []WidgetEventRouteEntry) Error![]const WidgetEventRouteEntry {
    var path: [max_widget_depth]usize = undefined;
    var path_len: usize = 0;
    var current: ?usize = target_index;
    while (current) |node_index| {
        if (path_len >= path.len) return error.WidgetDepthExceeded;
        path[path_len] = node_index;
        path_len += 1;
        current = layout.nodes[node_index].parent_index;
    }

    var len: usize = 0;
    var capture_index = path_len;
    while (capture_index > 1) {
        capture_index -= 1;
        try appendWidgetEventRouteEntry(output, &len, .capture, layout.nodes[path[capture_index]], path[capture_index]);
    }
    try appendWidgetEventRouteEntry(output, &len, .target, layout.nodes[target_index], target_index);

    var bubble_index: usize = 1;
    while (bubble_index < path_len) : (bubble_index += 1) {
        try appendWidgetEventRouteEntry(output, &len, .bubble, layout.nodes[path[bubble_index]], path[bubble_index]);
    }

    return output[0..len];
}

fn appendWidgetEventRouteEntry(
    output: []WidgetEventRouteEntry,
    len: *usize,
    phase: WidgetEventPhase,
    node: WidgetLayoutNode,
    node_index: usize,
) Error!void {
    if (len.* >= output.len) return error.WidgetEventRouteListFull;
    output[len.*] = .{
        .phase = phase,
        .node_index = node_index,
        .id = node.widget.id,
        .kind = node.widget.kind,
        .bounds = node.frame,
    };
    len.* += 1;
}

pub fn focusWidgetTarget(layout: anytype, current_id: ?ObjectId, direction: WidgetFocusDirection, scroll_semantics_fn: anytype) ?WidgetFocusTarget {
    if (portable.owner(layout)) |owner| {
        const param: u8 = switch (direction) {
            .forward => 0,
            .backward => 1,
            .left => 2,
            .right => 3,
            .up => 4,
            .down => 5,
        };
        return focusFromPortableResult(layout, portable.query(layout, owner, 10, param, null, current_id, .{}, .{}, 0, scroll_semantics_fn).target);
    }
    if (layout.nodes.len == 0) return null;
    const current_index = if (current_id) |id| widgetIndexById(layout, id) else null;
    return switch (direction) {
        .forward => focusForward(layout, current_index, scroll_semantics_fn),
        .backward => focusBackward(layout, current_index, scroll_semantics_fn),
        .left, .right, .up, .down => if (current_index) |index| focusSpatial(layout, index, direction, scroll_semantics_fn) else null,
    };
}

pub fn focusWidgetTargetById(layout: anytype, id: ObjectId, scroll_semantics_fn: anytype) ?WidgetFocusTarget {
    if (portable.owner(layout)) |owner| return focusFromPortableResult(layout, portable.query(layout, owner, 11, 0, null, id, .{}, .{}, 0, scroll_semantics_fn).target);
    const index = widgetIndexById(layout, id) orelse return null;
    return focusWidgetTargetAtIndex(layout, index, scroll_semantics_fn);
}

/// Exact visible-focus capability for a retained index, without an ID scan.
pub fn focusWidgetTargetAtIndex(layout: anytype, index: usize, scroll_semantics_fn: anytype) ?WidgetFocusTarget {
    if (portable.owner(layout)) |owner| return focusFromPortableResult(layout, portable.query(layout, owner, 12, 0, index, null, .{}, .{}, 0, scroll_semantics_fn).target);
    if (index >= layout.nodes.len) return null;
    return focusTargetFromLayoutNode(layout, index, scroll_semantics_fn);
}

/// Resolve every ordinary focus gate except ancestor geometry. Runtime
/// reveal paths use this to name a clipped target before scrolling it, while
/// keeping the exact same hidden, disclosure, disabled, and scroll-semantic
/// eligibility as `focusWidgetTargetById`.
pub fn logicalFocusWidgetTargetAtIndex(layout: anytype, index: usize, scroll_semantics_fn: anytype) ?WidgetFocusTarget {
    if (portable.owner(layout)) |owner| return focusFromPortableResult(layout, portable.query(layout, owner, 13, 0, index, null, .{}, .{}, 0, scroll_semantics_fn).target);
    if (index >= layout.nodes.len) return null;
    if (isWidgetHiddenInAncestors(layout, index)) return null;
    if (widget_tree.isWidgetConcealedByDisclosure(layout, index)) return null;
    const node = layout.nodes[index];
    if (node.widget.id == 0) return null;
    if (!widget_access.isFocusable(node.widget) and (node.widget.state.disabled or !scroll_semantics_fn(layout, index).scrollable)) return null;
    return .{
        .id = node.widget.id,
        .kind = node.widget.kind,
        .bounds = node.frame,
        .index = index,
        .state = node.widget.state,
    };
}

fn focusForward(layout: anytype, current_index: ?usize, scroll_semantics_fn: anytype) ?WidgetFocusTarget {
    var index: usize = if (current_index) |value| value + 1 else 0;
    while (index < layout.nodes.len) : (index += 1) {
        if (focusTargetFromLayoutNode(layout, index, scroll_semantics_fn)) |target| return target;
    }
    index = 0;
    const stop = current_index orelse layout.nodes.len;
    while (index < stop and index < layout.nodes.len) : (index += 1) {
        if (focusTargetFromLayoutNode(layout, index, scroll_semantics_fn)) |target| return target;
    }
    return null;
}

fn focusBackward(layout: anytype, current_index: ?usize, scroll_semantics_fn: anytype) ?WidgetFocusTarget {
    var index = current_index orelse layout.nodes.len;
    while (index > 0) {
        index -= 1;
        if (focusTargetFromLayoutNode(layout, index, scroll_semantics_fn)) |target| return target;
    }
    index = layout.nodes.len;
    const stop = if (current_index) |value| value + 1 else 0;
    while (index > stop) {
        index -= 1;
        if (focusTargetFromLayoutNode(layout, index, scroll_semantics_fn)) |target| return target;
    }
    return null;
}

fn focusSpatial(layout: anytype, current_index: usize, direction: WidgetFocusDirection, scroll_semantics_fn: anytype) ?WidgetFocusTarget {
    const current = focusTargetFromLayoutNode(layout, current_index, scroll_semantics_fn) orelse return null;
    const current_bounds = current.bounds.normalized();
    const current_center = current_bounds.center();
    var best: ?WidgetFocusTarget = null;
    var best_score = std.math.inf(f32);

    for (layout.nodes, 0..) |_, index| {
        if (index == current_index) continue;
        const target = focusTargetFromLayoutNode(layout, index, scroll_semantics_fn) orelse continue;
        const target_bounds = target.bounds.normalized();
        const target_center = target_bounds.center();
        if (!spatialFocusCandidate(current_center, target_bounds, direction)) continue;

        const score = spatialFocusScore(current_bounds, target_bounds, current_center, target_center, direction);
        if (score < best_score or (score == best_score and (best == null or target.index < best.?.index))) {
            best = target;
            best_score = score;
        }
    }

    return best;
}

fn focusTargetFromLayoutNode(layout: anytype, index: usize, scroll_semantics_fn: anytype) ?WidgetFocusTarget {
    const target = logicalFocusWidgetTargetAtIndex(layout, index, scroll_semantics_fn) orelse return null;
    if (!isWidgetFrameVisibleInWidgetAncestors(layout, index)) return null;
    return target;
}

fn spatialFocusCandidate(
    current_center: geometry.PointF,
    target_bounds: geometry.RectF,
    direction: WidgetFocusDirection,
) bool {
    return switch (direction) {
        .left => target_bounds.maxX() <= current_center.x,
        .right => target_bounds.x >= current_center.x,
        .up => target_bounds.maxY() <= current_center.y,
        .down => target_bounds.y >= current_center.y,
        .forward, .backward => false,
    };
}

fn spatialFocusScore(current_bounds: geometry.RectF, target_bounds: geometry.RectF, current_center: geometry.PointF, target_center: geometry.PointF, direction: WidgetFocusDirection) f32 {
    const dx = @abs(target_center.x - current_center.x);
    const dy = @abs(target_center.y - current_center.y);
    const gap_x = rectGapX(current_bounds, target_bounds);
    const gap_y = rectGapY(current_bounds, target_bounds);
    return switch (direction) {
        .left, .right => dx * 4096 + gap_y * 4096 + dy,
        .up, .down => dy * 4096 + gap_x * 4096 + dx,
        .forward, .backward => std.math.inf(f32),
    };
}

fn rectGapX(a: geometry.RectF, b: geometry.RectF) f32 {
    if (rectsOverlapX(a, b)) return 0;
    if (b.x >= a.maxX()) return b.x - a.maxX();
    return a.x - b.maxX();
}

fn rectGapY(a: geometry.RectF, b: geometry.RectF) f32 {
    if (rectsOverlapY(a, b)) return 0;
    if (b.y >= a.maxY()) return b.y - a.maxY();
    return a.y - b.maxY();
}

fn rectsOverlapX(a: geometry.RectF, b: geometry.RectF) bool {
    return @min(a.maxX(), b.maxX()) > @max(a.x, b.x);
}

fn rectsOverlapY(a: geometry.RectF, b: geometry.RectF) bool {
    return @min(a.maxY(), b.maxY()) > @max(a.y, b.y);
}

fn hitFromPortableResult(layout: anytype, result: ?usize) ?WidgetHit {
    const index = result orelse return null;
    return widgetHitFromNode(layout.nodes[index], index);
}
fn focusFromPortableResult(layout: anytype, result: ?usize) ?WidgetFocusTarget {
    const index = result orelse return null;
    const node = layout.nodes[index];
    return .{ .id = node.widget.id, .kind = node.widget.kind, .bounds = node.frame, .index = index, .state = node.widget.state };
}
