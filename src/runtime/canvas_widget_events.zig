const host_regions = @import("host_input_regions_policy.zig");
const input_composition = @import("input_composition_policy.zig");
const drag_policy = @import("canvas_drag_policy.zig");
const keyboard_focus = @import("canvas_keyboard_focus_policy.zig");
const std = @import("std");
const geometry = @import("geometry");
const canvas = @import("canvas");
const platform = @import("../platform/root.zig");
const validation = @import("validation.zig");
const runtime_api = @import("api.zig");
const canvas_frame_helpers = @import("canvas_frame.zig");
const canvas_limits = @import("canvas_limits.zig");
const runtime_canvas_widget_display = @import("canvas_widget_display.zig");
const canvas_widget_runtime = @import("canvas_widget_runtime.zig");
const runtime_view = @import("view.zig");
const widget_bridge = @import("widget_bridge.zig");

const canvasRenderAnimationStartNsForView = runtime_view.canvasRenderAnimationStartNsForView;

const GpuSurfaceInputEvent = runtime_api.GpuSurfaceInputEvent;
const CanvasWidgetPointerEvent = runtime_api.CanvasWidgetPointerEvent;
const CanvasWidgetKeyboardEvent = runtime_api.CanvasWidgetKeyboardEvent;
const CanvasWidgetFileDropEvent = runtime_api.CanvasWidgetFileDropEvent;
const CanvasWidgetDragEvent = runtime_api.CanvasWidgetDragEvent;

const platformCursorFromCanvas = widget_bridge.platformCursorFromCanvas;
const canvasWidgetPointerEventFromGpuInput = canvas_frame_helpers.canvasWidgetPointerEventFromGpuInput;
const canvasWidgetKeyboardEventFromGpuInput = canvas_frame_helpers.canvasWidgetKeyboardEventFromGpuInput;
const canvasWidgetTextInputEventFromGpuInput = canvas_frame_helpers.canvasWidgetTextInputEventFromGpuInput;
const canvasWidgetEscapeKey = canvas_frame_helpers.canvasWidgetEscapeKey;
const canvasWidgetKeyboardModifiers = canvas_frame_helpers.canvasWidgetKeyboardModifiers;
const canvasWidgetInteractionTargetExists = canvas_widget_runtime.canvasWidgetInteractionTargetExists;
const canvasWidgetCommandable = canvas_widget_runtime.canvasWidgetCommandable;
const canvasWidgetCommandFiresOnPointerDown = canvas_widget_runtime.canvasWidgetCommandFiresOnPointerDown;

/// Multi-click chain window: a primary pointer-down within this many
/// nanoseconds of the previous one (and within the slop below) raises
/// the click count instead of starting over. 500 ms is the common
/// platform default double-click speed; the runtime derives the count
/// itself instead of threading a host click count because (a) the
/// derivation runs identically on every platform including the null
/// platform tests, and (b) it reads only fields the session journal
/// already records (timestamp, point, button), so replay reproduces
/// the exact same gesture without a journal format change. The
/// tradeoff — the user's system double-click speed setting is not
/// consulted — is accepted and pinned here.
const canvas_widget_multi_click_interval_ns: u64 = 500 * std.time.ns_per_ms;

/// Movement slop per axis (canvas points) between chained clicks: a
/// hand tremor keeps the chain, a click somewhere else breaks it.
const canvas_widget_multi_click_slop: f32 = 4.0;

/// Movement per axis (canvas points) that promotes a pressed draggable
/// candidate into a live drag. Below this threshold pointer motion remains
/// observable to the low-level drag channel, but it owns no floating preview,
/// terminal phase, or landing animation — the release is still a click.
pub const canvas_widget_drag_slop: f32 = 6.0;

pub fn canvasWidgetDragCrossedSlop(delta: geometry.OffsetF) bool {
    return @abs(delta.dx) >= canvas_widget_drag_slop or @abs(delta.dy) >= canvas_widget_drag_slop;
}

pub fn RuntimeCanvasWidgetEvents(comptime Runtime: type) type {
    return struct {
        fn normalizedInput(self: *const Runtime, input: GpuSurfaceInputEvent) ?input_composition.Program {
            const index = runtimeFindViewIndex(self, input.window_id, input.label) orelse return null;
            return input_composition.plan(self.views[index].canvas_widget_surface_scope_policy, .normalize, input, .{});
        }
        pub fn routeCanvasWidgetPointerInput(self: *const Runtime, input_event: GpuSurfaceInputEvent, output: []canvas.WidgetEventRouteEntry) anyerror!?CanvasWidgetPointerEvent {
            try validateRuntimeViewParent(self, input_event.window_id);
            try @import("shell_admission_policy.zig").label(self.shell_admission_policy, 0, input_event.label);
            var pointer = (if (normalizedInput(self, input_event)) |program| input_composition.pointerEvent(program, input_event) else canvasWidgetPointerEventFromGpuInput(input_event)) orelse return null;
            const index = runtimeFindViewIndex(self, input_event.window_id, input_event.label) orelse return error.ViewNotFound;
            if (self.views[index].kind != .gpu_surface) return error.InvalidViewOptions;
            switch (pointer.phase) {
                .move, .up, .cancel => {
                    if (self.views[index].canvas_widget_pressed_id != 0) {
                        pointer.captured_id = self.views[index].canvas_widget_pressed_id;
                    }
                },
                .hover, .down, .wheel => {},
            }

            const route = try self.views[index].widgetLayoutTree().routePointerEventWithTokens(pointer, self.views[index].widget_tokens, output);
            return .{
                .window_id = input_event.window_id,
                .view_label = self.views[index].label,
                .pointer = pointer,
                .target = route.target,
                .press_target = canvasWidgetPressTargetForRoute(self, index, pointer, route),
                .route = route.entries,
            };
        }

        /// The press target a routed pointer event dispatches to, with the
        /// press-vs-drag disambiguation applied: a release that ends a
        /// static-text or terminal selection drag is a selection
        /// gesture, not a click, so it presses no one (the selection it
        /// made stays live for copy). A plain click collapses the
        /// selection on `.down`, so it reaches `.up` collapsed and the
        /// press lands normally.
        pub fn canvasWidgetPressTargetForRoute(
            self: *const Runtime,
            view_index: usize,
            pointer: canvas.WidgetPointerEvent,
            route: canvas.WidgetEventRoute,
        ) ?canvas.WidgetHit {
            const view = &self.views[view_index];
            if (view.canvas_widget_surface_scope_policy) |policy| {
                var facts: u8 = @intFromBool(route.press_target != null);
                var kind: u16 = 0;
                if (route.target) |raw| {
                    kind = canvas.widgetKindCode(raw.kind);
                    facts |= 2 | (@as(u8, @intFromBool(view.canvas_widget_selected_text_id == raw.id)) << 2) |
                        (@as(u8, @intFromBool(view.canvas_widget_selected_text_group_id != 0)) << 3) |
                        (@as(u8, @intFromBool(view.canvas_widget_selected_text_group_anchor != view.canvas_widget_selected_text_group_focus)) << 4);
                    // Resolve only the storage capability described by the raw hit.
                    if (raw.kind == .text or raw.kind == .terminal) {
                        if (view.widgetLayoutTree().findById(raw.id)) |node| {
                            if (raw.kind == .text) {
                                if (node.widget.text_selection) |selection| {
                                    facts |= @as(u8, @intFromBool(!selection.isCollapsed(node.widget.text.len))) << 5;
                                }
                            } else if (node.widget.terminal.grid) |grid| {
                                facts |= @as(u8, @intFromBool(grid.selection_active)) << 6;
                            }
                        }
                    }
                }
                var request = [5]u8{ 32, @intFromEnum(pointer.phase), facts, 0, 0 };
                std.mem.writeInt(u16, request[3..5], kind, .little);
                var result: [1]u8 = undefined;
                if (policy(&request, &result) != result.len or result[0] > 1) @panic("invalid compiled selection press result");
                return if (result[0] != 0) route.press_target else null;
            }
            const press_target = route.press_target orelse return null;
            if (pointer.phase != .up) return press_target;
            const raw = route.target orelse return press_target;
            if (raw.kind == .terminal) {
                const node = self.views[view_index].widgetLayoutTree().findById(raw.id) orelse return press_target;
                const grid = node.widget.terminal.grid orelse return press_target;
                if (grid.selection_active) return null;
                return press_target;
            }
            if (raw.kind != .text) return press_target;
            if (self.views[view_index].canvas_widget_selected_text_id != raw.id) return press_target;
            if (self.views[view_index].canvas_widget_selected_text_group_id != 0 and
                self.views[view_index].canvas_widget_selected_text_group_anchor !=
                    self.views[view_index].canvas_widget_selected_text_group_focus)
            {
                return null;
            }
            const node = self.views[view_index].widgetLayoutTree().findById(raw.id) orelse return press_target;
            const selection = node.widget.text_selection orelse return press_target;
            if (selection.isCollapsed(node.widget.text.len)) return press_target;
            return null;
        }

        /// A primary pointer-down whose hit path resolves to a
        /// window-drag region (`window-drag="true"` / `.window_drag`)
        /// hands the gesture to the platform WINDOW instead of the
        /// widget pipeline: the window moves once the pointer actually
        /// moves (a plain click moves nothing) and the platform applies
        /// its double-click titlebar convention (macOS: zoom). The walk
        /// mirrors the press fall-through, so a press-claiming widget
        /// inside the region — a button in a drag header — keeps its
        /// press and this returns false. Returns true when the down was
        /// consumed; the caller then skips widget press/text/focus/
        /// command dispatch for it so no widget is left pressed while
        /// the OS owns the pointer. Platforms without the channel
        /// (`error.UnsupportedService`) degrade to dead space.
        pub fn startCanvasWidgetWindowDragFromPointer(
            self: *Runtime,
            input_event: GpuSurfaceInputEvent,
            pointer_event: CanvasWidgetPointerEvent,
        ) anyerror!bool {
            if (pointer_event.pointer.phase != .down or input_event.button != 0) return false;
            const target = pointer_event.target orelse return false;
            const index = runtimeFindViewIndex(self, pointer_event.window_id, pointer_event.view_label) orelse return false;
            if (self.views[index].kind != .gpu_surface) return false;
            const layout = self.views[index].widgetLayoutTree();
            if (canvas.widgetWindowDragTargetIndexFromNode(layout, target.index) == null) return false;
            self.options.platform.services.startWindowDrag(pointer_event.window_id) catch |err| switch (err) {
                error.UnsupportedService => return false,
                else => return err,
            };
            return true;
        }

        /// Resolve the view's stored (raw) pressed widget id through the
        /// press fall-through walk, so control activation compares the
        /// same resolved ids the press target carries.
        fn canvasWidgetResolvedPressedId(self: *const Runtime, view_index: usize, pressed_id: canvas.ObjectId) canvas.ObjectId {
            if (pressed_id == 0) return 0;
            const layout = self.views[view_index].widgetLayoutTree();
            for (layout.nodes, 0..) |node, node_index| {
                if (node.widget.id != pressed_id) continue;
                const press_index = canvas.widgetPressTargetIndexFromNode(layout, node_index) orelse return 0;
                return layout.nodes[press_index].widget.id;
            }
            return 0;
        }

        pub fn routeCanvasWidgetKeyboardInput(self: *const Runtime, input_event: GpuSurfaceInputEvent, output: []canvas.WidgetEventRouteEntry) anyerror!?CanvasWidgetKeyboardEvent {
            try validateRuntimeViewParent(self, input_event.window_id);
            try @import("shell_admission_policy.zig").label(self.shell_admission_policy, 0, input_event.label);
            const index = runtimeFindViewIndex(self, input_event.window_id, input_event.label) orelse return error.ViewNotFound;
            if (self.views[index].kind != .gpu_surface) return error.InvalidViewOptions;
            if (!self.views[index].focused) return null;
            const focused_id = self.views[index].canvas_widget_focused_id;
            if (focused_id == 0) return null;
            // FRAMEWORK BEHAVIOR CHANGE (deliberate, scoped): a QUIETLY
            // focused plain list row routes no keyboard input — keys
            // reach the app as target-less events, exactly as if nothing
            // were focused. Quiet focus is the pointer/programmatic
            // contract (no ring); on a list row it is bookkeeping, not a
            // keyboard cursor, and letting it claim keys made a stale
            // clicked row swallow the arrows/Enter an app-level
            // selection model owns. The Tab-established ring register
            // (focus_visible) keeps today's behavior in full: activation
            // keys select, arrows walk rows. Tree rows (role treeitem)
            // are exempt — their roving-focus keymap is the feature.
            if (canvasWidgetQuietListRowFocus(self, index, focused_id)) return null;
            const keyboard = (if (normalizedInput(self, input_event)) |program| input_composition.keyboardEvent(program, input_event, focused_id, false) else canvasWidgetKeyboardEventFromGpuInput(input_event, focused_id)) orelse return null;

            const route = try self.views[index].widgetLayoutTree().routeKeyboardEvent(keyboard, output);
            if (route.target == null) return null;
            return .{
                .window_id = input_event.window_id,
                .view_label = self.views[index].label,
                .keyboard = keyboard,
                .target = route.target,
                .route = route.entries,
            };
        }

        pub fn routeCanvasWidgetTextInput(self: *const Runtime, input_event: GpuSurfaceInputEvent, output: []canvas.WidgetEventRouteEntry) anyerror!?CanvasWidgetKeyboardEvent {
            try validateRuntimeViewParent(self, input_event.window_id);
            try @import("shell_admission_policy.zig").label(self.shell_admission_policy, 0, input_event.label);
            const index = runtimeFindViewIndex(self, input_event.window_id, input_event.label) orelse return error.ViewNotFound;
            if (self.views[index].kind != .gpu_surface) return error.InvalidViewOptions;
            if (!self.views[index].focused) return null;
            const tree = self.views[index].widgetLayoutTree();
            // An open IME sequence belongs to the editor it STARTED in:
            // its set/commit/cancel continue to route to the owning
            // text entry even when keyboard focus has since moved, so
            // the starting editor resolves its own marked text — never
            // the newly focused widget, never the target-less fallback.
            // `text_input` prefers the owner too: the owner pin is only
            // ever set mid-sequence (and held one event past a cancel,
            // the converted-commit grace), and in both windows a
            // text_input is the sequence's own resolution — the hosts
            // never deliver ordinary typing while a composition is open.
            const ime_owner = self.views[index].canvas_widget_ime_owner_id;
            const target_id = if (input_composition.plan(self.views[index].canvas_widget_surface_scope_policy, .target, input_event, input_composition.observations(self, &self.views[index]))) |program| program.target else switch (input_event.kind) {
                .ime_set_composition, .ime_commit_composition, .ime_cancel_composition, .text_input => id: {
                    if (ime_owner != 0) {
                        if (tree.findById(ime_owner)) |node| {
                            if (canvas.isWidgetTextEntry(node.widget)) break :id ime_owner;
                        }
                    }
                    break :id self.views[index].canvas_widget_focused_id;
                },
                else => self.views[index].canvas_widget_focused_id,
            };
            if (target_id == 0) return null;
            // Text and IME only belong to an EDITABLE widget. A focused
            // non-text widget (a button, a list row) cannot consume a
            // composition, so returning null here lets the committed
            // text fall through to the app's target-less `on_text` seam
            // instead of being routed to a widget that drops it — the
            // terminal-with-a-focused-button case.
            if (self.views[index].canvas_widget_surface_scope_policy == null) {
                if (tree.findById(target_id)) |node| {
                    if (!canvas.isWidgetTextEntry(node.widget)) return null;
                }
            }
            const keyboard = (if (normalizedInput(self, input_event)) |program| input_composition.keyboardEvent(program, input_event, target_id, true) else canvasWidgetTextInputEventFromGpuInput(input_event, target_id)) orelse return null;

            const route = try tree.routeKeyboardEvent(keyboard, output);
            if (route.target == null) return null;
            return .{
                .window_id = input_event.window_id,
                .view_label = self.views[index].label,
                .keyboard = keyboard,
                .target = route.target,
                .route = route.entries,
            };
        }

        pub fn routeCanvasWidgetFileDrop(self: *const Runtime, drop: platform.FileDropEvent, output: []canvas.WidgetEventRouteEntry) anyerror!?CanvasWidgetFileDropEvent {
            try validateRuntimeViewParent(self, drop.window_id);
            if (drop.view_label.len == 0 or drop.paths.len == 0) return null;
            try @import("shell_admission_policy.zig").label(self.shell_admission_policy, 0, drop.view_label);
            const point = drop.point orelse return null;
            const index = runtimeFindViewIndex(self, drop.window_id, drop.view_label) orelse return error.ViewNotFound;
            if (self.views[index].kind != .gpu_surface) return error.InvalidViewOptions;

            const widget_drop = canvas.WidgetFileDropEvent{
                .point = point,
                .paths = drop.paths,
            };
            const route = try self.views[index].widgetLayoutTree().routeFileDropEventWithTokens(widget_drop, self.views[index].widget_tokens, output);
            if (route.target == null) return null;
            return .{
                .window_id = drop.window_id,
                .view_label = self.views[index].label,
                .drop = widget_drop,
                .target = route.target,
                .route = route.entries,
            };
        }

        pub fn routeCanvasWidgetDragInput(self: *Runtime, input_event: GpuSurfaceInputEvent, output: []canvas.WidgetEventRouteEntry) anyerror!?CanvasWidgetDragEvent {
            try validateRuntimeViewParent(self, input_event.window_id);
            try @import("shell_admission_policy.zig").label(self.shell_admission_policy, 0, input_event.label);
            const index = runtimeFindViewIndex(self, input_event.window_id, input_event.label) orelse return error.ViewNotFound;
            if (self.views[index].kind != .gpu_surface) return error.InvalidViewOptions;
            const previous_render_state = self.views[index].canvasWidgetRenderState();

            const policy = self.views[index].canvas_widget_surface_scope_policy;
            const active_source = self.views[index].canvas_widget_drag_source_id;
            const admission = drag_policy.decide(policy, .{ .stage = .admission, .phase = drag_policy.inputPhase(input_event.kind), .facts = @as(u8, if (active_source != 0) 1 else 0) | @as(u8, if (input_event.pointer_id == self.views[index].canvas_widget_drag_pointer_id) 2 else 0) |
                @as(u8, if (self.views[index].canvas_widget_pressed_id != 0) 4 else 0) });
            if (admission == 0) return null;
            if (admission == 1) {
                // A live drag belongs to the pointer that crossed slop. A
                // second contact may still run the ordinary pointer pipeline,
                // but it cannot silently erase the first contact's preview or
                // strand the app after its phase-0 Msg.
                self.views[index].canvas_widget_drag_source_id = 0;
                self.views[index].canvas_widget_drag_source_attached = false;
                self.views[index].canvas_widget_drag_pointer_id = input_event.pointer_id;
                self.views[index].canvas_widget_drag_start_point = geometry.PointF.init(input_event.x, input_event.y);
                self.views[index].canvas_widget_drag_source_origin = .{};
                self.views[index].canvas_widget_drag_delta = .{};
                self.views[index].canvas_widget_drag_source_hit = null;
                self.views[index].canvas_widget_drag_route_len = 0;
                self.views[index].canvas_widget_drag_layout_motion_armed = false;
                self.views[index].canvas_widget_drag_landing_source_id = 0;
                self.views[index].canvas_widget_drag_landing_origin = .{};
                const next_render_state = self.views[index].canvasWidgetRenderState();
                if (!canvasWidgetRenderStatesEqual(previous_render_state, next_render_state)) {
                    try invalidateForCanvasWidgetRenderStateChange(self, index, previous_render_state, next_render_state);
                }
                return null;
            }
            if (admission == 2) {
                self.views[index].canvas_widget_drag_pointer_id = 0;
                return null;
            }
            const candidate_source = if (admission & 16 != 0) active_source else self.views[index].canvas_widget_pressed_id;

            const point = geometry.PointF.init(input_event.x, input_event.y);
            const phase: canvas.WidgetDragPhase = switch (input_event.kind) {
                .pointer_drag => .change,
                .pointer_up => .end,
                .pointer_cancel => .cancel,
                else => unreachable,
            };

            var drag = canvas.WidgetDragEvent{
                .source_id = candidate_source,
                .phase = phase,
                .point = point,
                .delta = geometry.OffsetF.init(
                    point.x - self.views[index].canvas_widget_drag_start_point.x,
                    point.y - self.views[index].canvas_widget_drag_start_point.y,
                ),
            };
            const route = try self.views[index].widgetLayoutTree().routeDragEvent(drag, output);
            const action = drag_policy.decide(policy, .{ .stage = .route, .phase = drag_policy.dragPhase(phase), .delta = drag.delta, .facts = @as(u8, if (active_source != 0) 1 else 0) | @as(u8, if (route.target != null) 2 else 0) |
                @as(u8, if (self.views[index].canvas_widget_drag_source_hit != null) 4 else 0) });
            if (action & 15 == 4 or action & 15 == 5) {
                // A source removed, hidden, or disabled after a live change
                // still owes the consumer one terminal phase. Its last valid
                // hit/route are POD snapshots owned by the view, so they stay
                // usable after the retained layout was replaced.
                const captured_source = self.views[index].canvas_widget_drag_source_hit;
                const captured_route = self.views[index].canvas_widget_drag_route_entries[0..self.views[index].canvas_widget_drag_route_len];
                self.views[index].canvas_widget_drag_source_id = 0;
                self.views[index].canvas_widget_drag_source_attached = false;
                self.views[index].canvas_widget_drag_pointer_id = 0;
                self.views[index].canvas_widget_drag_source_origin = .{};
                self.views[index].canvas_widget_drag_delta = .{};
                self.views[index].canvas_widget_drag_source_hit = null;
                self.views[index].canvas_widget_drag_route_len = 0;
                if (action & 32 != 0) self.views[index].canvas_widget_pressed_id = 0;
                self.views[index].canvas_widget_drag_landing_source_id = 0;
                self.views[index].canvas_widget_drag_landing_origin = .{};
                const next_render_state = self.views[index].canvasWidgetRenderState();
                if (!canvasWidgetRenderStatesEqual(previous_render_state, next_render_state)) {
                    try invalidateForCanvasWidgetRenderStateChange(self, index, previous_render_state, next_render_state);
                }
                if (action & 15 == 5) {
                    drag.source_id = captured_source.?.id;
                    drag.phase = .cancel;
                    return .{
                        .window_id = input_event.window_id,
                        .view_label = self.views[index].label,
                        .drag = drag,
                        .source = captured_source,
                        .route = captured_route,
                    };
                }
                return null;
            }
            drag.source_id = route.target.?.id;
            // Keep sub-slop motion on the low-level channel so draggable text
            // still owns its selection gesture and existing observers retain
            // pointer-drag fidelity. Do not promote it into runtime drag state:
            // UiApp filters these change messages, and a matching release
            // remains a press because no active source was installed.
            if (action == 6) {
                return .{
                    .window_id = input_event.window_id,
                    .view_label = self.views[index].label,
                    .drag = drag,
                    .source = route.target,
                    .route = route.entries,
                };
            }
            self.views[index].canvas_widget_drag_source_hit = route.target;
            self.views[index].canvas_widget_drag_route_len = @min(route.entries.len, self.views[index].canvas_widget_drag_route_entries.len);
            @memcpy(
                self.views[index].canvas_widget_drag_route_entries[0..self.views[index].canvas_widget_drag_route_len],
                route.entries[0..self.views[index].canvas_widget_drag_route_len],
            );
            // The app's Msg may rebuild into a different insertion pose.
            // Arm exactly that adoption for FLIP motion, including terminal
            // phases where the source itself moves into (or back from) the
            // reserved slot.
            self.views[index].canvas_widget_drag_layout_motion_armed = true;
            if (action & 15 == 7) {
                self.views[index].canvas_widget_drag_landing_source_id = 0;
                self.views[index].canvas_widget_drag_landing_origin = .{};
                if (action & 64 != 0) {
                    const source_bounds = route.target.?.bounds.normalized();
                    self.views[index].canvas_widget_drag_source_origin = geometry.PointF.init(source_bounds.x, source_bounds.y);
                }
                self.views[index].canvas_widget_drag_source_id = drag.source_id;
                self.views[index].canvas_widget_drag_source_attached = true;
                self.views[index].canvas_widget_drag_delta = drag.delta;
            } else {
                const source_origin = self.views[index].canvas_widget_drag_source_origin;
                self.views[index].canvas_widget_drag_landing_source_id = drag.source_id;
                self.views[index].canvas_widget_drag_landing_origin = geometry.PointF.init(
                    source_origin.x + drag.delta.dx,
                    source_origin.y + drag.delta.dy,
                );
                self.views[index].canvas_widget_drag_source_id = 0;
                self.views[index].canvas_widget_drag_source_attached = false;
                self.views[index].canvas_widget_drag_pointer_id = 0;
                self.views[index].canvas_widget_drag_source_origin = .{};
                self.views[index].canvas_widget_drag_delta = .{};
                self.views[index].canvas_widget_drag_source_hit = null;
                self.views[index].canvas_widget_drag_route_len = 0;
            }
            const next_render_state = self.views[index].canvasWidgetRenderState();
            if (!canvasWidgetRenderStatesEqual(previous_render_state, next_render_state)) {
                try invalidateForCanvasWidgetRenderStateChange(self, index, previous_render_state, next_render_state);
            }
            return .{
                .window_id = input_event.window_id,
                .view_label = self.views[index].label,
                .drag = drag,
                .source = route.target,
                .route = route.entries,
            };
        }

        /// Plain Escape owns an active widget drag before the ordinary
        /// keyboard pipeline can dismiss a surface or route the key. The
        /// cancel carries the last pointer geometry, clears the physical
        /// press latch so later motion/release cannot revive the gesture,
        /// and hands the floating origin to the normal landing FLIP. The
        /// app's phase-2 rebuild can therefore restore the source slot while
        /// the card under the pointer eases back into it.
        pub fn routeCanvasWidgetDragCancelFromKeyboardInput(self: *Runtime, input_event: GpuSurfaceInputEvent, output: []canvas.WidgetEventRouteEntry) anyerror!?CanvasWidgetDragEvent {
            const policy = if (runtimeFindViewIndex(self, input_event.window_id, input_event.label)) |view_index| self.views[view_index].canvas_widget_surface_scope_policy else null;
            if (drag_policy.decide(policy, .{ .stage = .escape, .phase = if (input_event.kind == .key_down) 0 else 4, .facts = @intFromBool(if (normalizedInput(self, input_event)) |program| program.has(2) else canvasWidgetEscapeKey(input_event.key)), .modifiers = drag_policy.modifiers(input_event.modifiers) }) == 0) return null;

            try validateRuntimeViewParent(self, input_event.window_id);
            try @import("shell_admission_policy.zig").label(self.shell_admission_policy, 0, input_event.label);
            const index = runtimeFindViewIndex(self, input_event.window_id, input_event.label) orelse return error.ViewNotFound;
            if (self.views[index].kind != .gpu_surface) return error.InvalidViewOptions;
            const source_id = self.views[index].canvas_widget_drag_source_id;
            if (drag_policy.decide(policy, .{ .stage = .source, .facts = @intFromBool(source_id != 0) }) == 0) return null;

            const previous_render_state = self.views[index].canvasWidgetRenderState();
            const delta = self.views[index].canvas_widget_drag_delta;
            const point = geometry.PointF.init(
                self.views[index].canvas_widget_drag_start_point.x + delta.dx,
                self.views[index].canvas_widget_drag_start_point.y + delta.dy,
            );
            var drag = canvas.WidgetDragEvent{
                .source_id = source_id,
                .phase = .cancel,
                .point = point,
                .delta = delta,
            };
            const route = try self.views[index].widgetLayoutTree().routeDragEvent(drag, output);
            const action = drag_policy.decide(policy, .{ .stage = .route, .phase = 3, .delta = delta, .facts = 1 | @as(u8, if (route.target != null) 2 else 0) | @as(u8, if (self.views[index].canvas_widget_drag_source_hit != null) 4 else 0) });
            if (action & 15 == 4 or action & 15 == 5) {
                const captured_source = self.views[index].canvas_widget_drag_source_hit;
                const captured_route = self.views[index].canvas_widget_drag_route_entries[0..self.views[index].canvas_widget_drag_route_len];
                self.views[index].canvas_widget_drag_source_id = 0;
                self.views[index].canvas_widget_drag_source_attached = false;
                self.views[index].canvas_widget_drag_pointer_id = 0;
                self.views[index].canvas_widget_drag_source_origin = .{};
                self.views[index].canvas_widget_drag_delta = .{};
                self.views[index].canvas_widget_drag_source_hit = null;
                self.views[index].canvas_widget_drag_route_len = 0;
                self.views[index].canvas_widget_pressed_id = 0;
                self.views[index].canvas_widget_drag_landing_source_id = 0;
                self.views[index].canvas_widget_drag_landing_origin = .{};
                const next_render_state = self.views[index].canvasWidgetRenderState();
                if (!canvasWidgetRenderStatesEqual(previous_render_state, next_render_state)) {
                    try invalidateForCanvasWidgetRenderStateChange(self, index, previous_render_state, next_render_state);
                }
                if (action & 15 == 5) {
                    const source = captured_source.?;
                    drag.source_id = source.id;
                    return .{
                        .window_id = input_event.window_id,
                        .view_label = self.views[index].label,
                        .drag = drag,
                        .source = source,
                        .route = captured_route,
                    };
                }
                return null;
            }

            drag.source_id = route.target.?.id;
            const source_origin = self.views[index].canvas_widget_drag_source_origin;
            self.views[index].canvas_widget_drag_layout_motion_armed = true;
            self.views[index].canvas_widget_drag_landing_source_id = drag.source_id;
            self.views[index].canvas_widget_drag_landing_origin = geometry.PointF.init(
                source_origin.x + delta.dx,
                source_origin.y + delta.dy,
            );
            self.views[index].canvas_widget_drag_source_id = 0;
            self.views[index].canvas_widget_drag_source_attached = false;
            self.views[index].canvas_widget_drag_pointer_id = 0;
            self.views[index].canvas_widget_drag_source_origin = .{};
            self.views[index].canvas_widget_drag_delta = .{};
            self.views[index].canvas_widget_drag_source_hit = null;
            self.views[index].canvas_widget_drag_route_len = 0;
            self.views[index].canvas_widget_pressed_id = 0;
            const next_render_state = self.views[index].canvasWidgetRenderState();
            if (!canvasWidgetRenderStatesEqual(previous_render_state, next_render_state)) {
                try invalidateForCanvasWidgetRenderStateChange(self, index, previous_render_state, next_render_state);
            }
            return .{
                .window_id = input_event.window_id,
                .view_label = self.views[index].label,
                .drag = drag,
                .source = route.target,
                .route = route.entries,
            };
        }

        /// Whether keyboard focus sits QUIETLY (no visible ring) on a
        /// plain list row — the one focus state the keyboard seams above
        /// treat as transparent. Quiet focus lands on rows from pointer
        /// presses and programmatic focus; it exists so activation can
        /// find "the thing the user last touched", not to make the row a
        /// keyboard cursor. Plain means `kind == .list_item` without the
        /// treeitem role: ARIA tree rows carry a roving-focus keymap by
        /// design and keep every key they have today.
        fn canvasWidgetQuietListRowFocus(self: *const Runtime, index: usize, focused_id: canvas.ObjectId) bool {
            return canvasWidgetKeyboardFocusParticipation(self, index, focused_id, 0);
        }

        /// Shared keyboard participation for routed focus and explicit
        /// keyboard actions. Exact ids and retained nodes stay native;
        /// compiled views own the classification through copied bytes.
        pub fn canvasWidgetKeyboardFocusParticipation(self: *const Runtime, index: usize, id: canvas.ObjectId, stage: u8) bool {
            const view = &self.views[index];
            if (view.canvas_widget_surface_scope_policy) |policy| {
                var facts: u8 = @as(u8, @intFromBool(id != 0)) |
                    (@as(u8, @intFromBool(view.canvas_widget_focus_visible_id == id)) << 1);
                var kind: u16 = 0;
                if (view.canvasWidgetNodeIndexById(id)) |node_index| {
                    const widget = view.widget_layout_nodes[node_index].widget;
                    facts |= 4 | (@as(u8, @intFromBool(widget.semantics.role == .treeitem)) << 3);
                    kind = canvas.widgetKindCode(widget.kind);
                }
                var request = [5]u8{ 33, stage, facts, 0, 0 };
                std.mem.writeInt(u16, request[3..5], kind, .little);
                var result: [1]u8 = undefined;
                if (policy(&request, &result) != result.len or result[0] > 1) @panic("invalid compiled keyboard participation result");
                return result[0] != 0;
            }
            if (stage == 0 and id == 0) return false;
            if (view.canvas_widget_focus_visible_id == id) return false;
            const node_index = view.canvasWidgetNodeIndexById(id) orelse return false;
            const widget = view.widget_layout_nodes[node_index].widget;
            return widget.kind == .list_item and widget.semantics.role != .treeitem;
        }

        /// Stamp the routed pointer event with its click count and
        /// advance the view's multi-click chain. Downs count (a rapid
        /// same-spot primary down raises the count, anything else
        /// restarts at 1); moves and ups carry the count of the press
        /// that started the gesture, so a double-click drag extends by
        /// words all the way to its release. Timestamps of 0 (a host or
        /// test that never stamps them) never chain — such inputs
        /// honestly degrade to single clicks instead of making every
        /// click a double-click.
        pub fn updateCanvasWidgetClickCountFromPointer(self: *Runtime, input_event: GpuSurfaceInputEvent, pointer_event: *CanvasWidgetPointerEvent) void {
            const index = runtimeFindViewIndex(self, pointer_event.window_id, pointer_event.view_label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;
            if (self.views[index].canvas_widget_surface_scope_policy) |policy| {
                const view = &self.views[index];
                const point = pointer_event.pointer.point;
                const target_id: canvas.ObjectId = if (pointer_event.press_target) |target| target.id else if (pointer_event.target) |target| target.id else 0;
                var facts: u8 = @intFromBool(input_event.button == 0);
                if (pointer_event.pointer.phase == .down and input_event.button == 0) {
                    const ordered = input_event.timestamp_ns >= view.canvas_widget_click_timestamp_ns;
                    facts |= (@as(u8, @intFromBool(view.canvas_widget_click_timestamp_ns != 0)) << 1) |
                        (@as(u8, @intFromBool(pointer_event.pointer.pointer_id == view.canvas_widget_click_pointer_id)) << 2) |
                        (@as(u8, @intFromBool(target_id == view.canvas_widget_click_target_id)) << 3) |
                        (@as(u8, @intFromBool(ordered)) << 4) |
                        (@as(u8, @intFromBool(ordered and input_event.timestamp_ns - view.canvas_widget_click_timestamp_ns <= canvas_widget_multi_click_interval_ns)) << 5) |
                        (@as(u8, @intFromBool(@abs(point.x - view.canvas_widget_click_point.x) <= canvas_widget_multi_click_slop)) << 6) |
                        (@as(u8, @intFromBool(@abs(point.y - view.canvas_widget_click_point.y) <= canvas_widget_multi_click_slop)) << 7);
                }
                const request = [4]u8{ 31, @intFromEnum(pointer_event.pointer.phase), view.canvas_widget_click_count, facts };
                var result: [2]u8 = undefined;
                if (policy(&request, &result) != result.len or result[0] > 3 or result[1] > 3 or
                    ((result[0] == 0 or result[0] == 1) and result[1] != 0) or
                    ((result[0] == 2 or result[0] == 3) and result[1] == 0)) @panic("invalid compiled click sequence result");
                switch (result[0]) {
                    0 => {},
                    1 => {
                        view.canvas_widget_click_count = 0;
                        view.canvas_widget_click_timestamp_ns = 0;
                        view.canvas_widget_click_pointer_id = 0;
                        view.canvas_widget_click_target_id = 0;
                    },
                    2 => {
                        view.canvas_widget_click_count = result[1];
                        view.canvas_widget_click_timestamp_ns = input_event.timestamp_ns;
                        view.canvas_widget_click_point = point;
                        view.canvas_widget_click_pointer_id = pointer_event.pointer.pointer_id;
                        view.canvas_widget_click_target_id = target_id;
                        pointer_event.pointer.click_count = result[1];
                    },
                    3 => pointer_event.pointer.click_count = result[1],
                    else => unreachable,
                }
                return;
            }
            switch (pointer_event.pointer.phase) {
                .down => {
                    if (input_event.button != 0) {
                        // A non-primary press breaks the chain (its own
                        // gesture — middle-click — never multi-clicks
                        // text; right-click was consumed by the context
                        // menu path before reaching here).
                        self.views[index].canvas_widget_click_count = 0;
                        self.views[index].canvas_widget_click_timestamp_ns = 0;
                        self.views[index].canvas_widget_click_pointer_id = 0;
                        self.views[index].canvas_widget_click_target_id = 0;
                        return;
                    }
                    const previous_count = self.views[index].canvas_widget_click_count;
                    const previous_timestamp = self.views[index].canvas_widget_click_timestamp_ns;
                    const previous_point = self.views[index].canvas_widget_click_point;
                    const previous_pointer_id = self.views[index].canvas_widget_click_pointer_id;
                    const previous_target_id = self.views[index].canvas_widget_click_target_id;
                    const point = pointer_event.pointer.point;
                    const pointer_id = pointer_event.pointer.pointer_id;
                    const target_id: canvas.ObjectId = if (pointer_event.press_target) |target|
                        target.id
                    else if (pointer_event.target) |target|
                        target.id
                    else
                        0;
                    const chained = previous_count != 0 and
                        previous_timestamp != 0 and
                        pointer_id == previous_pointer_id and
                        target_id == previous_target_id and
                        input_event.timestamp_ns >= previous_timestamp and
                        input_event.timestamp_ns - previous_timestamp <= canvas_widget_multi_click_interval_ns and
                        @abs(point.x - previous_point.x) <= canvas_widget_multi_click_slop and
                        @abs(point.y - previous_point.y) <= canvas_widget_multi_click_slop;
                    // Clamp at 3: a fourth rapid click repeats the
                    // triple behavior, the platform text-view rule.
                    const count: u8 = if (chained) @min(previous_count + 1, 3) else 1;
                    self.views[index].canvas_widget_click_count = count;
                    self.views[index].canvas_widget_click_timestamp_ns = input_event.timestamp_ns;
                    self.views[index].canvas_widget_click_point = point;
                    self.views[index].canvas_widget_click_pointer_id = pointer_id;
                    self.views[index].canvas_widget_click_target_id = target_id;
                    pointer_event.pointer.click_count = count;
                },
                .move, .up => {
                    pointer_event.pointer.click_count = @max(self.views[index].canvas_widget_click_count, 1);
                },
                .hover, .cancel, .wheel => {},
            }
        }

        pub fn updateCanvasWidgetFocusFromPointer(self: *Runtime, pointer_event: CanvasWidgetPointerEvent) anyerror!void {
            if (pointer_event.pointer.phase != .down) return;
            const index = runtimeFindViewIndex(self, pointer_event.window_id, pointer_event.view_label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;

            // Focus follows the resolved press target (the row a press on
            // plain text lands on), not the raw hit: clicking a list
            // item's label focuses the item, and clicking an editable
            // field (which claims its own presses) focuses the field
            // exactly as before.
            var focus_action: [1]u8 = undefined;
            const press = pointer_event.press_target;
            var focus_compiled = false;
            if (self.views[index].canvas_widget_surface_scope_policy != null) {
                const focus_facts = @as(u8, @intFromBool(press != null)) |
                    (@as(u8, @intFromBool(if (press) |target| self.views[index].widgetLayoutTree().focusTargetById(target.id) != null else false)) << 1);
                focus_compiled = compiledCanvasPointerIntent(&self.views[index], 0, .down, focus_facts, if (press) |target| canvas.widgetKindCode(target.kind) else 0, &focus_action);
            }
            const next_focus_id: canvas.ObjectId = if (focus_compiled)
                (if ((focus_action[0] & 1) != 0) press.?.id else 0)
            else if (pointer_event.press_target) |target| blk: {
                if (self.views[index].widgetLayoutTree().focusTargetById(target.id) != null) break :blk target.id;
                break :blk 0;
            } else 0;

            // Pointer focus renders quietly for buttons and rows, but an
            // editable text widget shows its focus affordances (ring and
            // caret) however focus arrived — the :focus-visible contract
            // text inputs have on every platform.
            const next_focus_visible_id: canvas.ObjectId = if (focus_compiled)
                (if ((focus_action[0] & 2) != 0) next_focus_id else 0)
            else if (pointer_event.press_target) |target| blk: {
                if (target.id == next_focus_id and canvas_widget_runtime.canvasWidgetShowsPointerFocusRing(target.kind)) break :blk next_focus_id;
                break :blk 0;
            } else 0;

            // Whatever this down resolves to, focus-visible provenance
            // is now the POINTER's (before the unchanged early-return:
            // a click that re-establishes the same editable's ring
            // converts a keyboard ring into the caret contract, which
            // never reveals tooltips — Base UI's focus-visible guard
            // against click-focus opens).
            if (focus_compiled and (focus_action[0] & 8) == 0) return;
            if (!focus_compiled or (focus_action[0] & 4) != 0) self.views[index].canvas_widget_focus_visible_keyboard = false;
            const changed = @as(u8, @intFromBool(self.views[index].canvas_widget_focused_id != next_focus_id)) |
                (@as(u8, @intFromBool(self.views[index].canvas_widget_focus_visible_id != next_focus_visible_id)) << 1);
            var commit: [1]u8 = undefined;
            if (compiledCanvasPointerIntent(&self.views[index], 5, .hover, changed, 0, &commit)) {
                if (commit[0] == 0) return;
            } else if (changed == 0) return;
            const previous_state = self.views[index].canvasWidgetRenderState();
            self.views[index].canvas_widget_focused_id = next_focus_id;
            self.views[index].canvas_widget_focus_visible_id = next_focus_visible_id;
            try invalidateForCanvasWidgetRenderStateChange(self, index, previous_state, self.views[index].canvasWidgetRenderState());
        }

        pub fn updateCanvasWidgetInteractionFromPointer(self: *Runtime, pointer_event: CanvasWidgetPointerEvent) anyerror!void {
            const index = runtimeFindViewIndex(self, pointer_event.window_id, pointer_event.view_label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;

            // Hover and cursor resolve through the hover-target walk (the
            // press fall-through): a composite row is ONE interactive
            // surface, so a pointer over the row's own text/icon/badge
            // children keeps the row's wash and cursor instead of holing
            // them per child. The pressed id stays the RAW hit — static
            // text drag-selection extends against it, so resolving it
            // would break click-drag copy inside pressable rows.
            const layout_tree = self.views[index].widgetLayoutTree();
            const target_id: canvas.ObjectId = if (pointer_event.target) |target| target.id else 0;
            const hover_target = layout_tree.hoverTargetForHit(pointer_event.target);
            const hover_target_id: canvas.ObjectId = if (hover_target) |value| value.id else 0;
            const raw_hit = layout_tree.hitTestWithTokens(pointer_event.pointer.point, self.views[index].widget_tokens);
            // Containment resolves through the HOVER policy hit test —
            // the only consumer that may see hover-only listeners; the
            // wash/cursor resolution below stays on the interactive
            // raw hit, so binding hover never moves a wash or a click.
            const hover_raw_hit = layout_tree.hitTestHoverWithTokens(pointer_event.pointer.point, self.views[index].widget_tokens);
            const hit_target = layout_tree.hoverTargetForHit(raw_hit);
            const hit_target_id: canvas.ObjectId = if (hit_target) |value| value.id else 0;
            const hit_cursor = platformCursorFromCanvas(layout_tree.cursorForHit(hit_target));
            var next_hovered_id = self.views[index].canvas_widget_hovered_id;
            var next_pressed_id = self.views[index].canvas_widget_pressed_id;
            var next_cursor = self.views[index].canvas_widget_cursor;

            // The hover-Msg chain re-resolves from the SAME raw hit the
            // wash phase-switch consumes below, so containment and the
            // wash always agree: fresh hit test for hovers/moves/ups
            // (drags included — the wash follows the actual pointer),
            // the routed raw target for downs, empty on cancel (the
            // pointer left the view — the window-leave edge). Wheel
            // keeps the standing chain; the scroll reconcile re-derives
            // it from the post-scroll tree. Down/drag/up advance the
            // chain only while a hover-capable pointer is live (a prior
            // hover-phase move) — touch input arrives as bare
            // down/drag/up sequences, so a tap or a scrub can never
            // synthesize hover, while a mouse (whose presence the
            // hover phase already proved) keeps full fidelity through
            // clicks and drags.
            // The hover-capable proof is per pointer IDENTITY: only the
            // pointer that earned it (a hover-phase move) advances the
            // chain through its clicks and drags, so on hosts that
            // distinguish pointers a touch contact can never ride a
            // mouse's proof.
            const hover_pointer_proven = self.views[index].canvas_widget_hover_pointer_live and
                self.views[index].canvas_widget_hover_pointer_id == pointer_event.pointer.pointer_id;
            const intent_facts = @as(u8, @intFromBool(hover_pointer_proven)) |
                (@as(u8, @intFromBool(pointer_event.pointer.pointer_id & platform.touch_pointer_id_bit != 0)) << 1) |
                (@as(u8, @intFromBool(geometry.RectF.fromSize(self.views[index].gpu_size).containsPoint(pointer_event.pointer.point))) << 2);
            var intent: [4]u8 = undefined;
            if (compiledCanvasPointerIntent(&self.views[index], 1, pointer_event.pointer.phase, intent_facts, 0, &intent)) {
                next_hovered_id = switch (intent[0]) {
                    0 => next_hovered_id,
                    1 => 0,
                    2 => hover_target_id,
                    3 => hit_target_id,
                    else => unreachable,
                };
                next_pressed_id = switch (intent[1]) {
                    0 => next_pressed_id,
                    1 => 0,
                    2 => target_id,
                    else => unreachable,
                };
                next_cursor = switch (intent[2]) {
                    0 => next_cursor,
                    1 => .arrow,
                    2 => platformCursorFromCanvas(layout_tree.cursorForHit(hover_target)),
                    3 => hit_cursor,
                    else => unreachable,
                };
                applyCanvasPointerContainment(&self.views[index], intent[3], pointer_event.pointer.pointer_id, pointer_event.pointer.point, hover_raw_hit);
            } else switch (pointer_event.pointer.phase) {
                .hover, .move => {
                    next_hovered_id = hit_target_id;
                    next_cursor = hit_cursor;
                    // A hover-phase move earns the proof UNLESS the host
                    // stamped the event touch-sourced
                    // (`platform.touch_pointer_id_bit`): Windows
                    // synthesizes a mouse-shaped move for every tap, and
                    // that fake float must never make touch hoverable.
                    const touch_sourced = pointer_event.pointer.pointer_id & platform.touch_pointer_id_bit != 0;
                    if (pointer_event.pointer.phase == .hover and !touch_sourced) {
                        self.views[index].canvas_widget_hover_pointer_live = true;
                        self.views[index].canvas_widget_hover_pointer_id = pointer_event.pointer.pointer_id;
                        self.views[index].canvas_widget_hover_pointer_position = pointer_event.pointer.point;
                        self.views[index].setCanvasWidgetHoverMsgChainForHit(hover_raw_hit);
                    } else if (hover_pointer_proven) {
                        self.views[index].canvas_widget_hover_pointer_position = pointer_event.pointer.point;
                        self.views[index].setCanvasWidgetHoverMsgChainForHit(hover_raw_hit);
                    }
                },
                .down => {
                    next_hovered_id = hover_target_id;
                    next_pressed_id = target_id;
                    next_cursor = platformCursorFromCanvas(layout_tree.cursorForHit(hover_target));
                    if (hover_pointer_proven) {
                        self.views[index].canvas_widget_hover_pointer_position = pointer_event.pointer.point;
                        // The down's routed target is interactive-only;
                        // containment keeps its own resolution.
                        self.views[index].setCanvasWidgetHoverMsgChainForHit(hover_raw_hit);
                    }
                },
                .up => {
                    next_hovered_id = hit_target_id;
                    next_pressed_id = 0;
                    next_cursor = hit_cursor;
                    if (hover_pointer_proven) {
                        if (geometry.RectF.fromSize(self.views[index].gpu_size).containsPoint(pointer_event.pointer.point)) {
                            self.views[index].canvas_widget_hover_pointer_position = pointer_event.pointer.point;
                            self.views[index].setCanvasWidgetHoverMsgChainForHit(hover_raw_hit);
                        } else {
                            // A captured release OUTSIDE the surface is
                            // the pointer already gone — the leave the
                            // press suppressed: hosts hold a grab
                            // through the drag (no motion-leave fired)
                            // and send no later cancel, so containment
                            // must retire here or an overflowing
                            // listener stays entered at an off-view
                            // point — and the anchor must not park
                            // off-view for a later rebuild to re-hit.
                            // The consumed secondary release has the
                            // same rule in gpu_surface_events.
                            self.views[index].canvas_widget_hover_msg_chain_len = 0;
                            self.views[index].canvas_widget_hover_pointer_live = false;
                        }
                    }
                },
                .cancel => {
                    next_hovered_id = 0;
                    next_pressed_id = 0;
                    next_cursor = .arrow;
                    // Only the proven pointer's departure retires the
                    // containment (a lifted touch finger's cancel must
                    // not clear a mouse's standing hover); a cancel
                    // before any proof clears nothing because nothing
                    // stands.
                    if (hover_pointer_proven) {
                        self.views[index].canvas_widget_hover_msg_chain_len = 0;
                        self.views[index].canvas_widget_hover_pointer_live = false;
                    }
                },
                .wheel => {
                    // The proven pointer's wheel carries its CURRENT
                    // position: refresh the chain's re-hit anchor before
                    // the scroll reconcile resolves against it, so a
                    // wheel arriving ahead of its coalesced motion event
                    // still derives containment from where the pointer
                    // really is (the wash resolves from this same wheel
                    // point).
                    if (hover_pointer_proven) {
                        self.views[index].canvas_widget_hover_pointer_position = pointer_event.pointer.point;
                    }
                },
            }

            // Hover-detail chrome (chart cursor + floating card) tracks
            // the pointer, but only SNAPPED: the stored point updates
            // whenever the pointer is over a hover-detail widget, and a
            // repaint fires only when the snapped sample index changes —
            // gliding within one sample costs nothing.
            const chart_sample_present = pointer_event.pointer.phase != .cancel and
                canvasChartHoverIndexForId(self, index, next_hovered_id, pointer_event.pointer.point) != null;
            var point_action: [1]u8 = undefined;
            const keep_point = if (compiledCanvasPointerIntent(&self.views[index], 2, pointer_event.pointer.phase, @intFromBool(chart_sample_present), 0, &point_action))
                point_action[0] != 0
            else
                chart_sample_present;
            const next_hover_point: ?geometry.PointF = if (keep_point)
                pointer_event.pointer.point
            else
                null;
            const hover_detail_changed = !std.meta.eql(
                canvasChartHoverKey(self, index, self.views[index].canvas_widget_hovered_id, self.views[index].canvas_widget_hover_point),
                canvasChartHoverKey(self, index, next_hovered_id, next_hover_point),
            );

            // Anchored-tooltip intent steps through the ONE choke point
            // (see reconcileCanvasTooltipIntent): position bookkeeping,
            // cancel's short-circuit, hover transitions, the travel
            // step, the press reset, and the frame-pump obligation all
            // live there — this path only feeds the cause.
            try reconcileCanvasTooltipIntent(self, index, if (pointer_event.pointer.phase == .cancel)
                .pointer_cancel
            else
                .{ .pointer = .{
                    .phase = pointer_event.pointer.phase,
                    .point = pointer_event.pointer.point,
                    .next_hovered_id = next_hovered_id,
                } });

            const interaction_changed = self.views[index].canvas_widget_hovered_id != next_hovered_id or
                self.views[index].canvas_widget_pressed_id != next_pressed_id or
                hover_detail_changed;
            const cursor_changed = self.views[index].canvas_widget_cursor != next_cursor;
            // The stored point only advances when the snapped sample (or
            // any other interaction) changes: hover chrome is a pure
            // function of the snapped index, so a stale point that maps
            // to the same sample renders the same pixels.
            const commit_facts = @as(u8, @intFromBool(self.views[index].canvas_widget_hovered_id != next_hovered_id)) |
                (@as(u8, @intFromBool(self.views[index].canvas_widget_pressed_id != next_pressed_id)) << 1) |
                (@as(u8, @intFromBool(hover_detail_changed)) << 2) | (@as(u8, @intFromBool(cursor_changed)) << 3);
            var commit_action: [1]u8 = undefined;
            const commit_compiled = compiledCanvasPointerIntent(&self.views[index], 3, .hover, commit_facts, 0, &commit_action);
            if (commit_compiled) {
                if ((commit_action[0] & 1) == 0) return;
            } else if (!interaction_changed and !cursor_changed) return;

            const previous_state = self.views[index].canvasWidgetRenderState();
            self.views[index].canvas_widget_hovered_id = next_hovered_id;
            self.views[index].canvas_widget_pressed_id = next_pressed_id;
            self.views[index].canvas_widget_hover_point = next_hover_point;
            self.views[index].canvas_widget_cursor = next_cursor;
            if (if (commit_compiled) (commit_action[0] & 2) != 0 else cursor_changed) try syncCanvasWidgetCursorForView(self, index);
            if (if (commit_compiled) (commit_action[0] & 4) != 0 else interaction_changed) try invalidateForCanvasWidgetRenderStateChange(self, index, previous_state, self.views[index].canvasWidgetRenderState());
        }

        fn compiledCanvasPointerIntent(view: anytype, stage: u8, phase: canvas.WidgetPointerPhase, facts: u8, kind: u16, output: []u8) bool {
            const policy = view.canvas_widget_surface_scope_policy orelse return false;
            var request = [6]u8{ 29, stage, @intFromEnum(phase), facts, 0, 0 };
            std.mem.writeInt(u16, request[4..6], kind, .little);
            if (policy(&request, output) != output.len) @panic("invalid compiled pointer intent result");
            if (stage == 1) {
                if (output.len != 4 or output[0] > 3 or output[1] > 2 or output[2] > 3 or output[3] > 31)
                    @panic("invalid compiled pointer intent selectors");
            } else {
                const limit: u8 = if (stage == 0) 15 else if (stage == 3) 7 else if (stage == 4) 24 else 1;
                if (output.len != 1 or output[0] > limit or (stage == 4 and output[0] != 0 and output[0] != 24))
                    @panic("invalid compiled pointer intent action");
            }
            return true;
        }

        fn applyCanvasPointerContainment(view: anytype, actions: u8, pointer_id: u64, point: geometry.PointF, hit: ?canvas.WidgetHit) void {
            if ((actions & 1) != 0) {
                view.canvas_widget_hover_pointer_live = true;
                view.canvas_widget_hover_pointer_id = pointer_id;
            }
            if ((actions & 2) != 0) view.canvas_widget_hover_pointer_position = point;
            if ((actions & 4) != 0) view.setCanvasWidgetHoverMsgChainForHit(hit);
            if ((actions & 8) != 0) view.canvas_widget_hover_msg_chain_len = 0;
            if ((actions & 16) != 0) view.canvas_widget_hover_pointer_live = false;
        }

        pub fn retireCanvasWidgetHoverForConsumedPointer(view: anytype, input: GpuSurfaceInputEvent, inside: bool) void {
            const proven = view.canvas_widget_hover_pointer_live and view.canvas_widget_hover_pointer_id == input.pointer_id;
            const phase: canvas.WidgetPointerPhase = switch (input.kind) {
                .pointer_move => .hover,
                .pointer_down => .down,
                .pointer_drag => .move,
                .pointer_up => .up,
                .pointer_cancel => .cancel,
                else => return,
            };
            const facts = @as(u8, @intFromBool(proven)) | (@as(u8, @intFromBool(inside)) << 2);
            var action: [1]u8 = undefined;
            if (compiledCanvasPointerIntent(view, 4, phase, facts, 0, &action)) {
                applyCanvasPointerContainment(view, action[0], input.pointer_id, .{ .x = input.x, .y = input.y }, null);
            } else if (proven and (input.kind == .pointer_cancel or input.kind == .pointer_up and !inside)) {
                view.canvas_widget_hover_msg_chain_len = 0;
                view.canvas_widget_hover_pointer_live = false;
            }
        }

        /// The (widget id, snapped sample index) pair chart hover chrome
        /// renders for, or null when the id/point pair paints none — the
        /// equality key that gates hover-detail repaints.
        const CanvasChartHoverKey = struct { id: canvas.ObjectId, index: usize };

        fn canvasChartHoverKey(self: *Runtime, view_index: usize, hovered_id: canvas.ObjectId, point: ?geometry.PointF) ?CanvasChartHoverKey {
            const hover_point = point orelse return null;
            const sample = canvasChartHoverIndexForId(self, view_index, hovered_id, hover_point) orelse return null;
            return .{ .id = hovered_id, .index = sample };
        }

        /// Every way the world can move under (or out from under) the
        /// tooltip intent machine, named. One cause per input path; the
        /// choke point below is the only place that maps causes to
        /// intent transitions, so a new input path added tomorrow has
        /// exactly one obligation: feed its cause.
        pub const CanvasTooltipReconcileCause = union(enum) {
            /// A routed pointer event, any button and phase except
            /// `.cancel` (which is its own cause below). Carries the
            /// hover resolution the interaction walk produced for this
            /// event — the routed target for downs, the fresh hit-test
            /// for hovers/moves/ups — so the transition gate compares
            /// the same ids the wash and cursor will commit.
            pointer: struct {
                phase: canvas.WidgetPointerPhase,
                point: geometry.PointF,
                next_hovered_id: canvas.ObjectId,
            },
            /// A pointer-carrying input CONSUMED before the widget
            /// pipeline — the secondary-button context-menu stream and
            /// window-drag downs. The interaction path early-returns
            /// for these, but the pointer still moved: position
            /// bookkeeping runs for every one of them, and a consumed
            /// down is still a down ("pointer-down dismisses" holds
            /// for every button). Without this cause, a later
            /// point-blind reconcile re-hit-tested a position the
            /// pointer had already left.
            consumed_pointer: struct {
                point: geometry.PointF,
                down: bool,
            },
            /// The pointer LEFT the view (AppKit mouseExited and kin
            /// arrive as pointer_cancel, whichever button carried it).
            /// Clears the stored position — the point-blind paths must
            /// close pointer intent rather than guess — and closes the
            /// pointer's whole conversation; a FOCUS-shown tooltip
            /// survives, the keyboard holds it.
            pointer_cancel,
            /// Wheel scroll with the live pointer position: content
            /// moved under a stationary pointer.
            wheel_scroll: geometry.PointF,
            /// A scroll with no pointer position of its own — kinetic
            /// steps, native drivers, keyboard scrolling. Borrows the
            /// stored position; with none, pointer intent closes.
            point_blind_scroll,
            /// A rebuild adopted a new tree under a stationary pointer
            /// (`setCanvasWidgetLayout`, after pose restores settle the
            /// frames the user actually sees). Carries the OUTGOING
            /// tree's tooltip bindings for the standing hover and
            /// keyboard focus-visible owners — captured before adoption
            /// alongside the transactional prune's verdict, because the
            /// old tree is gone by the time this cause fires.
            layout_adoption: CanvasTooltipAdoptionBindingSnapshot,
            /// Keyboard focus-visible landed on (or left) a widget: the
            /// tooltip's second reveal path.
            focus_visible: canvas.ObjectId,
            /// A programmatic focus move (autofocus, accessibility
            /// `focus`, automation) — the pointer contract: hides a
            /// focus-owned tooltip, reveals nothing.
            programmatic_focus,
            /// The view stopped being focused: the whole conversation
            /// drops, focus-shown included — the keyboard itself left.
            view_blur,
        };

        /// The pre-adoption tooltip bindings a rebuild must be compared
        /// against: for the pointer-hovered owner and the KEYBOARD
        /// focus-visible owner, the tooltip each one owned in the
        /// OUTGOING tree (0 = none). The transactional prune validates
        /// only EXISTING intent registers (armed/shown), so a rebuild
        /// that mounts, replaces, rekeys, or reparents a tooltip
        /// beneath an owner whose own ID is stable produces no hover
        /// delta, no focus delta, and no stale register — without this
        /// snapshot the new tooltip could never arm until the pointer
        /// left and re-entered (or focus moved away and back).
        pub const CanvasTooltipAdoptionBindingSnapshot = struct {
            /// `canvas_widget_hovered_id` before adoption.
            hovered_owner_id: canvas.ObjectId = 0,
            /// The tooltip that owner owned in the outgoing tree.
            hovered_tooltip_id: canvas.ObjectId = 0,
            /// The standing KEYBOARD focus-visible owner before
            /// adoption — 0 when the ring is pointer/programmatic
            /// provenance (`canvas_widget_focus_visible_keyboard`) or
            /// the view is not focused: those rings never reveal, so
            /// they carry no standing intent across a rebuild either.
            focus_visible_owner_id: canvas.ObjectId = 0,
            /// The tooltip that owner owned in the outgoing tree.
            focus_visible_tooltip_id: canvas.ObjectId = 0,
        };

        /// Capture the snapshot against the CURRENT retained tree —
        /// `setCanvasWidgetLayout` calls this before any fallible
        /// adoption step (next to the prune verdict it already
        /// computes), because the outgoing tree's bindings are
        /// unreadable once `copyWidgetLayoutTree` replaces it.
        pub fn captureCanvasTooltipAdoptionBindings(self: *const Runtime, view_index: usize) CanvasTooltipAdoptionBindingSnapshot {
            const view = &self.views[view_index];
            const focus_owner_id: canvas.ObjectId =
                if (view.focused and view.canvas_widget_focus_visible_keyboard) view.canvas_widget_focus_visible_id else 0;
            return .{
                .hovered_owner_id = view.canvas_widget_hovered_id,
                .hovered_tooltip_id = view.canvasWidgetOwnedTooltipIdForOwner(view.canvas_widget_hovered_id),
                .focus_visible_owner_id = focus_owner_id,
                .focus_visible_tooltip_id = view.canvasWidgetOwnedTooltipIdForOwner(focus_owner_id),
            };
        }

        /// Whether tooltip intent may ACT for this view right now: the
        /// app is active AND the view's owning window is key. Every
        /// reveal and arm path checks this — the pointer dwell/warm
        /// show, the keyboard focus-visible reveal, the frame promote,
        /// and (through those leaves) the adoption binding-reconcile —
        /// because intent causes genuinely reach views the user has
        /// left: always-active tracking areas keep hovering non-key
        /// windows, and a rebuild triggered FROM the deactivation
        /// callback adopts while the app is inactive (the deactivation
        /// reset ran first, so anything revealed or armed there would
        /// resurrect, one dispatch later, exactly the state that reset
        /// just cleared). Suppression gates ACTION only: the keyboard
        /// focus-visible provenance register and
        /// `canvas_last_pointer_position` stay preserved — their
        /// persistence is what lets a later ACTIVE adoption or hover
        /// behave normally; ACTING on them while inactive/non-key was
        /// the bug, never their existence. Re-activation and re-key
        /// reveal nothing spontaneously by construction: both reveal
        /// paths are transition-edge-triggered, and regaining active or
        /// key status replays no transition.
        fn canvasTooltipIntentActionAllowed(self: *const Runtime, view_index: usize) bool {
            if (!self.app_active) return false;
            const window_id = self.views[view_index].window_id;
            for (self.windows[0..self.window_count]) |*window| {
                if (window.info.id == window_id) return window.info.focused;
            }
            return false;
        }

        /// THE tooltip-intent choke point: the one owner of pointer-
        /// position bookkeeping, hover re-hit-testing from the stored
        /// position, content-hold containment against the CURRENT
        /// tooltip frames, corridor/grace state, deadline arming, and
        /// the frame-pump obligation. Review rounds kept finding the
        /// same disease — an input path that fed only part of the
        /// machine (a deadline armed with no pump, a containment check
        /// skipped behind an unchanged-hover early return, a consumed
        /// down that never updated the stored position) — so every
        /// entry point is now a thin caller that names its cause and
        /// delegates here.
        ///
        /// ORDER OF OPERATIONS (fixed; each step may feed the next):
        ///   1. position update — every pointer-carrying cause writes
        ///      `canvas_last_pointer_position` (cancel clears it),
        ///      BEFORE any transition logic, so even causes whose
        ///      interaction handling early-returns leave the store
        ///      truthful;
        ///   2. hover re-hit-test — the content-moved causes (scroll,
        ///      adoption) re-resolve hover from the stored/live
        ///      position against the current tree; pointer causes
        ///      carry their walk's resolution in the cause;
        ///   3. containment re-check — a content-held tooltip is
        ///      re-tested against its CURRENT frame, independent of
        ///      whether the hover id changed (a hold reads
        ///      hovered_id == 0 on both sides of a scroll or rebuild,
        ///      so a transition gate alone can never see it break);
        ///   4. transition resolution — hide/arm/dismiss with
        ///      reason-awareness (focus-shown vs pointer-shown vs
        ///      content-held), including reprocessing the current
        ///      hover as a fresh transition when a content hold's
        ///      release exposed a trigger already under the pointer;
        ///   5. deadline/pump reconciliation — ANY pending deadline
        ///      (armed show delay OR transit grace) obligates the
        ///      frame pump: the deadlines fire only on presented-frame
        ///      timestamps (advanceCanvasTooltipIntentForFrame), and
        ///      planCanvasFrameForView re-invalidates per frame while
        ///      one is pending, but that pump only runs once a frame
        ///      is planned — so the reconcile that ARMS a deadline
        ///      must kick the first invalidation itself. Deriving the
        ///      kick from "any deadline pending" (never from "did this
        ///      event repaint something") is what closes the idle-app
        ///      hole: a transit grace armed by a 0→0 hover move
        ///      changes no interaction state and would otherwise wait
        ///      forever for a frame that nothing requested.
        pub fn reconcileCanvasTooltipIntent(self: *Runtime, view_index: usize, cause: CanvasTooltipReconcileCause) anyerror!void {
            if (view_index >= self.view_count) return;
            if (self.views[view_index].kind != .gpu_surface) return;
            const view = &self.views[view_index];

            // 1. Pointer-position bookkeeping. The point-blind paths
            // re-hit-test this stored position; a cleared store tells
            // them the pointer is gone and they must close tooltip
            // intent instead of guessing.
            switch (cause) {
                .pointer => |event| view.canvas_last_pointer_position = event.point,
                .consumed_pointer => |event| view.canvas_last_pointer_position = event.point,
                .pointer_cancel => view.canvas_last_pointer_position = null,
                .wheel_scroll, .point_blind_scroll, .layout_adoption, .focus_visible, .programmatic_focus, .view_blur => {},
            }

            // 2–4. Hover re-hit-test, containment re-check, and
            // transition resolution, per cause.
            switch (cause) {
                .pointer => |event| {
                    const phase: u8 = switch (event.phase) {
                        .hover => 0,
                        .down => 1,
                        .move => 2,
                        .up => 3,
                        .cancel => 4,
                        .wheel => 5,
                    };
                    const had_pointer_shown = view.canvas_tooltip_shown_id != 0 and !view.canvas_tooltip_shown_from_focus;
                    // Hover transitions step the machine (a pointer
                    // gliding within one trigger is free); the armed
                    // delay itself fires on presented-frame timestamps
                    // in advanceCanvasTooltipIntentForFrame.
                    const hover_changed = view.canvas_widget_hovered_id != event.next_hovered_id;
                    if (canvasTooltipReconcileNeeded(view, .hover_change, @intFromBool(hover_changed), hover_changed)) {
                        try updateCanvasTooltipIntentForHoverChange(self, view_index, event.next_hovered_id, event.point);
                    }
                    // While a pointer-shown tooltip is up, EVERY move
                    // also steps the travel check: crossing the anchor
                    // gap or gliding over the tooltip's own frame
                    // usually changes no hover target (the tooltip is
                    // deliberately not hit-tested), so the transition
                    // gate above cannot see it.
                    const travels = event.phase == .hover or event.phase == .move;
                    if (canvasTooltipReconcileNeeded(view, .pointer_travel, phase, travels)) {
                        try updateCanvasTooltipIntentForPointerTravel(self, view_index, event.next_hovered_id, event.point);
                        // Content-hold release reprocessing: when this
                        // move hid the held tooltip (travel left both
                        // regions, or the transition's containment
                        // broke), the CURRENT hover — a trigger the
                        // pointer was already recorded on THROUGH the
                        // tooltip's frame — is reprocessed as a fresh
                        // transition so it arms (or warm-shows) per the
                        // normal rules. "No transition happened" was
                        // measured against stale ownership (hover
                        // reached through a floating frame belonged to
                        // the tooltip), not against user intent: the
                        // pointer is honestly on that trigger NOW.
                        // Idempotent when the transition above already
                        // armed it.
                        const release_facts: u8 = @as(u8, @intFromBool(had_pointer_shown)) |
                            (@as(u8, @intFromBool(view.canvas_tooltip_shown_id != 0)) << 1) |
                            (@as(u8, @intFromBool(event.next_hovered_id != 0)) << 2);
                        if (canvasTooltipReconcileNeeded(view, .content_release, release_facts, had_pointer_shown and view.canvas_tooltip_shown_id == 0 and event.next_hovered_id != 0)) {
                            try updateCanvasTooltipIntentForHoverChange(self, view_index, event.next_hovered_id, event.point);
                        }
                    }
                    // A press ends the tooltip conversation outright —
                    // pending reveal, shown tooltip, and warm window
                    // alike (after the hover step above, so a down that
                    // also moved the hover cannot re-arm or warm past
                    // the press).
                    const down = event.phase == .down;
                    if (canvasTooltipReconcileNeeded(view, .press, phase, down)) {
                        try updateCanvasTooltipIntentForPress(self, view_index);
                    }
                },
                .consumed_pointer => |event| {
                    // Position bookkeeping (step 1) is the point for
                    // moves/ups of a consumed stream; a consumed down
                    // still dismisses ("pointer-down dismisses" is
                    // documented for ANY down — shadcn's Base UI-backed
                    // default; macOS help tags vanish on any click).
                    if (canvasTooltipReconcileNeeded(view, .press, if (event.down) 1 else 3, event.down))
                        try updateCanvasTooltipIntentForPress(self, view_index);
                },
                // `.pointer_cancel` — the pointer LEAVING the view —
                // short-circuits ahead of any transition gate: its
                // immediate-hide semantics must not depend on a hover
                // TRANSITION existing, and for a tooltip held open by
                // its own hovered content there is none (the tooltip is
                // not a hit target, so the hold already reads
                // hovered_id == 0 and a cancel-to-0 is no transition).
                // The close resets every pointer-owned slot; the
                // FOCUS-shown tooltip survives — the keyboard holds it
                // and the pointer's departure says nothing about it.
                // (View blur is the KEYBOARD leaving, which is why
                // `.view_blur` clears focus-shown too while this arm
                // deliberately does not.)
                .pointer_cancel => try closeCanvasTooltipPointerIntent(self, view_index),
                .wheel_scroll => |point| try reconcileCanvasTooltipIntentForMovedContent(self, view_index, point, .scroll),
                .point_blind_scroll => try reconcileCanvasTooltipIntentForMovedContent(self, view_index, null, .scroll),
                .layout_adoption => |bindings| try reconcileCanvasTooltipIntentForMovedContent(self, view_index, null, .{ .adoption = bindings }),
                .focus_visible => |focus_visible_id| try updateCanvasTooltipIntentForFocusVisibleChange(self, view_index, focus_visible_id),
                // A programmatic focus move writes focus on the pointer
                // contract, not the keyboard one, so it never REVEALS
                // the new target's tooltip (Base UI's focus-visible
                // gate against click-focus opens). But a focus-OWNED
                // tooltip whose keyboard hold the move just broke must
                // not stay painted (the blur-hides contract), and
                // hiding it opens no warm window: warmth is a
                // pointer-sweep courtesy, and nothing swept.
                // Pointer-owned tooltips are untouched — hover holds
                // them, and a focus move says nothing about the pointer.
                .programmatic_focus => {
                    if (view.applyCompiledCanvasTooltipIntent(.programmatic_focus, 0, 0, false)) |changed| {
                        if (changed) try commitCanvasTooltipVisibility(self, view_index);
                    } else if (view.canvas_tooltip_shown_id != 0 and view.canvas_tooltip_shown_from_focus) {
                        view.canvas_tooltip_shown_id = 0;
                        view.canvas_tooltip_shown_owner_id = 0;
                        view.canvas_tooltip_shown_from_focus = false;
                        try commitCanvasTooltipVisibility(self, view_index);
                    }
                },
                // A view that stops being FOCUSED drops its whole
                // tooltip conversation — armed delay, shown tooltip
                // (focus-owned AND pointer-owned), warm window, transit
                // grace — and re-stamps the tooltip hidden. The widget
                // focus bookkeeping survives a view switch so focus can
                // return where it was, but a tooltip is transient
                // explanation for the interaction the user just left:
                // keeping one painted (or letting a warm window
                // smolder) in a view that no longer hears the keyboard
                // is a stale affordance, and its semantics node would
                // keep claiming visible in the a11y tree.
                .view_blur => {
                    if (view.applyCompiledCanvasTooltipIntent(.blur, 0, 0, false)) |changed| {
                        if (changed) try commitCanvasTooltipVisibility(self, view_index);
                    } else {
                        const had_shown = view.canvas_tooltip_shown_id != 0;
                        view.canvas_tooltip_armed_id = 0;
                        view.canvas_tooltip_armed_owner_id = 0;
                        view.canvas_tooltip_deadline_ns = 0;
                        view.canvas_tooltip_warm_until_ns = 0;
                        view.canvas_tooltip_transit_deadline_ns = 0;
                        view.canvas_tooltip_shown_id = 0;
                        view.canvas_tooltip_shown_owner_id = 0;
                        view.canvas_tooltip_shown_from_focus = false;
                        if (had_shown) try commitCanvasTooltipVisibility(self, view_index);
                    }
                },
            }

            // 5. Deadline/pump reconciliation: any pending deadline —
            // armed show delay OR transit grace, exactly what
            // canvasTooltipIntentArmed derives — obligates a frame, so
            // the deadline can resolve on the recorded frame clock in
            // an app that receives no further input. The per-frame pump
            // in planCanvasFrameForView takes over from the first
            // planned frame.
            const frame_facts: u8 = @as(u8, @intFromBool(view.canvas_tooltip_armed_id != 0)) |
                (@as(u8, @intFromBool(view.canvas_tooltip_transit_deadline_ns != 0)) << 1);
            if (canvasTooltipReconcileNeeded(view, .frame, frame_facts, view.canvasTooltipIntentArmed())) {
                self.invalidateFor(.state, view.frame);
            }
        }

        const CanvasTooltipReconcileStage = enum(u8) {
            hover_change,
            pointer_travel,
            content_release,
            press,
            point_source,
            adoption_point,
            moved_hover,
            hover_binding_owner,
            changed_binding,
            focus_binding_owner,
            reseed,
            frame,
        };

        fn compiledCanvasTooltipReconcileAction(view: anytype, stage: CanvasTooltipReconcileStage, facts: u8) ?u8 {
            const policy = view.canvas_widget_tooltip_policy orelse return null;
            const request = [3]u8{ 26, @intFromEnum(stage), facts };
            var response: [1]u8 = undefined;
            if (policy(&request, &response) != response.len or response[0] > @as(u8, if (stage == .point_source) 2 else 1))
                @panic("invalid compiled tooltip reconciliation action");
            return response[0];
        }

        fn canvasTooltipReconcileNeeded(view: anytype, stage: CanvasTooltipReconcileStage, facts: u8, native_reference: bool) bool {
            return if (compiledCanvasTooltipReconcileAction(view, stage, facts)) |action| action != 0 else native_reference;
        }

        /// How a content-moved reconcile treats the transition step:
        /// scrolls are deliberately corridor-free (immediate-hide
        /// semantics — the pointer did not move, the content did, and a
        /// scroll is the reader moving on; Base UI closes open tooltips
        /// on scroll for the same reason), so their transitions run
        /// point-blind and the corridor apex re-seeds afterward.
        /// Adoption passes the stored point through: its containment
        /// pre-check below already resolved the shown slot, and the
        /// point lets the arm/warm-show paths seed the apex in one step.
        /// Adoption also carries the pre-adoption binding snapshot, so
        /// the binding-change step can see a tooltip that mounted or
        /// swapped beneath a stable owner.
        const CanvasTooltipMovedContentCause = union(enum) {
            scroll,
            adoption: CanvasTooltipAdoptionBindingSnapshot,
        };

        /// Steps 2–4 of the choke point for the content-moved causes
        /// (scroll and layout adoption): re-hit-test the stored (or
        /// live) pointer position against the current tree, re-check
        /// the content hold against the tooltip's CURRENT frame, then
        /// resolve transitions. Hover ownership follows the content
        /// honestly — a trigger moved out from under the pointer
        /// releases (armed disarms, shown hides with the usual
        /// pointer-hide warmth), one moved under it arms the normal
        /// delay or warm-shows — and with no trustworthy position
        /// (a keyboard-only session, or the pointer left the view) the
        /// pointer's whole conversation CLOSES rather than guesses.
        /// Focus-shown tooltips survive every arm of this: the keyboard
        /// holds them.
        fn reconcileCanvasTooltipIntentForMovedContent(self: *Runtime, view_index: usize, live_point: ?geometry.PointF, cause: CanvasTooltipMovedContentCause) anyerror!void {
            const view = &self.views[view_index];
            // 2. Hover re-hit-test from the stored position (the wheel
            // passes its live point; whichever is used is the truth the
            // rest of this reconcile measures against).
            const point_facts: u8 = @as(u8, @intFromBool(live_point != null)) |
                (@as(u8, @intFromBool(view.canvas_last_pointer_position != null)) << 1);
            const point_source = compiledCanvasTooltipReconcileAction(view, .point_source, point_facts) orelse
                @as(u8, if (live_point != null) 1 else if (view.canvas_last_pointer_position != null) 2 else 0);
            const selected_point = switch (point_source) {
                0 => null,
                1 => live_point orelse @panic("missing compiled tooltip live point"),
                2 => view.canvas_last_pointer_position orelse @panic("missing compiled tooltip stored point"),
                else => unreachable,
            };
            const effective_point = selected_point orelse {
                view.reconcileCanvasWidgetRenderStateAfterScroll(null);
                try closeCanvasTooltipPointerIntent(self, view_index);
                // A keyboard-only session has no pointer to place, but
                // the KEYBOARD's standing intent is not pointer intent:
                // an adoption that swaps the focus-visible owner's
                // tooltip must still reveal it (below), exactly like
                // the focus-shown tooltip survives the close above.
                switch (cause) {
                    .adoption => |bindings| try reconcileCanvasTooltipIntentForAdoptedFocusBinding(self, view_index, bindings),
                    .scroll => {},
                }
                return;
            };
            const previous_hovered_id = view.canvas_widget_hovered_id;
            view.reconcileCanvasWidgetRenderStateAfterScroll(effective_point);
            const next_hovered_id = view.canvas_widget_hovered_id;

            // 3. Content-hold containment re-check, BEFORE the
            // transition step and INDEPENDENT of whether the hover id
            // changed: a content-held tooltip reads hovered_id == 0 (or
            // the id of whatever sits beneath its frame) on both sides
            // of a scroll or rebuild, so gating this on a hover
            // TRANSITION let content slide out from under the hold
            // while the tooltip stayed pinned to a pointer that no
            // longer touched it. Still inside the current frame — or
            // still on the owner — keeps the hold and re-seeds the
            // corridor apex; moved out breaks it on this reconcile
            // itself, with the usual pointer-hide warmth and
            // deliberately NO transit corridor: the content moved, not
            // the pointer, and a corridor hold here would let
            // continuous scrolls or rebuilds re-arm the bounded grace
            // forever under a stationary pointer.
            var held_released = false;
            if (view.canvas_widget_tooltip_policy != null) {
                const facts: u16 = @as(u16, @intFromBool(view.canvas_tooltip_shown_id != 0)) |
                    (@as(u16, @intFromBool(view.canvas_tooltip_shown_from_focus)) << 1) |
                    (@as(u16, @intFromBool(next_hovered_id != 0 and next_hovered_id == view.canvas_tooltip_shown_owner_id)) << 2) |
                    (@as(u16, @intFromBool(canvasTooltipShownContentContains(view, effective_point))) << 3);
                const actions = compiledCanvasTooltipPointerActions(view, 4, facts, 11);
                if ((actions & 1) != 0) view.canvas_tooltip_transit_deadline_ns = 0;
                if ((actions & 2) != 0) view.canvas_tooltip_pointer_from = effective_point;
                if ((actions & 8) != 0) {
                    hideShownCanvasTooltipWithWarmth(view, canvasRenderAnimationStartNsForView(view));
                    try commitCanvasTooltipVisibility(self, view_index);
                    held_released = true;
                }
            } else if (view.canvas_tooltip_shown_id != 0 and !view.canvas_tooltip_shown_from_focus) {
                const on_owner = next_hovered_id != 0 and next_hovered_id == view.canvas_tooltip_shown_owner_id;
                if (on_owner or canvasTooltipShownContentContains(view, effective_point)) {
                    view.canvas_tooltip_pointer_from = effective_point;
                    view.canvas_tooltip_transit_deadline_ns = 0;
                } else {
                    hideShownCanvasTooltipWithWarmth(view, canvasRenderAnimationStartNsForView(view));
                    try commitCanvasTooltipVisibility(self, view_index);
                    held_released = true;
                }
            }

            // 4. Transition resolution. Scroll transitions run
            // point-blind (no corridor — see the mode doc above);
            // adoption's pass the stored point through.
            const adoption = cause == .adoption;
            const transition_point: ?geometry.PointF = if (canvasTooltipReconcileNeeded(view, .adoption_point, @intFromBool(adoption), adoption)) effective_point else null;
            const hover_changed = next_hovered_id != previous_hovered_id;
            const transition_facts: u8 = @as(u8, @intFromBool(hover_changed)) |
                (@as(u8, @intFromBool(held_released)) << 1) |
                (@as(u8, @intFromBool(next_hovered_id != 0)) << 2);
            if (canvasTooltipReconcileNeeded(view, .moved_hover, transition_facts, hover_changed or (held_released and next_hovered_id != 0))) {
                try updateCanvasTooltipIntentForHoverChange(self, view_index, next_hovered_id, transition_point);
            }
            // Binding-change step, adoption only: the transition gate
            // above sees HOVER deltas and the prune sees dead
            // REGISTERS, so a rebuild that mounts, replaces, rekeys, or
            // reparents a tooltip beneath an owner whose own ID stayed
            // put slips past both — the new tooltip could never arm
            // until the pointer left and re-entered. Compare the
            // pre-adoption snapshot's owned-tooltip IDs against the
            // adopted tree and step the machine for a changed binding.
            //
            // The matrix (mount/replace/rekey x hovered/focused x
            // armed/shown):
            //   - HOVERED owner, tooltip MOUNTED (owned none before):
            //     no register existed, so the prune had nothing to do —
            //     arm a FRESH dwell here. Mounting mid-hover must not
            //     insta-show: the dwell IS the intent filter, and a
            //     rebuild proves nothing about the user.
            //   - HOVERED owner, tooltip REPLACED/REKEYED/REPARENTED
            //     while ARMED or SHOWN: the transactional prune already
            //     reset the old register (its binding died — owner no
            //     longer resolves to that tooltip) and closed the warm
            //     window with it; the pre-diff stamp reported a shown
            //     tooltip's hide honestly. This step only re-earns the
            //     NEW tooltip per the hover rule: a fresh dwell.
            //   - HOVERED owner, tooltip UNMOUNTED: entirely the
            //     prune's case (armed disarms, shown hides); the
            //     zero-ID guard below leaves nothing to arm.
            //   - FOCUS-VISIBLE owner (keyboard provenance only): a
            //     newly bound tooltip reveals IMMEDIATELY — focus is
            //     the user's standing intent, and the focus reveal
            //     exists precisely so keyboard users never race a
            //     pointer timing (shadcn's Base UI-backed default:
            //     instant open on focus-visible). Replace/rekey under
            //     a focus-SHOWN tooltip: the prune hid the old, this
            //     reveals the new.
            //   - Both standing on ONE owner: hover arms first, then
            //     the focus step reveals and clears the now-redundant
            //     dwell (focus re-affirms; blur owns the hide).
            //
            // Warm window: a binding change is not a pointer sweep, so
            // no NEW warmth is minted here. Delegating to the normal
            // hover-change step follows the existing warm semantics
            // exactly: replace/rekey never warm-shows (the prune
            // closed the window when it killed the old binding), while
            // a plain MOUNT under warmth genuinely earned by prior
            // pointer activity keeps the instant-show courtesy.
            switch (cause) {
                .adoption => |bindings| {
                    const owner_facts: u8 = @as(u8, @intFromBool(bindings.hovered_owner_id != 0)) |
                        (@as(u8, @intFromBool(next_hovered_id == bindings.hovered_owner_id)) << 1);
                    if (canvasTooltipReconcileNeeded(view, .hover_binding_owner, owner_facts, bindings.hovered_owner_id != 0 and next_hovered_id == bindings.hovered_owner_id)) {
                        const adopted_tooltip_id = view.canvasWidgetOwnedTooltipIdForOwner(next_hovered_id);
                        const binding_facts: u8 = @as(u8, @intFromBool(adopted_tooltip_id != 0)) |
                            (@as(u8, @intFromBool(adopted_tooltip_id != bindings.hovered_tooltip_id)) << 1);
                        if (canvasTooltipReconcileNeeded(view, .changed_binding, binding_facts, adopted_tooltip_id != 0 and adopted_tooltip_id != bindings.hovered_tooltip_id)) {
                            try updateCanvasTooltipIntentForHoverChange(self, view_index, next_hovered_id, transition_point);
                        }
                    }
                    try reconcileCanvasTooltipIntentForAdoptedFocusBinding(self, view_index, bindings);
                },
                .scroll => {},
            }
            // Whichever position drove this reconcile re-seeds the
            // corridor apex for whatever the step armed or warm-showed,
            // so a later leave fans out from the truth.
            const reseed_facts: u8 = @as(u8, @intFromBool(next_hovered_id != 0)) |
                (@as(u8, @intFromBool(view.canvas_tooltip_armed_owner_id == next_hovered_id)) << 1) |
                (@as(u8, @intFromBool(view.canvas_tooltip_shown_owner_id == next_hovered_id)) << 2) |
                (@as(u8, @intFromBool(view.canvas_tooltip_shown_from_focus)) << 3);
            if (canvasTooltipReconcileNeeded(view, .reseed, reseed_facts, next_hovered_id != 0 and (view.canvas_tooltip_armed_owner_id == next_hovered_id or
                (view.canvas_tooltip_shown_owner_id == next_hovered_id and !view.canvas_tooltip_shown_from_focus))))
            {
                view.canvas_tooltip_pointer_from = effective_point;
            }
        }

        /// The focus half of the adoption binding-change step: when
        /// the standing KEYBOARD focus-visible owner survived the
        /// rebuild and now owns a DIFFERENT tooltip than it did in the
        /// outgoing tree, reveal the new one immediately through the
        /// normal focus-visible transition. Focus is the user's
        /// standing declared intent — the focus reveal path exists so
        /// keyboard users get hover-revealed content without pointer
        /// timing (shadcn's Base UI-backed instant focus-visible open;
        /// WCAG 1.4.13) — so a tooltip the rebuild bound beneath that
        /// focus inherits the reveal instead of waiting for focus to
        /// leave and return. Guards, in order: no standing keyboard
        /// ring captured (pointer/programmatic provenance never
        /// reveals — the click-focus exclusion), the view lost focus,
        /// the ring moved or was pruned during adoption, or the
        /// binding did not actually change (the byte-identical
        /// rebuild path must stay silent).
        fn reconcileCanvasTooltipIntentForAdoptedFocusBinding(self: *Runtime, view_index: usize, bindings: CanvasTooltipAdoptionBindingSnapshot) anyerror!void {
            const view = &self.views[view_index];
            const owner_facts: u8 = @as(u8, @intFromBool(bindings.focus_visible_owner_id != 0)) |
                (@as(u8, @intFromBool(view.focused)) << 1) |
                (@as(u8, @intFromBool(view.canvas_widget_focus_visible_keyboard)) << 2) |
                (@as(u8, @intFromBool(view.canvas_widget_focus_visible_id == bindings.focus_visible_owner_id)) << 3);
            if (!canvasTooltipReconcileNeeded(view, .focus_binding_owner, owner_facts, bindings.focus_visible_owner_id != 0 and view.focused and view.canvas_widget_focus_visible_keyboard and
                view.canvas_widget_focus_visible_id == bindings.focus_visible_owner_id)) return;
            const adopted_tooltip_id = view.canvasWidgetOwnedTooltipIdForOwner(bindings.focus_visible_owner_id);
            const binding_facts: u8 = @as(u8, @intFromBool(adopted_tooltip_id != 0)) |
                (@as(u8, @intFromBool(adopted_tooltip_id != bindings.focus_visible_tooltip_id)) << 1);
            if (!canvasTooltipReconcileNeeded(view, .changed_binding, binding_facts, adopted_tooltip_id != 0 and adopted_tooltip_id != bindings.focus_visible_tooltip_id)) return;
            try updateCanvasTooltipIntentForFocusVisibleChange(self, view_index, bindings.focus_visible_owner_id);
        }

        /// The anchored-tooltip hover-intent state machine, stepped on
        /// every hover-target transition. Anchored tooltips are
        /// runtime-owned presentation chrome — the model never hears
        /// hover:
        ///   - the pointer reaches a tooltip's trigger: arm the show
        ///     delay (`tooltip-delay`, default the
        ///     `tooltip_show_delay_ms` token) on the recorded clock —
        ///     unless the shared warm window is open or the delay is 0,
        ///     which show immediately;
        ///   - the pointer leaves before the delay fires: disarm, show
        ///     nothing (sweeping a toolbar flashes no tooltips);
        ///   - a SHOWN tooltip's trigger loses the pointer: hide it and
        ///     open the warm window (`tooltip_warm_window_ms`), so the
        ///     neighboring trigger explains itself instantly.
        /// `now` is `canvasRenderAnimationStartNsForView` — the freshest
        /// journaled input/frame timestamp, never a wall clock — so a
        /// recorded sweep replays every show/hide frame byte-identically.
        ///
        /// `point` is the pointer position that produced this
        /// transition, when one exists: it lets a SHOWN tooltip hold
        /// through a move into its own frame or across the anchor gap
        /// (see `updateCanvasTooltipIntentForPointerTravel`). Pass null
        /// for point-blind steps — the scroll paths, which are
        /// deliberately corridor-free — to keep the classic
        /// immediate-hide semantics. (Pointer `.cancel` never reaches
        /// here: it closes the whole pointer conversation through
        /// `closeCanvasTooltipPointerIntent` ahead of the transition
        /// gate.)
        fn updateCanvasTooltipIntentForHoverChange(self: *Runtime, view_index: usize, next_hovered_id: canvas.ObjectId, point: ?geometry.PointF) anyerror!void {
            const view = &self.views[view_index];
            const now_ns = canvasRenderAnimationStartNsForView(view);
            const tooltip_index: ?usize = blk: {
                if (next_hovered_id == 0) break :blk null;
                const hovered_index = view.canvasWidgetNodeIndexById(next_hovered_id) orelse break :blk null;
                break :blk view.canvasWidgetOwnedTooltipIndex(hovered_index);
            };
            const tooltip_id: canvas.ObjectId = if (tooltip_index) |node_index| view.widget_layout_nodes[node_index].widget.id else 0;

            if (view.canvas_widget_tooltip_policy != null) {
                const delay_ns = if (tooltip_index) |i| canvasTooltipShowDelayNs(view.widget_layout_nodes[i].widget, view.widget_tokens) else 0;
                const facts: u16 = @as(u16, @intFromBool(view.canvas_tooltip_shown_id != 0)) |
                    (@as(u16, @intFromBool(view.canvas_tooltip_shown_from_focus)) << 1) |
                    (@as(u16, @intFromBool(tooltip_id != 0)) << 2) |
                    (@as(u16, @intFromBool(view.canvas_tooltip_shown_id == tooltip_id)) << 3) |
                    (@as(u16, @intFromBool(view.canvas_tooltip_armed_id != 0)) << 4) |
                    (@as(u16, @intFromBool(view.canvas_tooltip_armed_id == tooltip_id)) << 5) |
                    (@as(u16, @intFromBool(canvasTooltipShownContentContains(view, point))) << 6) |
                    (@as(u16, @intFromBool(canvasTooltipTravelRegionContains(view, point))) << 7) |
                    (@as(u16, @intFromBool(canvasTooltipIntentActionAllowed(self, view_index))) << 8) |
                    (@as(u16, @intFromBool(delay_ns == 0)) << 9) |
                    (@as(u16, @intFromBool(now_ns < view.canvas_tooltip_warm_until_ns)) << 10) |
                    (@as(u16, @intFromBool(canvasTooltipWarmWindowNs(view.widget_tokens) != 0)) << 11);
                const actions = compiledCanvasTooltipPointerActions(view, 0, facts, 15);
                if ((actions & (4 | 8)) != 0 and (tooltip_id == 0 or !canvasTooltipIntentActionAllowed(self, view_index)))
                    @panic("ineligible compiled tooltip pointer reveal");
                if ((actions & 2) != 0) hideShownCanvasTooltipWithWarmth(view, now_ns);
                if ((actions & 1) != 0) clearCanvasTooltipArm(view);
                if ((actions & 4) != 0) {
                    view.canvas_tooltip_shown_id = tooltip_id;
                    view.canvas_tooltip_shown_owner_id = next_hovered_id;
                    view.canvas_tooltip_shown_from_focus = false;
                    clearCanvasTooltipArm(view);
                    view.canvas_tooltip_transit_deadline_ns = 0;
                    if (point) |value| view.canvas_tooltip_pointer_from = value;
                } else if ((actions & 8) != 0) {
                    view.canvas_tooltip_armed_id = tooltip_id;
                    view.canvas_tooltip_armed_owner_id = next_hovered_id;
                    view.canvas_tooltip_deadline_ns = now_ns + delay_ns;
                    if (point) |value| view.canvas_tooltip_pointer_from = value;
                }
                if ((actions & (2 | 4)) != 0) try commitCanvasTooltipVisibility(self, view_index);
                return;
            }
            var shown_changed = false;
            // The pointer sitting inside the shown tooltip's own frame
            // holds it open (WCAG 1.4.13: hover-revealed content must be
            // hoverable; Base UI tooltips default `hoverable`). The
            // tooltip stays OUT of hit-testing — it is presentation
            // chrome, and claiming hover or presses would put a
            // non-interactive surface into interaction routing and the
            // a11y tree's hover story — so the hold is a geometric test
            // against the shown frame here in the intent machine.
            const held_by_content = canvasTooltipShownContentContains(view, point);
            // A FOCUS-shown tooltip is held by the keyboard, not the
            // pointer: hover leaving some other widget must not tear it
            // down (the shadcn/Base UI focus-open holds through pointer
            // traffic). Only the focus path — or a completed pointer
            // intent below, which takes over the single shown slot —
            // moves it.
            if (view.canvas_tooltip_shown_id != 0 and view.canvas_tooltip_shown_id != tooltip_id and !view.canvas_tooltip_shown_from_focus) {
                // Crossing the anchor gap: a leave whose pointer is still
                // inside the transit corridor keeps the tooltip up (the
                // travel step opens the bounded grace); one that owns a
                // DIFFERENT tooltip transfers immediately (the warm-window
                // sweep), and everything else hides on the spot.
                const held_in_transit = tooltip_id == 0 and canvasTooltipTravelRegionContains(view, point);
                if (!held_by_content and !held_in_transit) {
                    hideShownCanvasTooltipWithWarmth(view, now_ns);
                    shown_changed = true;
                }
            }
            if (view.canvas_tooltip_armed_id != 0 and view.canvas_tooltip_armed_id != tooltip_id) {
                view.canvas_tooltip_armed_id = 0;
                view.canvas_tooltip_armed_owner_id = 0;
                view.canvas_tooltip_deadline_ns = 0;
            }
            if (tooltip_index) |node_index| {
                // Hover reached through the shown tooltip's frame belongs
                // to the tooltip, not to whatever sits beneath it: never
                // arm (or warm-show) a trigger the pointer is not
                // actually on. And an inactive app or a non-key window
                // arms and reveals nothing at all (see
                // canvasTooltipIntentActionAllowed) — hover reaches
                // non-key windows on always-active-tracking hosts, and
                // the adoption binding-reconcile funnels through here
                // even mid-deactivation; the hide/disarm arms above
                // deliberately stay ungated.
                if (view.canvas_tooltip_shown_id != tooltip_id and tooltip_id != 0 and !held_by_content and
                    canvasTooltipIntentActionAllowed(self, view_index))
                {
                    const delay_ns = canvasTooltipShowDelayNs(view.widget_layout_nodes[node_index].widget, view.widget_tokens);
                    if (delay_ns == 0 or now_ns < view.canvas_tooltip_warm_until_ns) {
                        view.canvas_tooltip_shown_id = tooltip_id;
                        view.canvas_tooltip_shown_owner_id = next_hovered_id;
                        view.canvas_tooltip_shown_from_focus = false;
                        view.canvas_tooltip_armed_id = 0;
                        view.canvas_tooltip_armed_owner_id = 0;
                        view.canvas_tooltip_deadline_ns = 0;
                        view.canvas_tooltip_transit_deadline_ns = 0;
                        if (point) |value| view.canvas_tooltip_pointer_from = value;
                        shown_changed = true;
                    } else if (view.canvas_tooltip_armed_id != tooltip_id) {
                        view.canvas_tooltip_armed_id = tooltip_id;
                        view.canvas_tooltip_armed_owner_id = next_hovered_id;
                        view.canvas_tooltip_deadline_ns = now_ns + delay_ns;
                        // Seed the transit apex at arm time: a dwell that
                        // completes on the frame clock has no pointer
                        // position of its own, and the corridor for the
                        // eventual leave must fan out from a point that
                        // was really on the trigger.
                        if (point) |value| view.canvas_tooltip_pointer_from = value;
                    }
                }
            }
            if (shown_changed) try commitCanvasTooltipVisibility(self, view_index);
        }

        /// The travel half of hoverable tooltip content, stepped on
        /// EVERY pointer move while a pointer-shown tooltip is up (the
        /// hover-change step alone cannot see moves that stay on one
        /// hover target while crossing the anchor gap or the tooltip's
        /// frame, because the tooltip is deliberately not hit-tested):
        ///   - on the owning trigger or inside the shown tooltip's
        ///     frame: held — remember the position as the corridor apex
        ///     and close any running transit;
        ///   - outside both but inside the transit corridor (the convex
        ///     fan from the apex to the trigger and tooltip frames —
        ///     Base UI's safe-polygon shape): keep the tooltip up and
        ///     re-arm the bounded deadline, so a slow deliberate
        ///     crossing never races a timer (WCAG 1.4.13) while a
        ///     pointer that parks in the gap still resolves on the
        ///     frame clock, replay-deterministically;
        ///   - outside the corridor: hide with the usual pointer-hide
        ///     warm window.
        /// The safe-polygon corridor was chosen over a pure transit
        /// time window because it keeps every motion AWAY from the
        /// tooltip hiding on the move itself — the pre-hoverable
        /// semantics tests and recorded sessions pin — and holds only
        /// motion that is honestly en route to the content; the
        /// deadline bounds it so replay and long-idle behavior stay
        /// deterministic (Base UI's safe polygon is unbounded).
        fn updateCanvasTooltipIntentForPointerTravel(self: *Runtime, view_index: usize, next_hovered_id: canvas.ObjectId, point: geometry.PointF) anyerror!void {
            const view = &self.views[view_index];
            if (view.canvas_widget_tooltip_policy != null) {
                const facts: u16 = @as(u16, @intFromBool(view.canvas_tooltip_shown_id != 0)) |
                    (@as(u16, @intFromBool(view.canvas_tooltip_shown_from_focus)) << 1) |
                    (@as(u16, @intFromBool(next_hovered_id != 0 and next_hovered_id == view.canvas_tooltip_shown_owner_id)) << 2) |
                    (@as(u16, @intFromBool(canvasTooltipShownContentContains(view, point))) << 3) |
                    (@as(u16, @intFromBool(canvasTooltipTravelRegionContains(view, point))) << 4);
                const actions = compiledCanvasTooltipPointerActions(view, 1, facts, 15);
                if ((actions & 1) != 0) view.canvas_tooltip_transit_deadline_ns = 0;
                if ((actions & 2) != 0) view.canvas_tooltip_pointer_from = point;
                if ((actions & 4) != 0) view.canvas_tooltip_transit_deadline_ns = canvasRenderAnimationStartNsForView(view) + tooltip_transit_grace_ms * std.time.ns_per_ms;
                if ((actions & 8) != 0) {
                    hideShownCanvasTooltipWithWarmth(view, canvasRenderAnimationStartNsForView(view));
                    try commitCanvasTooltipVisibility(self, view_index);
                }
                return;
            }
            if (view.canvas_tooltip_shown_id == 0 or view.canvas_tooltip_shown_from_focus) {
                view.canvas_tooltip_transit_deadline_ns = 0;
                return;
            }
            const now_ns = canvasRenderAnimationStartNsForView(view);
            const on_owner = next_hovered_id != 0 and next_hovered_id == view.canvas_tooltip_shown_owner_id;
            if (on_owner or canvasTooltipShownContentContains(view, point)) {
                view.canvas_tooltip_pointer_from = point;
                view.canvas_tooltip_transit_deadline_ns = 0;
                return;
            }
            if (canvasTooltipTravelRegionContains(view, point)) {
                view.canvas_tooltip_transit_deadline_ns = now_ns + tooltip_transit_grace_ms * std.time.ns_per_ms;
                return;
            }
            hideShownCanvasTooltipWithWarmth(view, now_ns);
            try commitCanvasTooltipVisibility(self, view_index);
        }

        /// The existing callback copies the borrowed result before another
        /// compiled call; neither input nor output escapes or resets the cycle.
        fn compiledCanvasTooltipPointerActions(view: anytype, cause: u8, facts: u16, allowed: u8) u8 {
            const request = [4]u8{ 25, cause, @truncate(facts), @truncate(facts >> 8) };
            var output: [1]u8 = undefined;
            if (view.canvas_widget_tooltip_policy.?(&request, &output) != output.len or (output[0] & ~allowed) != 0)
                @panic("invalid compiled tooltip pointer result");
            return output[0];
        }

        fn clearCanvasTooltipArm(view: anytype) void {
            view.canvas_tooltip_armed_id = 0;
            view.canvas_tooltip_armed_owner_id = 0;
            view.canvas_tooltip_deadline_ns = 0;
        }

        /// Hide the pointer-shown tooltip and open the shared warm
        /// window — the one pointer-hide shape every path shares. Any
        /// in-flight transit grace dies with the tooltip it was holding.
        fn hideShownCanvasTooltipWithWarmth(view: anytype, now_ns: u64) void {
            view.canvas_tooltip_shown_id = 0;
            view.canvas_tooltip_shown_owner_id = 0;
            view.canvas_tooltip_shown_from_focus = false;
            view.canvas_tooltip_warm_until_ns = now_ns + canvasTooltipWarmWindowNs(view.widget_tokens);
            view.canvas_tooltip_transit_deadline_ns = 0;
        }

        /// Whether `point` sits inside the SHOWN tooltip's own frame —
        /// the hoverable-content test. Null points (cancel, point-blind
        /// scroll steps) never hold.
        fn canvasTooltipShownContentContains(view: anytype, point: ?geometry.PointF) bool {
            const value = point orelse return false;
            if (view.canvas_tooltip_shown_id == 0 or view.canvas_tooltip_shown_from_focus) return false;
            const node_index = view.canvasWidgetNodeIndexById(view.canvas_tooltip_shown_id) orelse return false;
            return view.widget_layout_nodes[node_index].frame.containsPoint(value);
        }

        /// Whether `point` sits inside the transit corridor between the
        /// pointer's last held position and the shown tooltip: the
        /// convex fan from the apex to the tooltip's frame plus the fan
        /// back to the owning trigger's frame (so content-to-trigger
        /// returns cross the same gap). This is Base UI's safe-polygon
        /// shape, evaluated against journaled pointer positions only.
        fn canvasTooltipTravelRegionContains(view: anytype, point: ?geometry.PointF) bool {
            const value = point orelse return false;
            if (view.canvas_tooltip_shown_id == 0 or view.canvas_tooltip_shown_from_focus) return false;
            const apex = view.canvas_tooltip_pointer_from;
            if (view.canvasWidgetNodeIndexById(view.canvas_tooltip_shown_id)) |node_index| {
                if (canvasTooltipTravelFanContains(apex, view.widget_layout_nodes[node_index].frame, value)) return true;
            }
            if (view.canvasWidgetNodeIndexById(view.canvas_tooltip_shown_owner_id)) |node_index| {
                if (canvasTooltipTravelFanContains(apex, view.widget_layout_nodes[node_index].frame, value)) return true;
            }
            return false;
        }

        /// Point-in-convex-hull for the fan from `apex` over `rect`:
        /// the rect itself plus the four apex-to-adjacent-corner
        /// triangles cover exactly the hull of {apex} ∪ rect.
        fn canvasTooltipTravelFanContains(apex: geometry.PointF, rect: geometry.RectF, point: geometry.PointF) bool {
            if (rect.containsPoint(point)) return true;
            const corners = [4]geometry.PointF{
                .{ .x = rect.x, .y = rect.y },
                .{ .x = rect.maxX(), .y = rect.y },
                .{ .x = rect.maxX(), .y = rect.maxY() },
                .{ .x = rect.x, .y = rect.maxY() },
            };
            inline for (0..4) |index| {
                if (canvasTooltipPointInTriangle(point, apex, corners[index], corners[(index + 1) % 4])) return true;
            }
            return false;
        }

        /// Degeneracy threshold for the corridor fan's triangles, in
        /// CANVAS POINTS — the same logical-point scale every corridor
        /// coordinate (pointer positions, widget frames) is measured
        /// in, so the tolerance means the same thing at every display
        /// scale factor. A triangle whose apex sits within half a
        /// point of the line through its other two vertices is a
        /// sliver no pointer path could meaningfully travel through:
        /// treating it as degenerate loses no honest corridor area,
        /// while the exact-collinear case (the apex parked precisely
        /// on a tooltip edge's line) stops reading as "contains the
        /// whole infinite line".
        const tooltip_corridor_epsilon: f32 = 0.5;

        /// Sign-consistency point-in-triangle (boundary counts as
        /// inside). Degenerate triangles get an explicit guard: when
        /// the apex lands on (or within the epsilon of) the line
        /// through the rect edge, ALL THREE cross products are ~0 for
        /// every point collinear with the collapsed triangle, so the
        /// bare sign test held the corridor open along the entire
        /// infinite line — motion arbitrarily far along it kept
        /// re-arming the transit grace and the tooltip never closed. A
        /// collapsed triangle contains only its boundary SEGMENTS
        /// (between its actual vertices), never the line beyond them.
        fn canvasTooltipPointInTriangle(p: geometry.PointF, a: geometry.PointF, b: geometry.PointF, c: geometry.PointF) bool {
            // |cross(c, a, b)| is twice the triangle's area — base
            // edge times the apex's height over it. Comparing its
            // square against epsilon² · longest-edge² asks "is the
            // triangle thinner than the epsilon over its LONGEST
            // base?", which is scale-honest for slivers of any length
            // (a flat epsilon on the area would misclassify long thin
            // fans whose area grows with the base).
            const area_x2 = canvasTooltipCross(c, a, b);
            const longest_sq = @max(
                canvasTooltipDistanceSq(a, b),
                @max(canvasTooltipDistanceSq(b, c), canvasTooltipDistanceSq(c, a)),
            );
            if (area_x2 * area_x2 <= tooltip_corridor_epsilon * tooltip_corridor_epsilon * longest_sq) {
                return canvasTooltipPointOnSegment(p, a, b) or
                    canvasTooltipPointOnSegment(p, b, c) or
                    canvasTooltipPointOnSegment(p, c, a);
            }
            const d1 = canvasTooltipCross(p, a, b);
            const d2 = canvasTooltipCross(p, b, c);
            const d3 = canvasTooltipCross(p, c, a);
            const has_neg = d1 < 0 or d2 < 0 or d3 < 0;
            const has_pos = d1 > 0 or d2 > 0 or d3 > 0;
            return !(has_neg and has_pos);
        }

        /// Whether `p` lies on the segment [a, b] — between the actual
        /// endpoints, within the corridor epsilon perpendicular to it —
        /// the only containment a collapsed fan triangle keeps.
        fn canvasTooltipPointOnSegment(p: geometry.PointF, a: geometry.PointF, b: geometry.PointF) bool {
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const len_sq = dx * dx + dy * dy;
            if (len_sq == 0) {
                // The segment itself collapsed to a point.
                return canvasTooltipDistanceSq(p, a) <= tooltip_corridor_epsilon * tooltip_corridor_epsilon;
            }
            // Perpendicular distance: |cross| = distance · |b - a|.
            const cross = canvasTooltipCross(p, a, b);
            if (cross * cross > tooltip_corridor_epsilon * tooltip_corridor_epsilon * len_sq) return false;
            // Projection onto the segment stays within its endpoints.
            const dot = (p.x - a.x) * dx + (p.y - a.y) * dy;
            return dot >= 0 and dot <= len_sq;
        }

        fn canvasTooltipDistanceSq(a: geometry.PointF, b: geometry.PointF) f32 {
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            return dx * dx + dy * dy;
        }

        fn canvasTooltipCross(p: geometry.PointF, a: geometry.PointF, b: geometry.PointF) f32 {
            return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
        }

        /// The armed show delay fires on the presented frame's RECORDED
        /// timestamp (never a wall clock) — the layout-tween discipline —
        /// so session replay reproduces the exact frame a dwell's tooltip
        /// appears on. The frame pump in planCanvasFrameForView keeps
        /// frames coming while a delay is armed.
        pub fn advanceCanvasTooltipIntentForFrame(self: *Runtime, view_index: usize, timestamp_ns: u64) anyerror!void {
            const view = &self.views[view_index];
            if (view.canvas_widget_tooltip_policy != null) {
                const allowed = canvasTooltipIntentActionAllowed(self, view_index);
                const facts: u16 = @as(u16, @intFromBool(allowed)) |
                    (@as(u16, @intFromBool(view.canvas_tooltip_shown_id != 0)) << 1) |
                    (@as(u16, @intFromBool(view.canvas_tooltip_shown_from_focus)) << 2) |
                    (@as(u16, @intFromBool(view.canvas_tooltip_transit_deadline_ns != 0 and timestamp_ns >= view.canvas_tooltip_transit_deadline_ns)) << 3);
                const expiry = compiledCanvasTooltipPointerActions(view, 2, facts, 3);
                if ((expiry & 1) != 0) {
                    clearCanvasTooltipArm(view);
                    view.canvas_tooltip_transit_deadline_ns = 0;
                    return;
                }
                if ((expiry & 2) != 0) {
                    hideShownCanvasTooltipWithWarmth(view, timestamp_ns);
                    try commitCanvasTooltipVisibility(self, view_index);
                }
                const promote_facts: u16 = @as(u16, @intFromBool(view.canvas_tooltip_armed_id != 0)) |
                    (@as(u16, @intFromBool(timestamp_ns >= view.canvas_tooltip_deadline_ns)) << 1);
                if (compiledCanvasTooltipPointerActions(view, 3, promote_facts, 1) != 0) {
                    if (!allowed or view.canvas_tooltip_armed_id == 0 or timestamp_ns < view.canvas_tooltip_deadline_ns)
                        @panic("ineligible compiled tooltip deadline promotion");
                    view.canvas_tooltip_shown_id = view.canvas_tooltip_armed_id;
                    view.canvas_tooltip_shown_owner_id = view.canvas_tooltip_armed_owner_id;
                    view.canvas_tooltip_shown_from_focus = false;
                    clearCanvasTooltipArm(view);
                    view.canvas_tooltip_transit_deadline_ns = 0;
                    try commitCanvasTooltipVisibility(self, view_index);
                }
                return;
            }
            // A suppressed view promotes nothing: with the arm paths
            // gated on the same predicate and both suppression edges
            // (app deactivation, window key-loss) resetting the armed
            // registers, a pending dwell here should be unreachable —
            // but the promote IS a reveal, so it honors the same gate,
            // and it DISARMS rather than defers (a deferred deadline in
            // the past would fire on the first frame after re-key: a
            // spontaneous reveal, which re-activation must never make).
            if (!canvasTooltipIntentActionAllowed(self, view_index)) {
                view.canvas_tooltip_armed_id = 0;
                view.canvas_tooltip_armed_owner_id = 0;
                view.canvas_tooltip_deadline_ns = 0;
                view.canvas_tooltip_transit_deadline_ns = 0;
                return;
            }
            // A transit grace that ran out resolves here, on the same
            // recorded frame clock the show delay fires on: the pointer
            // parked in the corridor without arriving, so the tooltip
            // hides with the usual pointer-hide warmth — a
            // deterministic frame in replay, exactly like the show.
            if (view.canvas_tooltip_shown_id != 0 and !view.canvas_tooltip_shown_from_focus and
                view.canvas_tooltip_transit_deadline_ns != 0 and timestamp_ns >= view.canvas_tooltip_transit_deadline_ns)
            {
                hideShownCanvasTooltipWithWarmth(view, timestamp_ns);
                try commitCanvasTooltipVisibility(self, view_index);
            }
            if (view.canvas_tooltip_armed_id == 0) return;
            if (timestamp_ns < view.canvas_tooltip_deadline_ns) return;
            view.canvas_tooltip_shown_id = view.canvas_tooltip_armed_id;
            view.canvas_tooltip_shown_owner_id = view.canvas_tooltip_armed_owner_id;
            view.canvas_tooltip_shown_from_focus = false;
            view.canvas_tooltip_armed_id = 0;
            view.canvas_tooltip_armed_owner_id = 0;
            view.canvas_tooltip_deadline_ns = 0;
            view.canvas_tooltip_transit_deadline_ns = 0;
            try commitCanvasTooltipVisibility(self, view_index);
        }

        /// Pointer-down resets the WHOLE intent machine: a press on the
        /// armed trigger cancels the pending reveal (no tooltip mid- or
        /// post-activation), a press on a shown tooltip's trigger
        /// dismisses it, and the warm window closes with it — an
        /// activated control has explained itself, so the post-click
        /// hover must earn the full delay again instead of instantly
        /// re-showing. This is shadcn's Base UI-backed default (a
        /// trigger press closes its tooltip) and the platform norm —
        /// macOS help tags vanish on any click. Any-press semantics are
        /// deliberate: a down elsewhere has already moved hover or is
        /// moving focus off the trigger, so the broad reset never fights
        /// the narrower paths, and it keeps window-drag and capture
        /// corners honest.
        /// The view-blur seam: a view that stops being FOCUSED drops
        /// its whole tooltip conversation (see the `.view_blur` arm of
        /// the choke point — the focus-shown tooltip's blur-hides
        /// contract, shadcn's Base UI-backed default, extended to the
        /// VIEW). Both focus seams call this: per-view focus moves
        /// (setFocusedView, from input and from the focus commands) and
        /// window-level focus loss (clearFocusedView).
        pub fn resetCanvasTooltipIntentForViewBlur(self: *Runtime, view_index: usize) anyerror!void {
            try reconcileCanvasTooltipIntent(self, view_index, .view_blur);
        }

        /// The window key-loss seam: a window that stops being the
        /// focused (key) window drops the tooltip conversation in EVERY
        /// one of its views — the same `.view_blur` semantics as a
        /// per-view focus move, WITHOUT touching `view.focused` (the
        /// per-window focus memory survives key-loss so focus returns
        /// where it was when the window re-keys; macOS keeps a
        /// non-key window's first responder the same way). A tooltip is
        /// transient explanation for a conversation the user just left
        /// with the whole window: keeping one painted would also keep
        /// its semantics node claiming visible in the a11y tree of a
        /// window that no longer hears the keyboard.
        /// `canvas_last_pointer_position` deliberately survives, like
        /// every `.view_blur`: pointer truth belongs to the pointer
        /// channel. A host whose hover delivery is key-window-scoped
        /// (the macOS tracking areas are) announces the stream's end
        /// with its own pointer cancel, which clears the store through
        /// the existing cause; a host that keeps hovering non-key
        /// windows keeps the store truthful for point-blind
        /// re-hit-tests. Re-keying reveals nothing by construction —
        /// both reveal paths are transition-edge-triggered (hover
        /// change, focus-visible arrival) and a key gain replays
        /// neither.
        pub fn resetCanvasTooltipIntentForWindowKeyLoss(self: *Runtime, window_id: platform.WindowId) anyerror!void {
            for (0..self.view_count) |view_index| {
                if (self.views[view_index].window_id != window_id) continue;
                try reconcileCanvasTooltipIntent(self, view_index, .view_blur);
            }
        }

        /// The app-deactivation seam: the whole app resigning active is
        /// key-loss for every window at once — every canvas view in
        /// every window drops its tooltip conversation (focus-shown and
        /// pointer-owned alike; both the keyboard and the pointer
        /// conversation ended with the app). Reactivation reveals
        /// nothing for the same edge-trigger reason as re-keying above.
        pub fn resetCanvasTooltipIntentForAppDeactivation(self: *Runtime) anyerror!void {
            for (0..self.view_count) |view_index| {
                try reconcileCanvasTooltipIntent(self, view_index, .view_blur);
            }
        }

        /// The consumed-pointer seam, keyed by the raw input's view
        /// identity: pointer-carrying inputs that never reach the
        /// widget interaction pipeline — the secondary-button stream
        /// consumed by the context-menu gesture and primary downs
        /// consumed by a window-drag region. EVERY such event still
        /// feeds the choke point: position bookkeeping happens even
        /// when the interaction path early-returned (a later
        /// point-blind reconcile must hit-test where the pointer really
        /// is), a consumed down still dismisses ("pointer-down
        /// dismisses" is documented for ANY down), and a consumed
        /// cancel is still the pointer leaving the view.
        pub fn reconcileCanvasTooltipIntentForConsumedPointerInput(self: *Runtime, input_event: GpuSurfaceInputEvent) anyerror!void {
            const index = runtimeFindViewIndex(self, input_event.window_id, input_event.label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;
            const cause: CanvasTooltipReconcileCause = switch (input_event.kind) {
                .pointer_cancel => .pointer_cancel,
                .pointer_down, .pointer_up, .pointer_move, .pointer_drag => .{ .consumed_pointer = .{
                    .point = geometry.PointF.init(input_event.x, input_event.y),
                    .down = input_event.kind == .pointer_down,
                } },
                else => return,
            };
            try reconcileCanvasTooltipIntent(self, index, cause);
        }

        fn updateCanvasTooltipIntentForPress(self: *Runtime, view_index: usize) anyerror!void {
            const view = &self.views[view_index];
            if (view.applyCompiledCanvasTooltipIntent(.press, 0, 0, false)) |changed| {
                if (changed) try commitCanvasTooltipVisibility(self, view_index);
                return;
            }
            view.canvas_tooltip_armed_id = 0;
            view.canvas_tooltip_armed_owner_id = 0;
            view.canvas_tooltip_deadline_ns = 0;
            view.canvas_tooltip_warm_until_ns = 0;
            view.canvas_tooltip_transit_deadline_ns = 0;
            if (view.canvas_tooltip_shown_id == 0) return;
            view.canvas_tooltip_shown_id = 0;
            view.canvas_tooltip_shown_owner_id = 0;
            view.canvas_tooltip_shown_from_focus = false;
            try commitCanvasTooltipVisibility(self, view_index);
        }

        /// Keyboard FOCUS-VISIBLE reaching a tooltip-owning trigger
        /// reveals its tooltip IMMEDIATELY — keyboard navigation is
        /// deliberate, so there is no dwell to prove intent (shadcn's
        /// Base UI-backed default: tooltips open instantly on keyboard
        /// focus, and WCAG 1.4.13 wants hover/focus-revealed content
        /// reachable without pointer timing). Focus moving on (or
        /// clearing) hides a focus-shown tooltip just as immediately,
        /// and deliberately WITHOUT opening the pointer's warm window:
        /// warmth is a pointer-sweep courtesy, and tabbing through a
        /// toolbar should not make later hovers instant. Only the
        /// keyboard focus path calls this — pointer-established
        /// focus-visible (an editable's caret contract) keeps tooltips
        /// on the hover-intent path, mirroring Base UI's focus-visible
        /// guard against click-focus opens.
        fn updateCanvasTooltipIntentForFocusVisibleChange(self: *Runtime, view_index: usize, focus_visible_id: canvas.ObjectId) anyerror!void {
            const view = &self.views[view_index];
            const tooltip_index: ?usize = blk: {
                if (focus_visible_id == 0) break :blk null;
                const focused_index = view.canvasWidgetNodeIndexById(focus_visible_id) orelse break :blk null;
                break :blk view.canvasWidgetOwnedTooltipIndex(focused_index);
            };
            const tooltip_id: canvas.ObjectId = if (tooltip_index) |node_index| view.widget_layout_nodes[node_index].widget.id else 0;

            if (view.applyCompiledCanvasTooltipIntent(.focus, tooltip_id, focus_visible_id, canvasTooltipIntentActionAllowed(self, view_index))) |changed| {
                if (changed) try commitCanvasTooltipVisibility(self, view_index);
                return;
            }
            var shown_changed = false;
            if (view.canvas_tooltip_shown_id != 0 and view.canvas_tooltip_shown_from_focus and view.canvas_tooltip_shown_id != tooltip_id) {
                view.canvas_tooltip_shown_id = 0;
                view.canvas_tooltip_shown_owner_id = 0;
                view.canvas_tooltip_shown_from_focus = false;
                shown_changed = true;
            }
            // The focus reveal is gated exactly like the hover arm: an
            // inactive app or a non-key window reveals nothing (the
            // adoption focus-binding reconcile funnels through here, so
            // a rebuild FROM the deactivation callback that binds a
            // tooltip beneath the retained keyboard ring stays silent).
            // The PROVENANCE register itself is untouched — it must
            // survive so a genuine binding change under a later ACTIVE
            // adoption still reveals; the hide half above also stays
            // ungated.
            if (tooltip_id != 0 and canvasTooltipIntentActionAllowed(self, view_index)) {
                if (view.canvas_tooltip_shown_id != tooltip_id) {
                    view.canvas_tooltip_shown_id = tooltip_id;
                    shown_changed = true;
                }
                // Focus re-affirms an already pointer-shown tooltip too:
                // the keyboard now holds it, so pointer leave (which
                // opens the warm window) no longer hides it — blur will.
                // Any pointer transit grace dies with the handover.
                view.canvas_tooltip_shown_owner_id = focus_visible_id;
                view.canvas_tooltip_shown_from_focus = true;
                view.canvas_tooltip_transit_deadline_ns = 0;
                // A pending pointer dwell for the SAME tooltip is
                // redundant now; a dwell on another trigger keeps
                // running (the pointer's own intent may still complete
                // and take over the shown slot — last intent wins).
                if (view.canvas_tooltip_armed_id == tooltip_id) {
                    view.canvas_tooltip_armed_id = 0;
                    view.canvas_tooltip_armed_owner_id = 0;
                    view.canvas_tooltip_deadline_ns = 0;
                }
            }
            if (shown_changed) try commitCanvasTooltipVisibility(self, view_index);
        }

        /// The programmatic-focus seam — window-default autofocus, the
        /// accessibility `focus` action, automation focus (all funnel
        /// through `focusAutomationCanvasWidget`). Programmatic focus
        /// writes on the pointer contract, so it never reveals and only
        /// releases a focus-owned hold (see the `.programmatic_focus`
        /// arm of the choke point).
        pub fn updateCanvasTooltipIntentForProgrammaticFocusMove(self: *Runtime, view_index: usize) anyerror!void {
            try reconcileCanvasTooltipIntent(self, view_index, .programmatic_focus);
        }

        /// Keyboard activation (Space/Enter on the focused trigger)
        /// dismisses that trigger's armed or shown tooltip and closes
        /// the warm window — the keyboard mirror of the pointer-down
        /// reset above, per shadcn's Base UI-backed default that
        /// keyboard activation counts as a press for close-on-click.
        /// Scoped to the activated trigger's OWN tooltip, and skipped
        /// for editable text targets, where Space/Enter type instead of
        /// activating.
        pub fn updateCanvasTooltipIntentForKeyboardActivation(self: *Runtime, keyboard_event: CanvasWidgetKeyboardEvent) anyerror!void {
            if (keyboard_event.keyboard.phase != .key_down or keyboard_event.keyboard.modifiers.hasNavigationModifier()) return;
            if (!canvas.isWidgetActivationKey(keyboard_event.keyboard.key)) return;
            const target = keyboard_event.target orelse return;
            if (canvas_widget_runtime.canvasWidgetEditableTextKind(target.kind)) return;
            const index = runtimeFindViewIndex(self, keyboard_event.window_id, keyboard_event.view_label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;
            const view = &self.views[index];
            const tooltip_id: canvas.ObjectId = blk: {
                const target_index = view.canvasWidgetNodeIndexById(target.id) orelse break :blk 0;
                const tooltip_index = view.canvasWidgetOwnedTooltipIndex(target_index) orelse break :blk 0;
                break :blk view.widget_layout_nodes[tooltip_index].widget.id;
            };
            if (tooltip_id == 0) return;
            if (view.applyCompiledCanvasTooltipIntent(.activation, tooltip_id, target.id, false)) |changed| {
                if (changed) try commitCanvasTooltipVisibility(self, index);
                return;
            }
            var matched = false;
            if (view.canvas_tooltip_armed_id == tooltip_id) {
                view.canvas_tooltip_armed_id = 0;
                view.canvas_tooltip_armed_owner_id = 0;
                view.canvas_tooltip_deadline_ns = 0;
                matched = true;
            }
            const dismissed_shown = view.canvas_tooltip_shown_id == tooltip_id;
            if (dismissed_shown) {
                view.canvas_tooltip_shown_id = 0;
                view.canvas_tooltip_shown_owner_id = 0;
                view.canvas_tooltip_shown_from_focus = false;
                view.canvas_tooltip_transit_deadline_ns = 0;
                matched = true;
            }
            if (matched) view.canvas_tooltip_warm_until_ns = 0;
            // Explicit dismissal CONSUMES the standing keyboard reveal
            // intent, not just the visible slot. The provenance
            // register (`canvas_widget_focus_visible_keyboard`) exists
            // for exactly one contract — "only rings placed by the
            // keyboard carry the standing reveal intent a later layout
            // adoption may honor" — and its only readers are the two
            // tooltip reveal gates (the adoption binding snapshot's
            // capture and `reconcileCanvasTooltipIntentForAdoptedFocusBinding`).
            // The focus RING renders from `canvas_widget_focus_visible_id`
            // alone, so clearing the register keeps the trigger visibly
            // focus-visible while stopping the activation's own model
            // rebuild — which routinely replaces or rekeys the tooltip —
            // from resurrecting it one frame after this dismissal
            // ("stays down while focus rests on the trigger"). A fresh
            // keyboard ARRIVAL (Tab away and back) re-grants the
            // contract at the one provenance write; the pointer path is
            // untouched — a post-dismissal hover re-earns its dwell.
            if (matched and view.canvas_widget_focus_visible_id == target.id) {
                view.canvas_widget_focus_visible_keyboard = false;
            }
            if (dismissed_shown) try commitCanvasTooltipVisibility(self, index);
        }

        /// Re-stamp anchored-tooltip visibility after an intent
        /// transition and repaint the affected tooltip frames — the
        /// dismissal echo's invalidation shape.
        fn commitCanvasTooltipVisibility(self: *Runtime, view_index: usize) anyerror!void {
            const view = &self.views[view_index];
            var dirty: ?geometry.RectF = null;
            for (view.widget_layout_nodes[0..view.widget_layout_node_count], 0..) |node, node_index| {
                if (node.widget.kind != .tooltip) continue;
                if (!canvas.widgetIsAnchored(node.widget)) continue;
                const hidden = node.widget.id == 0 or node.widget.id != view.canvas_tooltip_shown_id;
                if (node.widget.semantics.hidden == hidden) continue;
                const bounds = view.canvasWidgetDirtyBounds(node_index, node.frame) orelse node.frame;
                dirty = if (dirty) |current| current.unionWith(bounds) else bounds;
            }
            view.applyCanvasTooltipVisibility();
            try view.refreshCanvasWidgetSemantics();
            view.widget_revision += 1;
            try invalidateForCanvasWidgetDirty(self, view_index, dirty orelse view.frame);
        }

        /// Bound on the anchor-gap transit grace, in milliseconds. Each
        /// in-corridor pointer move re-arms it, so it only ever fires
        /// for a pointer PARKED between trigger and tooltip — 400ms of
        /// stillness in a gap a few points wide is abandonment, not
        /// transit. Deliberately a constant, not a theme token: the
        /// corridor's timing is interaction mechanics (like
        /// double-click windows), and Base UI exposes no knob for its
        /// safe polygon either.
        const tooltip_transit_grace_ms: u64 = 400;

        fn canvasTooltipShowDelayNs(widget: canvas.Widget, tokens: canvas.DesignTokens) u64 {
            const delay_ms: u64 = if (widget.tooltip_delay_ms >= 0)
                @intCast(widget.tooltip_delay_ms)
            else
                tokens.metrics.tooltip_show_delay_ms;
            return delay_ms * std.time.ns_per_ms;
        }

        fn canvasTooltipWarmWindowNs(tokens: canvas.DesignTokens) u64 {
            return @as(u64, tokens.metrics.tooltip_warm_window_ms) * std.time.ns_per_ms;
        }

        fn canvasChartHoverIndexForId(self: *Runtime, view_index: usize, hovered_id: canvas.ObjectId, point: geometry.PointF) ?usize {
            if (hovered_id == 0) return null;
            const layout = self.views[view_index].widgetLayoutTree();
            const node = layout.findById(hovered_id) orelse return null;
            var widget = node.widget;
            widget.frame = node.frame;
            return canvas.chartWidgetHoverIndex(widget, self.views[view_index].widget_tokens, point);
        }

        pub fn syncCanvasWidgetCursorForView(self: *Runtime, view_index: usize) anyerror!void {
            if (view_index >= self.view_count) return;
            if (self.views[view_index].kind != .gpu_surface) return;
            try self.options.platform.services.setViewCursor(
                self.views[view_index].window_id,
                self.views[view_index].label,
                self.views[view_index].canvas_widget_cursor,
            );
        }

        /// Mirror the view's window-drag regions to the platform (see
        /// `platform.WindowDragRegion`): recompute from the freshly
        /// retained layout on every install and push only when the
        /// mirror actually changed, so a hit-testing platform
        /// (Windows answering `WM_NCHITTEST`) tracks header moves and
        /// visibility flips without being spammed by unrelated
        /// rebuilds. Platforms without the service (macOS, whose drag
        /// path starts from the live pointer gesture) skip even the
        /// collection walk. A view that never had drag regions never
        /// pushes; one whose regions disappeared pushes the empty
        /// mirror once to clear the platform side.
        pub fn syncCanvasWidgetWindowDragRegionsForView(self: *Runtime, view_index: usize) anyerror!void {
            if (view_index >= self.view_count) return;
            if (self.views[view_index].kind != .gpu_surface) return;
            if (self.options.platform.services.set_window_drag_regions_fn == null) return;
            const view = &self.views[view_index];
            var regions: [canvas_limits.max_canvas_widget_window_drag_regions_per_view]platform.WindowDragRegion = undefined;
            const compiled = host_regions.plan(view.canvas_widget_surface_scope_policy, .drag, .{
                .nodes = view.widgetLayoutTree().nodes,
                .drag_service = true,
                .drag_pushed = view.canvas_widget_drag_regions_pushed,
                .previous = view.canvas_widget_drag_regions[0..view.canvas_widget_drag_region_count],
            });
            const count = if (compiled) |program| count: {
                if (program.detail == 0) return;
                @memcpy(regions[0..program.region_count], program.regions[0..program.region_count]);
                break :count program.region_count;
            } else collectCanvasWidgetWindowDragRegions(view.widgetLayoutTree(), &regions);
            if (compiled == null and view.canvas_widget_drag_regions_pushed) {
                if (count == view.canvas_widget_drag_region_count and windowDragRegionsEqual(regions[0..count], view.canvas_widget_drag_regions[0..count])) return;
            } else if (compiled == null and count == 0) {
                return;
            }
            try self.options.platform.services.setWindowDragRegions(view.window_id, view.label, regions[0..count]);
            @memcpy(view.canvas_widget_drag_regions[0..count], regions[0..count]);
            view.canvas_widget_drag_region_count = count;
            view.canvas_widget_drag_regions_pushed = true;
        }

        pub fn invalidateForCanvasWidgetRenderStateChange(self: *Runtime, view_index: usize, previous: canvas.WidgetRenderState, next: canvas.WidgetRenderState) anyerror!void {
            if (view_index >= self.view_count) return;
            if (self.views[view_index].kind != .gpu_surface) return;
            // Tokens matter here: chart hover chrome (axis gutters, the
            // floating detail card) measures text through the view's
            // live tokens, so the dirty region must measure the same way.
            const local_dirty = self.views[view_index].widgetLayoutTree().renderStateDirtyBoundsWithTokens(previous, next, self.views[view_index].widget_tokens);
            invalidateForCanvasWidgetRenderStateDirty(self, view_index, local_dirty);
            const publish_accessibility = previous.focused_id != next.focused_id or previous.keyboard_active != next.keyboard_active;
            _ = try runtime_canvas_widget_display.RuntimeCanvasWidgetDisplay(Runtime).refreshCanvasWidgetDisplayListIfOwnedWithAccessibility(self, view_index, publish_accessibility);
        }

        pub fn invalidateForCanvasWidgetRenderStateDirty(self: *Runtime, view_index: usize, local_dirty: ?geometry.RectF) void {
            if (view_index >= self.view_count) return;
            if (self.views[view_index].kind != .gpu_surface) return;
            const dirty = local_dirty orelse return;
            if (canvasDirtyRegionForView(self.views[view_index].frame, dirty)) |dirty_region| {
                self.invalidateFor(.state, dirty_region);
                return;
            }
            self.invalidateFor(.state, self.views[view_index].frame);
        }

        pub fn canvasWidgetRenderStateAfterLayout(previous: canvas.WidgetRenderState, layout: canvas.WidgetLayoutTree) canvas.WidgetRenderState {
            const next_focused_id = if (previous.focused_id) |id| if (layout.focusTargetById(id) != null) id else null else null;
            return .{
                .keyboard_active = previous.keyboard_active,
                .focused_id = next_focused_id,
                .focus_visible_id = if (previous.focus_visible_id) |id| if (next_focused_id != null and next_focused_id.? == id and layout.focusTargetById(id) != null) id else null else null,
                .hovered_id = if (previous.hovered_id) |id| if (canvasWidgetInteractionTargetExists(layout, id)) id else null else null,
                .pressed_id = if (previous.pressed_id) |id| if (canvasWidgetInteractionTargetExists(layout, id)) id else null else null,
                .drag_preview_id = if (previous.drag_preview_id) |id| if (canvasWidgetInteractionTargetExists(layout, id)) id else null else null,
                .drag_preview_origin = if (previous.drag_preview_id) |id| if (canvasWidgetInteractionTargetExists(layout, id)) previous.drag_preview_origin else null else null,
                .drag_preview_offset = previous.drag_preview_offset,
                .layout_motions = previous.layout_motions,
                // The hover point rides with the hovered widget: it
                // survives exactly when the hover survives.
                .hover_point = if (previous.hovered_id) |id| if (canvasWidgetInteractionTargetExists(layout, id)) previous.hover_point else null else null,
            };
        }

        pub fn canvasWidgetRenderStatesEqual(a: canvas.WidgetRenderState, b: canvas.WidgetRenderState) bool {
            return a.keyboard_active == b.keyboard_active and
                a.focused_id == b.focused_id and
                a.focus_visible_id == b.focus_visible_id and
                a.hovered_id == b.hovered_id and
                a.pressed_id == b.pressed_id and
                a.drag_preview_id == b.drag_preview_id and
                canvasOptionalPointsEqual(a.drag_preview_origin, b.drag_preview_origin) and
                a.drag_preview_offset.dx == b.drag_preview_offset.dx and
                a.drag_preview_offset.dy == b.drag_preview_offset.dy and
                canvasOptionalPointsEqual(a.hover_point, b.hover_point);
        }

        fn canvasOptionalPointsEqual(a: ?geometry.PointF, b: ?geometry.PointF) bool {
            if (a) |point_a| {
                const point_b = b orelse return false;
                return point_a.x == point_b.x and point_a.y == point_b.y;
            }
            return b == null;
        }

        /// The scroll seam: content moved under a (possibly stationary)
        /// pointer — the wheel passes its live position, and the paths
        /// without one (kinetic steps, native drivers, keyboard
        /// scrolling) pass null to borrow the view's last JOURNALED
        /// pointer position. The choke point re-hit-tests that
        /// position, re-checks the content hold against the tooltip's
        /// post-scroll frame, and steps the transitions point-blind
        /// (immediate-hide semantics, no transit corridor: the pointer
        /// did not move, the content did — Base UI closes open tooltips
        /// on scroll for the same reason; we do strictly better exactly
        /// where the re-hit-test is sound, and CLOSE pointer intent
        /// where it is not).
        pub fn reconcileCanvasWidgetRenderStateAfterScrollWithTooltipIntent(self: *Runtime, view_index: usize, point: ?geometry.PointF) anyerror!void {
            try reconcileCanvasTooltipIntent(self, view_index, if (point) |value| .{ .wheel_scroll = value } else .point_blind_scroll);
        }

        /// Close the POINTER's whole tooltip conversation — armed
        /// reveal, pointer-shown tooltip, warm window, transit grace —
        /// while a focus-SHOWN tooltip stays: the keyboard holds it,
        /// and blur, focus moves, and activation own its lifecycle.
        /// Two callers share this shape, both places where the pointer
        /// cannot be placed on the tree:
        ///   - the point-blind scroll reconcile's staleness arm (no
        ///     trustworthy position to re-hit-test — Base UI's
        ///     close-on-scroll, applied exactly where the re-hit-test
        ///     upgrade is unsound);
        ///   - pointer `.cancel` (the pointer LEFT the view).
        /// No warmth survives either one: an instant re-show is a
        /// courtesy earned by a pointer we cannot place.
        fn closeCanvasTooltipPointerIntent(self: *Runtime, view_index: usize) anyerror!void {
            const view = &self.views[view_index];
            if (view.applyCompiledCanvasTooltipIntent(.pointer_close, 0, 0, false)) |changed| {
                if (changed) try commitCanvasTooltipVisibility(self, view_index);
                return;
            }
            view.canvas_tooltip_armed_id = 0;
            view.canvas_tooltip_armed_owner_id = 0;
            view.canvas_tooltip_deadline_ns = 0;
            view.canvas_tooltip_warm_until_ns = 0;
            view.canvas_tooltip_transit_deadline_ns = 0;
            if (view.canvas_tooltip_shown_id == 0 or view.canvas_tooltip_shown_from_focus) return;
            view.canvas_tooltip_shown_id = 0;
            view.canvas_tooltip_shown_owner_id = 0;
            try commitCanvasTooltipVisibility(self, view_index);
        }

        /// The adoption seam: a rebuild adopted a new tree under a
        /// (possibly stationary) pointer — called by
        /// `setCanvasWidgetLayout` after adoption (copy, tween pose
        /// restores) settles the frames the user actually sees. The
        /// adoption prune validates only tooltip/owner IDENTITY and
        /// hover survives by ID, so without this step a rebuild that
        /// MOVED the same-ID trigger away from the stationary pointer
        /// left armed intent able to fire — and a shown tooltip
        /// visible — until the next real pointer event. The choke point
        /// re-hit-tests the stored position, re-checks the content hold
        /// against the tooltip's ADOPTED frame, and steps transitions
        /// per the normal rules (or closes pointer intent when no
        /// trustworthy position exists); this thin caller only wraps it
        /// in the repaint echo a re-hit-tested wash or cursor owes.
        /// `bindings` is the pre-adoption snapshot from
        /// `captureCanvasTooltipAdoptionBindings` — the caller captures
        /// it against the OUTGOING tree, which no longer exists here.
        pub fn reconcileCanvasWidgetInteractionAfterLayoutAdoption(self: *Runtime, view_index: usize, bindings: CanvasTooltipAdoptionBindingSnapshot) anyerror!void {
            const view = &self.views[view_index];
            const previous_state = view.canvasWidgetRenderState();
            const previous_cursor = view.canvas_widget_cursor;
            try reconcileCanvasTooltipIntent(self, view_index, .{ .layout_adoption = bindings });
            try invalidateForCanvasWidgetAdoptionReconcile(self, view_index, previous_state, previous_cursor);
        }

        /// The adoption reconcile's repaint echo: a wash or cursor the
        /// re-hit-test moved must publish even when the rebuild's own
        /// diff never touched those frames. No-ops entirely on the
        /// unchanged-rebuild path, so a clean rebuild stays clean.
        fn invalidateForCanvasWidgetAdoptionReconcile(self: *Runtime, view_index: usize, previous_state: canvas.WidgetRenderState, previous_cursor: platform.Cursor) anyerror!void {
            const view = &self.views[view_index];
            if (previous_cursor != view.canvas_widget_cursor) try syncCanvasWidgetCursorForView(self, view_index);
            if (!canvasWidgetRenderStatesEqual(previous_state, view.canvasWidgetRenderState())) {
                try invalidateForCanvasWidgetRenderStateChange(self, view_index, previous_state, view.canvasWidgetRenderState());
            }
        }

        pub fn updateCanvasWidgetScrollFromPointer(self: *Runtime, pointer_event: CanvasWidgetPointerEvent) anyerror!void {
            if (pointer_event.pointer.phase != .wheel) return;
            const index = runtimeFindViewIndex(self, pointer_event.window_id, pointer_event.view_label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;

            const source: runtime_view.CanvasWidgetScrollSource = if (pointer_event.pointer.scroll_is_detented) .detented_wheel else .wheel;
            const dirty = try self.views[index].applyCanvasWidgetScrollRoute(pointer_event.route, pointer_event.pointer.delta, source) orelse return;
            const previous_cursor = self.views[index].canvas_widget_cursor;
            try reconcileCanvasWidgetRenderStateAfterScrollWithTooltipIntent(self, index, pointer_event.pointer.point);
            if (previous_cursor != self.views[index].canvas_widget_cursor) try syncCanvasWidgetCursorForView(self, index);
            if (canvasDirtyRegionForView(self.views[index].frame, dirty)) |dirty_region| {
                self.invalidateFor(.state, dirty_region);
            } else {
                self.invalidateFor(.state, self.views[index].frame);
            }
            _ = try runtime_canvas_widget_display.RuntimeCanvasWidgetDisplay(Runtime).refreshCanvasWidgetDisplayListIfOwnedSkippingAccessibility(self, index);
        }

        /// Resolve cmd/ctrl+C/X/V against the view's text state before the
        /// keyboard event reaches the text editor and the app.
        ///
        /// - copy: writes the focused editable widget's selection (or the
        ///   view's static text selection) through the platform clipboard
        ///   seam; no widget state changes.
        /// - cut: copy, then stamp a delete-selection edit onto the routed
        ///   keyboard event so runtime widget and app model apply the same
        ///   removal.
        /// - paste: a terminal target becomes provenance-tagged committed
        ///   input for its dedicated VT paste encoder; editable text reads
        ///   the clipboard into `paste_buffer`, sanitizes it for the target
        ///   kind and THEN clamps to the view's text capacity (setting
        ///   `edit_truncated` loudly) — order matters: clamping first would
        ///   spend capacity on line-break bytes the seam strips anyway —
        ///   and stamps the insertion onto the routed keyboard event.
        ///
        /// Platforms without a clipboard capability report
        /// `UnsupportedService`; the shortcut degrades to a no-op instead
        /// of failing input dispatch.
        pub fn applyCanvasWidgetClipboardShortcut(
            self: *Runtime,
            input_event: GpuSurfaceInputEvent,
            keyboard_event: ?*CanvasWidgetKeyboardEvent,
            paste_buffer: []u8,
        ) anyerror!void {
            if (input_event.kind != .key_down) return;
            const index = runtimeFindViewIndex(self, input_event.window_id, input_event.label) orelse return;
            if (self.views[index].kind != .gpu_surface or !self.views[index].focused) return;
            const keyboard = canvas.WidgetKeyboardEvent{
                .phase = .key_down,
                .key = input_event.key,
                .modifiers = if (normalizedInput(self, input_event)) |program| program.keyboardModifiers() else canvasWidgetKeyboardModifiers(input_event.modifiers),
            };
            const focused_index = self.views[index].canvasWidgetNodeIndexById(self.views[index].canvas_widget_focused_id);
            const action = (if (focused_index) |node_index|
                canvas.widgetKeyboardClipboardActionForWidget(self.views[index].widget_layout_nodes[node_index].widget, keyboard)
            else
                canvas.widgetKeyboardClipboardAction(keyboard)) orelse return;

            switch (action) {
                .copy => {
                    const text = self.views[index].canvasWidgetCopyText(paste_buffer) orelse return;
                    self.writeClipboard(text) catch return;
                },
                .cut => {
                    const event = keyboard_event orelse return;
                    const target = event.target orelse return;
                    const text = canvasWidgetEditableSelectionText(self, index, target) orelse return;
                    // Never delete text that did not make it onto the
                    // clipboard: a failed write turns cut into a no-op.
                    self.writeClipboard(text) catch return;
                    event.keyboard.edit = .{ .insert_text = "" };
                },
                .paste => {
                    const event = keyboard_event orelse return;
                    const target = event.target orelse return;
                    const node_index = self.views[index].canvasWidgetNodeIndexById(target.id) orelse return;
                    const widget = self.views[index].widget_layout_nodes[node_index].widget;
                    if (widget.kind == .terminal and !widget.state.disabled and widget.terminal.pty != 0) {
                        // A terminal paste is committed input, but it must
                        // stay distinct from typing: the session's paste
                        // encoder owns bracketed-paste framing, newline
                        // conversion, and unsafe-control stripping. Shape
                        // the shortcut exactly like context-menu Paste.
                        const focused_id = event.keyboard.focused_id;
                        event.keyboard = .{ .phase = .text_input, .focused_id = focused_id };
                        event.terminal_paste = true;
                        self.views[index].canvas_widget_terminal_paste_v_held = true;

                        // Mark the shortcut as consumed before touching
                        // the clipboard. An unavailable/empty clipboard
                        // must not turn Cmd+V into a key sent to the child.
                        const grid = widget.terminal.grid orelse return;
                        if (!grid.running) return;
                        const text = self.readClipboard(paste_buffer) catch return;
                        if (text.len == 0) return;
                        event.keyboard.text = text;
                        event.keyboard.edit = .{ .insert_text = text };
                        return;
                    }
                    if (!canvas_widget_runtime.canvasWidgetEditableTextKind(widget.kind) or widget.state.disabled) return;
                    // An empty or unavailable clipboard pastes nothing.
                    const text = self.readClipboard(paste_buffer) catch return;
                    if (text.len == 0) return;
                    const clamp = canvas_widget_runtime.clampCanvasWidgetPasteText(widget, self.views[index].widget_text_len, text);
                    event.keyboard.edit_truncated = clamp.truncated;
                    if (clamp.text.len == 0) return;
                    event.keyboard.edit = .{ .insert_text = clamp.text };
                },
            }
        }

        fn canvasWidgetEditableSelectionText(self: *Runtime, view_index: usize, target: canvas.WidgetFocusTarget) ?[]const u8 {
            const node_index = self.views[view_index].canvasWidgetNodeIndexById(target.id) orelse return null;
            const widget = self.views[view_index].widget_layout_nodes[node_index].widget;
            if (!canvas_widget_runtime.canvasWidgetEditableTextKind(widget.kind) or widget.state.disabled) return null;
            const range = canvas.widgetTextClipboardState(widget).selection orelse return null;
            return widget.text[range.start..range.end];
        }

        /// The ONE derivation seam for keyboard-driven editor mutations:
        /// `canvasWidgetKeyboardTextEdit` maps the routed key to the edit
        /// the retained editor applies, and that same edit is STAMPED
        /// onto the event the app dispatch consumes — so the model's
        /// `on_input` hears exactly what the editor did (the cut/paste
        /// and clear-button stamping precedent, made the rule). Before
        /// the stamp, edits that only THIS derivation produced — Escape's
        /// search-field clear, Escape's composition cancel, the
        /// runtime's geometry-aware ArrowUp/Down caret jumps — mutated the editor
        /// while the app-side dispatch re-derived the key on its own and
        /// heard nothing: the field visibly cleared while `model.query`
        /// kept the stale term, and the next keystroke dispatched
        /// against it. Stamping happens even when applying changes
        /// nothing (an Escape in an already-empty field), so a model
        /// whose mirror diverged still hears the clear and resyncs.
        pub fn updateCanvasWidgetTextFromKeyboard(self: *Runtime, keyboard_event: *CanvasWidgetKeyboardEvent) anyerror!void {
            const index = runtimeFindViewIndex(self, keyboard_event.window_id, keyboard_event.view_label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;
            const target = keyboard_event.target orelse return;
            const target_node = self.views[index].widgetLayoutTree().findById(target.id) orelse return;
            const history_shortcut = if (!keyboard_event.history_replay)
                self.views[index].canvasWidgetTextHistoryShortcut(target, keyboard_event.keyboard)
            else
                null;
            const derived = if (history_shortcut) |shortcut|
                shortcut.edit
            else
                self.views[index].canvasWidgetKeyboardTextEdit(target, keyboard_event.keyboard) orelse return;
            if (history_shortcut) |shortcut| {
                keyboard_event.history_replay = true;
                keyboard_event.history_replay_serial = shortcut.serial;
                keyboard_event.history_replay_redo = shortcut.redo;
            }
            // New single-line input is sanitized HERE — after derivation,
            // BEFORE the stamp — so the retained editor and the app's
            // `on_input` mirror hear byte-identical sanitized inserts.
            // Clipboard paste, typed and automation text_input, and IME
            // composition all flow through this seam. History replay is
            // the deliberate exception below: its payload is retained
            // state rather than new input.
            // History payloads are retained bytes, not new user input:
            // replay them exactly so Undo can restore a model-provided
            // single-line value that contains raw line breaks. Every
            // non-history insertion still crosses the sanitizer below.
            const edit = if (keyboard_event.history_replay)
                derived
            else
                canvas.sanitizedTextInputEventForWidget(target_node.widget, derived) orelse {
                    keyboard_event.keyboard.edit = null;
                    return;
                };
            keyboard_event.keyboard.edit = edit;

            if (self.views[index].canvasWidgetTextEditNeedsLargeStorage(target.id, edit)) {
                for (self.views[0 .. index + 1]) |*view| {
                    try view.ensureLargeCanvasWidgetTextStorage(self.owned_allocator);
                }
            }

            const dirty = if (keyboard_event.history_replay)
                try self.views[index].applyCanvasWidgetTextEditWithoutHistory(target.id, edit) orelse return
            else
                try self.views[index].applyCanvasWidgetTextEdit(target.id, edit) orelse return;
            // Keyboard Escape closes this editor's composition directly. It
            // must release the native IME owner too, or later text intended
            // for a newly focused editor still routes to the canceled one.
            // Host IME cancel events keep their separate converted-commit
            // grace (cancel followed by text_input), handled by GPU routing.
            var escape_facts = input_composition.observations(self, &self.views[index]);
            escape_facts.claimed = edit == .cancel_composition;
            escape_facts.routed_id = target.id;
            const escape_input = GpuSurfaceInputEvent{ .window_id = keyboard_event.window_id, .label = keyboard_event.view_label, .kind = if (keyboard_event.keyboard.phase == .key_down) .key_down else .text_input };
            if (input_composition.plan(self.views[index].canvas_widget_surface_scope_policy, .escape, escape_input, escape_facts)) |program| {
                input_composition.installWidget(&self.views[index], program);
            } else if (edit == .cancel_composition and keyboard_event.keyboard.phase == .key_down and
                self.views[index].canvas_widget_ime_owner_id == target.id)
            {
                self.views[index].canvas_widget_ime_owner_id = 0;
                self.views[index].canvas_widget_ime_commit_grace = .none;
            }
            if (keyboard_event.history_replay) {
                self.views[index].commitCanvasWidgetTextHistoryReplayIfComplete(
                    target,
                    keyboard_event.history_replay_serial,
                    keyboard_event.history_replay_redo,
                );
            }
            if (canvasDirtyRegionForView(self.views[index].frame, dirty)) |dirty_region| {
                self.invalidateFor(.state, dirty_region);
            } else {
                self.invalidateFor(.state, self.views[index].frame);
            }
            _ = try runtime_canvas_widget_display.RuntimeCanvasWidgetDisplay(Runtime).refreshCanvasWidgetDisplayListIfOwned(self, index);
        }

        pub fn updateCanvasWidgetTextFromPointer(self: *Runtime, pointer_event: *CanvasWidgetPointerEvent) anyerror!void {
            const index = runtimeFindViewIndex(self, pointer_event.window_id, pointer_event.view_label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;

            const target_id: canvas.ObjectId = switch (pointer_event.pointer.phase) {
                .down => if (pointer_event.target) |target| target.id else 0,
                .move => self.views[index].canvas_widget_pressed_id,
                else => return,
            };
            // Pressing anywhere outside the selected static text drops
            // the selection (macOS-style single live selection).
            if (pointer_event.pointer.phase == .down and
                self.views[index].canvas_widget_selected_text_id != 0 and
                self.views[index].canvas_widget_selected_text_id != target_id)
            {
                if (try self.views[index].clearCanvasWidgetStaticTextSelection()) |dirty| {
                    try invalidateForCanvasWidgetDirty(self, index, dirty);
                }
            }
            if (target_id == 0) return;
            const target_index = self.views[index].canvasWidgetNodeIndexById(target_id) orelse return;
            const target_widget = self.views[index].widget_layout_nodes[target_index].widget;
            const mirrors_editable_selection =
                canvas_widget_runtime.canvasWidgetEditableTextKind(target_widget.kind) and
                !target_widget.state.disabled;

            // The search field's built-in clear affordance: a press
            // inside the trailing clear region clears through the
            // standard text-edit path instead of placing the caret, and
            // the edit is stamped onto the event so the app's `on_input`
            // hears it (the clipboard cut/paste precedent).
            if (pointer_event.pointer.phase == .down) {
                if (try applyCanvasWidgetClearButtonPress(self, index, target_id, pointer_event.pointer.point)) {
                    pointer_event.edit = .clear;
                    return;
                }
            }

            const dirty = try self.views[index].applyCanvasWidgetTextPointer(
                target_id,
                pointer_event.pointer.point,
                pointer_event.pointer.phase == .move,
                pointer_event.pointer.phase == .down and pointer_event.pointer.modifiers.shift,
                pointer_event.pointer.click_count,
            );
            // Pointer placement lives first in the retained editor, but a
            // controlled field's model owns the TextBuffer that the next
            // keyboard edit will reduce. Stamp the resulting selection
            // onto the SAME pointer event so `UiApp` delivers
            // `.set_selection` through `on_input` before a later delete,
            // insert, or IME edit reaches that model. Without this echo,
            // the highlight was honest only in the runtime: selecting a
            // middle span and pressing Backspace let the model delete at
            // its stale end caret, and its rebuild overwrote the runtime's
            // correct optimistic edit.
            //
            // Stamp even when the retained state did not change. This is
            // the pointer counterpart of keyboard clear's resync rule: a
            // divergent model mirror must still hear the selection the
            // user established.
            if (mirrors_editable_selection) {
                const edited_widget = self.views[index].widget_layout_nodes[target_index].widget;
                const selection = edited_widget.text_selection orelse canvas.TextSelection.collapsed(edited_widget.text.len);
                pointer_event.edit = .{ .set_selection = selection };
            }
            const dirty_bounds = dirty orelse return;
            if (canvasDirtyRegionForView(self.views[index].frame, dirty_bounds)) |dirty_region| {
                self.invalidateFor(.state, dirty_region);
            } else {
                self.invalidateFor(.state, self.views[index].frame);
            }
            _ = try runtime_canvas_widget_display.RuntimeCanvasWidgetDisplay(Runtime).refreshCanvasWidgetDisplayListIfOwned(self, index);
        }

        /// Apply the search field's built-in clear when `point` presses
        /// its trailing clear region: the standard text-edit path (so
        /// selection/composition state resets exactly like Escape's
        /// clear). Returns whether the press was consumed.
        fn applyCanvasWidgetClearButtonPress(self: *Runtime, index: usize, target_id: canvas.ObjectId, point: geometry.PointF) anyerror!bool {
            const node_index = self.views[index].canvasWidgetNodeIndexById(target_id) orelse return false;
            const widget = self.views[index].widget_layout_nodes[node_index].widget;
            const hit_rect = canvas.textInputClearButtonHitRect(widget, self.views[index].widget_tokens) orelse return false;
            if (!hit_rect.containsPoint(point)) return false;
            const dirty = try self.views[index].applyCanvasWidgetTextEdit(target_id, .clear) orelse return true;
            if (canvasDirtyRegionForView(self.views[index].frame, dirty)) |dirty_region| {
                self.invalidateFor(.state, dirty_region);
            } else {
                self.invalidateFor(.state, self.views[index].frame);
            }
            _ = try runtime_canvas_widget_display.RuntimeCanvasWidgetDisplay(Runtime).refreshCanvasWidgetDisplayListIfOwned(self, index);
            return true;
        }

        pub fn updateCanvasWidgetControlFromPointer(self: *Runtime, pointer_event: *CanvasWidgetPointerEvent) anyerror!void {
            const index = runtimeFindViewIndex(self, pointer_event.window_id, pointer_event.view_label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;

            // Control activation resolves through the press fall-through:
            // the target is the claiming widget (a press on a list item's
            // text activates the item) and the stored raw pressed id is
            // resolved through the same walk so the two compare equal for
            // one gesture. For controls hit directly (checkbox, slider,
            // chip) both resolve to themselves — behavior is unchanged.
            const resolved_pressed_id = canvasWidgetResolvedPressedId(self, index, self.views[index].canvas_widget_pressed_id);
            const radio_selection = pointer_event.pointer.phase == .up and resolved_pressed_id != 0 and radio: {
                const hit = pointer_event.press_target orelse break :radio false;
                break :radio hit.kind == .radio and
                    hit.id == resolved_pressed_id and
                    hit.bounds.normalized().containsPoint(pointer_event.pointer.point);
            };
            const toggle_animation = self.views[index].canvasWidgetToggleAnimationForPointer(
                pointer_event.pointer,
                pointer_event.press_target,
                resolved_pressed_id,
            );
            const dirty = try self.views[index].applyCanvasWidgetControlPointer(
                pointer_event.pointer,
                pointer_event.press_target,
                resolved_pressed_id,
            );
            if (radio_selection) pointer_event.pointer.radio_selection_changed = dirty != null;
            const dirty_bounds = dirty orelse return;
            if (toggle_animation) |animation| try runtime_canvas_widget_display.RuntimeCanvasWidgetDisplay(Runtime).scheduleCanvasWidgetToggleAnimation(self, index, animation);
            if (canvasDirtyRegionForView(self.views[index].frame, dirty_bounds)) |dirty_region| {
                self.invalidateFor(.state, dirty_region);
            } else {
                self.invalidateFor(.state, self.views[index].frame);
            }
            _ = try runtime_canvas_widget_display.RuntimeCanvasWidgetDisplay(Runtime).refreshCanvasWidgetDisplayListIfOwned(self, index);
        }

        pub fn updateCanvasWidgetControlFromKeyboard(self: *Runtime, keyboard_event: *CanvasWidgetKeyboardEvent) anyerror!void {
            const index = runtimeFindViewIndex(self, keyboard_event.window_id, keyboard_event.view_label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;
            const target = keyboard_event.target orelse return;

            const radio_selection = if (target.kind == .radio)
                if (canvas.widgetKeyboardControlIntent(self.views[index].widget_layout_nodes[target.index].widget, keyboard_event.keyboard)) |intent|
                    intent.kind == .select
                else
                    false
            else
                false;
            const toggle_animation = self.views[index].canvasWidgetToggleAnimationForKeyboard(target.id, keyboard_event.keyboard);
            const dirty = try self.views[index].applyCanvasWidgetControlKeyboard(target.id, keyboard_event.keyboard);
            if (radio_selection) keyboard_event.keyboard.radio_selection_changed = dirty != null;
            const dirty_bounds = dirty orelse return;
            if (toggle_animation) |animation| try runtime_canvas_widget_display.RuntimeCanvasWidgetDisplay(Runtime).scheduleCanvasWidgetToggleAnimation(self, index, animation);
            const previous_cursor = self.views[index].canvas_widget_cursor;
            if (target.kind == .scroll_view) try reconcileCanvasWidgetRenderStateAfterScrollWithTooltipIntent(self, index, null);
            if (previous_cursor != self.views[index].canvas_widget_cursor) try syncCanvasWidgetCursorForView(self, index);
            if (canvasDirtyRegionForView(self.views[index].frame, dirty_bounds)) |dirty_region| {
                self.invalidateFor(.state, dirty_region);
            } else {
                self.invalidateFor(.state, self.views[index].frame);
            }
            _ = try runtime_canvas_widget_display.RuntimeCanvasWidgetDisplay(Runtime).refreshCanvasWidgetDisplayListIfOwned(self, index);
        }

        /// Returns the dismissed surface's widget id (0 when nothing was
        /// dismissed). The caller dispatches the `canvas_widget_dismiss`
        /// app event at the END of input processing — an app dispatch
        /// rebuilds the tree, and the rest of the input pipeline still
        /// routes into the current one.
        pub fn dismissCanvasWidgetSurfaceFromPointerInput(self: *Runtime, pointer_event: CanvasWidgetPointerEvent) anyerror!canvas.ObjectId {
            if (pointer_event.pointer.phase != .down) return 0;
            const index = runtimeFindViewIndex(self, pointer_event.window_id, pointer_event.view_label) orelse return 0;
            if (self.views[index].kind != .gpu_surface or !self.views[index].focused) return 0;
            const focused_id = self.views[index].canvas_widget_focused_id;

            const previous_cursor = self.views[index].canvas_widget_cursor;
            const dismissal = try self.views[index].dismissCanvasWidgetSurfaceForPointerOutsideFocusedTarget(focused_id, pointer_event.route) orelse return 0;
            if (previous_cursor != self.views[index].canvas_widget_cursor) try syncCanvasWidgetCursorForView(self, index);
            try invalidateForCanvasWidgetDirty(self, index, dismissal.dirty);
            return dismissal.id;
        }

        /// Same contract as the pointer variant: returns the dismissed
        /// surface's id (0 = none); the caller dispatches the app event.
        /// Two keys dismiss: Escape (any dismissible surface, with the
        /// topmost-mounted fallback) and Tab (focus departure — but ONLY
        /// when the keyboard sits inside an open menu or on its trigger;
        /// the menu closes uncommitted and the Tab is consumed, leaving
        /// focus back on the trigger).
        pub fn dismissCanvasWidgetSurfaceFromKeyboardInput(self: *Runtime, input_event: GpuSurfaceInputEvent) anyerror!canvas.ObjectId {
            if (input_event.kind != .key_down) return 0;
            const escape = if (normalizedInput(self, input_event)) |program| program.has(2) else canvasWidgetEscapeKey(input_event.key);
            const tab = std.ascii.eqlIgnoreCase(input_event.key, "tab");
            if (!escape and !tab) return 0;
            const modifiers = if (normalizedInput(self, input_event)) |program| program.keyboardModifiers() else canvasWidgetKeyboardModifiers(input_event.modifiers);
            if (modifiers.hasNavigationModifier()) return 0;
            // Shift+Tab is still focus departure; Shift+Escape is not a
            // dismissal chord at all.
            if (escape and modifiers.shift) return 0;

            const index = runtimeFindViewIndex(self, input_event.window_id, input_event.label) orelse return 0;
            if (self.views[index].kind != .gpu_surface or !self.views[index].focused) return 0;
            // Deliberately NOT gated on a focused widget: a surface
            // opened from a non-focusable trigger (a text crumb) floats
            // with nothing focused, and Escape must still find it — the
            // view method falls back to the topmost mounted anchored
            // surface when the focus chain yields none.
            const focused_id = self.views[index].canvas_widget_focused_id;
            // Tab-away has no fallback: with nothing focused there is no
            // focus to depart, so an unrelated Tab never tears down a
            // floating menu the way Escape deliberately does.
            if (tab and focused_id == 0) return 0;

            const previous_cursor = self.views[index].canvas_widget_cursor;
            const dismissal = (if (tab)
                try self.views[index].dismissCanvasWidgetMenuSurfaceForFocusDeparture(focused_id)
            else
                try self.views[index].dismissCanvasWidgetSurfaceFromEscape(focused_id)) orelse return 0;
            if (previous_cursor != self.views[index].canvas_widget_cursor) try syncCanvasWidgetCursorForView(self, index);
            try invalidateForCanvasWidgetDirty(self, index, dismissal.dirty);
            return dismissal.id;
        }

        /// Every dismissal source (Escape, outside pointer, automation and
        /// accessibility dismiss actions) delivers the dismissed surface's
        /// id to the app, so a TEA model with an `on_dismiss` handler owns
        /// the close instead of relying on the engine's transient hide.
        pub fn dispatchCanvasWidgetDismissEvent(self: *Runtime, app: runtime_api.App(Runtime), view_index: usize, surface_id: canvas.ObjectId) anyerror!void {
            if (surface_id == 0) return;
            try self.dispatchEvent(app, .{ .canvas_widget_dismiss = .{
                .window_id = self.views[view_index].window_id,
                .view_label = self.views[view_index].label,
                .id = surface_id,
            } });
        }

        pub fn dispatchCanvasWidgetCommandForId(self: *Runtime, app: runtime_api.App(Runtime), view_index: usize, id: canvas.ObjectId) anyerror!void {
            if (view_index >= self.view_count) return error.ViewNotFound;
            const node_index = self.views[view_index].canvasWidgetNodeIndexById(id) orelse return;
            const widget = self.views[view_index].widget_layout_nodes[node_index].widget;
            const eligible = compiledCanvasCommandActivation(&self.views[view_index], 0, 0, 0, 0, widget.kind) orelse canvasWidgetCommandable(widget.kind);
            if (!eligible) return;
            const command = self.views[view_index].canvasWidgetCommand(id) orelse return;
            try self.dispatchCommand(app, .{
                .name = command,
                .source = .native_view,
                .window_id = self.views[view_index].window_id,
                .view_label = self.views[view_index].label,
            });
        }

        pub fn dispatchCanvasWidgetCommandFromPointer(self: *Runtime, app: runtime_api.App(Runtime), pointer_event: CanvasWidgetPointerEvent) anyerror!void {
            const index = runtimeFindViewIndex(self, pointer_event.window_id, pointer_event.view_label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;
            const target = pointer_event.target orelse return;
            // Engine-owned command dispatch fires on the resolved press
            // target, so a `command` list item/data cell activates when
            // its text children are pressed. The gesture discipline stays
            // on the raw hit (the same widget must start and end the
            // press); the release may land anywhere within the claiming
            // widget's bounds or the raw target's own bounds.
            const press = pointer_event.press_target orelse return;
            // Squircle routing already validated the transformed hit, including
            // captured releases. The stored bounds are in layout coordinates.
            const shaped = self.views[index].widget_tokens.corner_shape == .squircle;
            if (self.views[index].canvas_widget_surface_scope_policy != null) {
                const pressed_id = if (pointer_event.pointer.captured_id != 0) pointer_event.pointer.captured_id else self.views[index].canvas_widget_pressed_id;
                const facts: u8 = @as(u8, @intFromBool(pressed_id == target.id)) |
                    (@as(u8, @intFromBool(press.id != target.id)) << 1) |
                    (@as(u8, @intFromBool(shaped or press.bounds.normalized().containsPoint(pointer_event.pointer.point))) << 2) |
                    (@as(u8, @intFromBool(target.bounds.normalized().containsPoint(pointer_event.pointer.point))) << 3);
                if (!compiledCanvasCommandActivation(&self.views[index], 1, @intFromEnum(pointer_event.pointer.phase), 0, facts, press.kind).?) return;
            } else switch (pointer_event.pointer.phase) {
                .down => {
                    if (!canvasWidgetCommandFiresOnPointerDown(press.kind)) return;
                    if (!shaped and !canvasWidgetPressReleaseInBounds(press, target, pointer_event.pointer.point)) return;
                },
                .up => {
                    if (canvasWidgetCommandFiresOnPointerDown(press.kind)) return;
                    const pressed_id = if (pointer_event.pointer.captured_id != 0) pointer_event.pointer.captured_id else self.views[index].canvas_widget_pressed_id;
                    if (pressed_id != target.id) return;
                    if (!shaped and !canvasWidgetPressReleaseInBounds(press, target, pointer_event.pointer.point)) return;
                },
                .hover, .move, .cancel, .wheel => return,
            }
            try dispatchCanvasWidgetCommandForId(self, app, index, press.id);
        }

        fn canvasWidgetPressReleaseInBounds(press: canvas.WidgetHit, target: canvas.WidgetHit, point: geometry.PointF) bool {
            if (press.bounds.normalized().containsPoint(point)) return true;
            return press.id != target.id and target.bounds.normalized().containsPoint(point);
        }

        pub fn dispatchCanvasWidgetCommandFromKeyboard(self: *Runtime, app: runtime_api.App(Runtime), keyboard_event: CanvasWidgetKeyboardEvent) anyerror!void {
            const target = keyboard_event.target orelse return;
            const index = runtimeFindViewIndex(self, keyboard_event.window_id, keyboard_event.view_label) orelse return;
            if (self.views[index].kind != .gpu_surface) return;
            if (self.views[index].canvas_widget_surface_scope_policy != null) {
                const key: u8 = if (std.ascii.eqlIgnoreCase(keyboard_event.keyboard.key, "space")) 1 else if (std.ascii.eqlIgnoreCase(keyboard_event.keyboard.key, "enter")) 2 else if (std.ascii.eqlIgnoreCase(keyboard_event.keyboard.key, "arrowup")) 3 else if (std.ascii.eqlIgnoreCase(keyboard_event.keyboard.key, "arrowdown")) 4 else 0;
                const facts: u8 = @as(u8, @intFromBool(keyboard_event.keyboard.modifiers.hasNavigationModifier())) |
                    (@as(u8, @intFromBool(target.state.expanded orelse false)) << 1) |
                    (@as(u8, @intFromBool(keyboard_event.keyboard.focus_moved)) << 2);
                if (!compiledCanvasCommandActivation(&self.views[index], 2, @intFromEnum(keyboard_event.keyboard.phase), key, facts, target.kind).?) return;
            } else {
                if (keyboard_event.keyboard.phase != .key_down or keyboard_event.keyboard.modifiers.hasNavigationModifier()) return;
                const arrow_opens = (target.kind == .select or target.kind == .combobox) and
                    canvas.isWidgetMenuOpenArrowKey(keyboard_event.keyboard.key) and !(target.state.expanded orelse false);
                if (!canvas.isWidgetActivationKey(keyboard_event.keyboard.key) and !arrow_opens) return;
                if (arrow_opens and keyboard_event.keyboard.focus_moved) return;
            }
            try dispatchCanvasWidgetCommandForId(self, app, index, target.id);
        }

        fn compiledCanvasCommandActivation(view: anytype, stage: u8, phase: u8, key: u8, facts: u8, kind: canvas.WidgetKind) ?bool {
            const policy = view.canvas_widget_surface_scope_policy orelse return null;
            var request = [7]u8{ 30, stage, phase, key, facts, 0, 0 };
            std.mem.writeInt(u16, request[5..7], canvas.widgetKindCode(kind), .little);
            var result: [1]u8 = undefined;
            if (policy(&request, &result) != result.len or result[0] > 1) @panic("invalid compiled command activation result");
            return result[0] != 0;
        }

        /// Returns true for an auto-repeat or release belonging to the
        /// physical Tab gesture that moved focus into a Tab-owning editor.
        /// The caller suppresses that transition; the release also
        /// retires the gesture latch.
        pub fn consumeCanvasWidgetTabInputFocusEntry(self: *Runtime, input_event: GpuSurfaceInputEvent) bool {
            const index = runtimeFindViewIndex(self, input_event.window_id, input_event.label) orelse return false;
            const view = &self.views[index];
            if (view.kind != .gpu_surface) return false;
            const decision = keyboard_focus.decide(view.canvas_widget_surface_scope_policy, .{
                .stage = .lifetime,
                .a = keyboard_focus.phase(input_event),
                .b = keyboard_focus.key(input_event.key),
                .facts = @intFromBool(view.canvas_widget_tab_input_focus_entry_held),
            });
            if (decision == 2) view.canvas_widget_tab_input_focus_entry_held = false;
            return decision != 0;
        }

        /// Consume the physical V release paired with a terminal Paste
        /// shortcut. Modifier flags describe the release instant, not
        /// the original key-down: Command/Ctrl may already be up, so the
        /// key-down classification is latched on the view instead of
        /// reconstructed here. A fresh V down retires a stale latch
        /// first (native menu Paste synthesizes a down with no release);
        /// the clipboard pass later in this input cycle re-arms it when
        /// that fresh down is another terminal Paste.
        pub fn consumeCanvasWidgetTerminalPasteKeyLifetime(self: *Runtime, input_event: GpuSurfaceInputEvent) bool {
            if (runtimeFindViewIndex(self, input_event.window_id, input_event.label)) |i| {
                var facts = input_composition.observations(self, &self.views[i]);
                facts.latch = self.views[i].canvas_widget_terminal_paste_v_held;
                if (input_composition.plan(self.views[i].canvas_widget_surface_scope_policy, .paste, input_event, facts)) |program| {
                    if (program.has(2048)) self.views[i].canvas_widget_terminal_paste_v_held = false;
                    return program.has(8192);
                }
            }
            if (input_event.kind != .key_down and input_event.kind != .key_up) return false;
            if (!std.ascii.eqlIgnoreCase(input_event.key, "v")) return false;
            const index = runtimeFindViewIndex(self, input_event.window_id, input_event.label) orelse return false;
            if (self.views[index].kind != .gpu_surface) return false;
            if (!self.views[index].canvas_widget_terminal_paste_v_held) return false;
            self.views[index].canvas_widget_terminal_paste_v_held = false;
            return input_event.kind == .key_up;
        }

        /// Returns true when the key moved keyboard focus to a DIFFERENT
        /// widget — the caller stamps it onto the routed keyboard event
        /// (`focus_moved`) so tree rows can tell selection-follows-focus
        /// arrivals from in-place collapse/expand intents.
        pub fn updateCanvasWidgetFocusFromKeyboardInput(self: *Runtime, input_event: GpuSurfaceInputEvent) anyerror!bool {
            const index = runtimeFindViewIndex(self, input_event.window_id, input_event.label) orelse return false;
            const view = &self.views[index];
            if (view.kind != .gpu_surface) return false;
            const policy = view.canvas_widget_surface_scope_policy;
            const layout = view.widgetLayoutTree();
            const current_id: ?canvas.ObjectId = if (view.canvas_widget_focused_id == 0) null else view.canvas_widget_focused_id;
            const focused = if (current_id) |id| layout.focusTargetById(id) else null;
            const owner_facts: u16 = if (focused) |target| @as(u16, if (canvasWidgetTerminalOwnsTabInput(layout, target)) 1 else 0) |
                @as(u16, if (canvasWidgetCodeEditorOwnsTabInput(layout, target)) 2 else 0) else 0;
            const intent: keyboard_focus.Intent = @enumFromInt(keyboard_focus.decide(policy, .{
                .stage = .intent,
                .a = keyboard_focus.phase(input_event),
                .b = keyboard_focus.key(input_event.key),
                .c = keyboard_focus.modifiers(input_event),
                .facts = owner_facts,
            }));
            if (intent == .none) return false;
            const direction = keyboard_focus.direction(intent);
            const edge: canvas_widget_runtime.CanvasWidgetGroupFocusEdge = if (intent == .end) .last else .first;
            const focus_visible = keyboard_focus.decide(policy, .{ .stage = .visibility, .a = @intFromEnum(intent), .facts = @intFromBool(current_id != null and view.canvas_widget_focus_visible_id == current_id.?) }) != 0;
            const F = keyboard_focus.Facts;
            const base: u16 = @as(u16, if (focused != null) F.focused else 0) |
                @as(u16, if (intent != .tab and intent != .back_tab and current_id != null and canvasWidgetQuietListRowFocus(self, index, current_id.?)) F.quiet else 0) |
                @as(u16, if (focused != null and canvas_widget_runtime.canvasWidgetRadioGroupScopeIndex(layout, focused.?.index) != null) F.radio_scope else 0);
            var facts = base;
            var action: keyboard_focus.Action = .stop;
            var target: ?canvas.WidgetFocusTarget = null;
            var target_id: canvas.ObjectId = 0;
            var initial_id: canvas.ObjectId = 0;
            var attempts: usize = 0;
            var moved = false;
            while (true) {
                action = @enumFromInt(keyboard_focus.decide(policy, .{ .stage = .coordinate, .a = @intFromEnum(intent), .b = @intFromEnum(action), .kind = if (focused) |value| value.kind else null, .facts = facts }));
                facts = base;
                switch (action) {
                    .stop => return false,
                    .moved => return true,
                    .capture_tab => {
                        view.canvas_widget_tab_input_focus_entry_held = true;
                        return true;
                    },
                    .tab_target, .tab_visible, .tab_fallback => {
                        const previous_target = target_id;
                        const next = switch (action) {
                            .tab_target => view.canvasWidgetRovingTabTarget(current_id, direction),
                            .tab_visible => blk: {
                                const node_index = view.canvasWidgetNodeIndexById(target_id) orelse break :blk null;
                                const scope = canvas_widget_runtime.canvasWidgetRovingTabScope(layout, node_index) orelse break :blk null;
                                break :blk canvas_widget_runtime.canvasWidgetRovingTabVisibleEntryTarget(layout, scope);
                            },
                            .tab_fallback => view.canvasWidgetRovingTabTarget(target_id, direction),
                            else => unreachable,
                        };
                        if (next) |value| {
                            target = value;
                            target_id = value.id;
                        }
                        facts |= keyboardFocusCandidateFacts(target_id, current_id, previous_target, initial_id, next != null, true);
                    },
                    .tab_commit, .tab_visible_commit, .tab_fallback_commit, .commit, .radio_commit => {
                        if (action == .radio_commit) attempts += 1;
                        moved = try setCanvasWidgetFocusFromKeyboardMoved(self, index, current_id, target_id, focus_visible);
                        facts |= keyboardFocusCandidateFacts(target_id, current_id, 0, initial_id, true, attempts < view.widget_layout_node_count);
                        if (moved) facts |= F.moved;
                    },
                    .tab_finish => {
                        if (moved) facts |= F.moved;
                        if (target) |value| if (canvasWidgetTerminalOwnsTabInput(layout, value) or canvasWidgetCodeEditorOwnsTabInput(layout, value)) {
                            facts |= F.owner;
                        };
                    },
                    .menu => {
                        const current = focused orelse return false;
                        const surface = view.canvasWidgetOwnedMenuSurfaceIndex(current.index);
                        const entry = if (surface) |surface_index| view.canvasWidgetMenuSurfaceEntryId(surface_index, direction == .up) else null;
                        if (entry) |id| target_id = id;
                        facts |= keyboardFocusCandidateFacts(target_id, current_id, 0, 0, entry != null, true);
                    },
                    .tree_edge, .group_edge, .tree, .group, .spatial => {
                        const current = focused orelse return false;
                        const next = switch (action) {
                            .tree_edge => canvas_widget_runtime.canvasWidgetTreeFocusEdgeTarget(layout, current, edge),
                            .group_edge => canvas_widget_runtime.canvasWidgetGroupFocusEdgeTargetWithPolicy(layout, current, edge, policy),
                            .tree => canvas_widget_runtime.canvasWidgetTreeDirectionalFocusTarget(layout, current, direction),
                            .group => canvas_widget_runtime.canvasWidgetGroupDirectionalFocusTargetWithPolicy(layout, current, direction, policy),
                            .spatial => layout.focusTarget(current_id, direction),
                            else => unreachable,
                        };
                        if (next) |value| {
                            target = value;
                            target_id = value.id;
                            initial_id = value.id;
                            if (action == .spatial and canvas_widget_runtime.canvasWidgetSpatialFocusAllowedWithPolicy(layout, current, value, direction, policy)) facts |= F.allowed;
                        }
                        facts |= keyboardFocusCandidateFacts(target_id, current_id, 0, initial_id, next != null, attempts < view.widget_layout_node_count);
                    },
                    .radio_next => {
                        const previous_target = target_id;
                        const next = canvas_widget_runtime.canvasWidgetRadioGroupDirectionalFocusTarget(view.widgetLayoutTree(), target orelse return false, direction);
                        if (next) |value| {
                            target = value;
                            target_id = value.id;
                        }
                        facts |= keyboardFocusCandidateFacts(target_id, current_id, previous_target, initial_id, next != null, attempts < view.widget_layout_node_count);
                    },
                }
            }
        }

        fn keyboardFocusCandidateFacts(target_id: canvas.ObjectId, current_id: ?canvas.ObjectId, previous_target: canvas.ObjectId, initial_id: canvas.ObjectId, present: bool, budget: bool) u16 {
            const F = keyboard_focus.Facts;
            return @as(u16, if (present) F.present else 0) | @as(u16, if (target_id != (current_id orelse 0)) F.different else 0) |
                @as(u16, if (target_id == previous_target) F.same else 0) | @as(u16, if (target_id == initial_id) F.initial else 0) |
                @as(u16, if (target_id != 0) F.nonzero else 0) | @as(u16, if (budget) F.budget else 0);
        }

        fn setCanvasWidgetFocusFromKeyboardMoved(self: *Runtime, view_index: usize, previous_id: ?canvas.ObjectId, target_id: canvas.ObjectId, focus_visible: bool) anyerror!bool {
            try setCanvasWidgetFocusFromKeyboardWithVisibility(self, view_index, target_id, focus_visible);
            const facts: u16 = @as(u16, if (target_id != 0) 1 else 0) | @as(u16, if (target_id != (previous_id orelse 0)) 2 else 0) |
                @as(u16, if (self.views[view_index].canvas_widget_focused_id == target_id) 4 else 0);
            return keyboard_focus.decide(self.views[view_index].canvas_widget_surface_scope_policy, .{ .stage = .moved, .facts = facts }) != 0;
        }

        pub fn setCanvasWidgetFocusFromKeyboard(self: *Runtime, view_index: usize, target_id: canvas.ObjectId) anyerror!void {
            try setCanvasWidgetFocusFromKeyboardWithVisibility(self, view_index, target_id, true);
        }

        pub const CanvasWidgetFocusReveal = struct {
            target: canvas.WidgetFocusTarget,
            scroll_dirty: ?geometry.RectF,
        };

        /// Validate a programmatic focus reveal without changing retained
        /// geometry. Automation uses this before asking the platform to
        /// focus the view, keeping both halves of the operation untouched
        /// when either the target or the platform focus request is invalid.
        pub fn canRevealCanvasWidgetFocusTarget(self: *const Runtime, view_index: usize, target_id: canvas.ObjectId) bool {
            if (view_index >= self.view_count or target_id == 0) return false;
            const layout = self.views[view_index].widgetLayoutTree();
            if (layout.focusTargetById(target_id) == null) {
                const node_index = canvas_widget_runtime.canvasWidgetLayoutNodeIndexById(layout, target_id) orelse return false;
                _ = canvas_widget_runtime.canvasWidgetLogicalFocusTarget(layout, node_index) orelse return false;
            }
            return self.views[view_index].canScrollCanvasWidgetIntoView(target_id);
        }

        /// Resolve a programmatic focus target without applying the pointer
        /// path's geometry clip first, reveal it through runtime-owned scroll
        /// ancestors, then re-verify the ordinary visible focus contract.
        /// Keyboard traversal, autofocus, and automation all enter through
        /// this seam so an offscreen logical target is never focused before
        /// its retained geometry and semantics have caught up with the scroll.
        pub fn revealCanvasWidgetFocusTarget(self: *Runtime, view_index: usize, target_id: canvas.ObjectId) anyerror!?CanvasWidgetFocusReveal {
            if (view_index >= self.view_count or target_id == 0) return null;
            const layout = self.views[view_index].widgetLayoutTree();
            if (layout.focusTargetById(target_id) == null) {
                const node_index = canvas_widget_runtime.canvasWidgetLayoutNodeIndexById(layout, target_id) orelse return null;
                _ = canvas_widget_runtime.canvasWidgetLogicalFocusTarget(layout, node_index) orelse return null;
            }

            const scroll_dirty = try self.views[view_index].scrollCanvasWidgetIntoView(target_id);
            if (scroll_dirty) |dirty| {
                const previous_cursor = self.views[view_index].canvas_widget_cursor;
                try reconcileCanvasWidgetRenderStateAfterScrollWithTooltipIntent(self, view_index, null);
                if (previous_cursor != self.views[view_index].canvas_widget_cursor) try syncCanvasWidgetCursorForView(self, view_index);
                if (canvasDirtyRegionForView(self.views[view_index].frame, dirty)) |dirty_region| {
                    self.invalidateFor(.state, dirty_region);
                } else {
                    self.invalidateFor(.state, self.views[view_index].frame);
                }
            }

            // A fixed clip cannot be repaired by scrolling. Re-check the
            // pointer-visible contract only after every scrollable ancestor
            // has had its chance to reveal the logical target.
            const target = self.views[view_index].widgetLayoutTree().focusTargetById(target_id) orelse return null;
            return .{ .target = target, .scroll_dirty = scroll_dirty };
        }

        fn setCanvasWidgetFocusFromKeyboardWithVisibility(self: *Runtime, view_index: usize, target_id: canvas.ObjectId, focus_visible: bool) anyerror!void {
            const view = &self.views[view_index];
            const desired_ring: canvas.ObjectId = if (focus_visible) target_id else 0;
            const facts: u16 = @as(u16, if (view.canvas_widget_focused_id == target_id) 1 else 0) |
                @as(u16, if (view.canvas_widget_focus_visible_id == desired_ring) 2 else 0) | @as(u16, if (target_id != 0) 4 else 0);
            const decision = keyboard_focus.decide(view.canvas_widget_surface_scope_policy, .{ .stage = .commit, .a = @intFromBool(focus_visible), .facts = facts });
            if (decision & 1 == 0) return;
            const next_focus_visible_id: canvas.ObjectId = if (decision & 2 != 0) target_id else 0;

            const reveal = try revealCanvasWidgetFocusTarget(self, view_index, target_id) orelse return;
            const previous_state = self.views[view_index].canvasWidgetRenderState();
            self.views[view_index].canvas_widget_focused_id = target_id;
            self.views[view_index].canvas_widget_focus_visible_id = next_focus_visible_id;
            // The one provenance write that grants the keyboard
            // contract: only rings placed HERE carry the standing
            // reveal intent a later layout adoption may honor.
            // Explicit dismissal (keyboard activation, Escape) SPENDS
            // that intent where it dismisses — the register clears
            // there and only a fresh arrival through this write
            // re-grants it.
            self.views[view_index].canvas_widget_focus_visible_keyboard = decision & 4 != 0;
            // Keyboard focus-visible is the tooltip's second reveal
            // path: landing on a tooltip-owning trigger shows it
            // immediately, moving on hides the previous one (the
            // `.focus_visible` cause of the intent choke point).
            try reconcileCanvasTooltipIntent(self, view_index, .{ .focus_visible = next_focus_visible_id });
            // Keyboard focus landing on an editable establishes a caret:
            // without a selection the emitters draw no caret line, so a
            // tabbed-into field would render its ring but no insertion
            // point. Collapse at the end of the text, the plain caret
            // placement; a selection the widget already carries survives.
            const node_index = view.canvasWidgetNodeIndexById(target_id);
            const caret_facts: u16 = @as(u16, if (target_id != 0) 1 else 0) | @as(u16, if (view.canEditCanvasWidgetText(target_id)) 2 else 0) |
                @as(u16, if (node_index != null and view.widget_layout_nodes[node_index.?].widget.text_selection == null) 4 else 0);
            if (keyboard_focus.decide(view.canvas_widget_surface_scope_policy, .{ .stage = .caret, .facts = caret_facts }) != 0) {
                if (node_index) |editable_index| {
                    const widget = &view.widget_layout_nodes[editable_index].widget;
                    widget.text_selection = canvas.TextSelection.collapsed(widget.text.len);
                    try self.views[view_index].refreshCanvasWidgetSemantics();
                    self.views[view_index].widget_revision += 1;
                }
            }
            try invalidateForCanvasWidgetRenderStateChange(self, view_index, previous_state, self.views[view_index].canvasWidgetRenderState());
            if (reveal.scroll_dirty != null) {
                _ = try runtime_canvas_widget_display.RuntimeCanvasWidgetDisplay(Runtime).refreshCanvasWidgetDisplayListIfOwned(self, view_index);
            }
        }

        pub fn invalidateForWidgetInvalidations(self: *Runtime, view_frame: geometry.RectF, invalidations: []const canvas.WidgetInvalidation) void {
            var emitted_dirty_region = false;
            for (invalidations) |invalidation| {
                const local_dirty = invalidation.dirty_bounds orelse continue;
                if (canvasDirtyRegionForView(view_frame, local_dirty)) |dirty_region| {
                    self.invalidateFor(.state, dirty_region);
                    emitted_dirty_region = true;
                }
            }
            if (!emitted_dirty_region and invalidations.len > 0) self.invalidateFor(.state, null);
        }

        pub fn invalidateForCanvasWidgetDirty(self: *Runtime, view_index: usize, dirty: geometry.RectF) anyerror!void {
            if (canvasDirtyRegionForView(self.views[view_index].frame, dirty)) |dirty_region| {
                self.invalidateFor(.state, dirty_region);
            } else {
                self.invalidateFor(.state, self.views[view_index].frame);
            }
            _ = try runtime_canvas_widget_display.RuntimeCanvasWidgetDisplay(Runtime).refreshCanvasWidgetDisplayListIfOwned(self, view_index);
        }
    };
}

fn validateRuntimeViewParent(self: anytype, window_id: platform.WindowId) !void {
    const index = runtimeFindWindowIndexById(self, window_id) orelse return error.WindowNotFound;
    if (!self.windows[index].info.open) return error.WindowNotFound;
}

fn runtimeFindWindowIndexById(self: anytype, id: platform.WindowId) ?usize {
    for (self.windows[0..self.window_count], 0..) |window, index| {
        if (window.info.id == id) return index;
    }
    return null;
}

fn runtimeFindViewIndex(self: anytype, window_id: platform.WindowId, label: []const u8) ?usize {
    for (self.views[0..self.view_count], 0..) |*view, index| {
        if (view.open and view.window_id == window_id and std.mem.eql(u8, view.label, label)) return index;
    }
    return null;
}

fn canvasWidgetTerminalOwnsTabInput(layout: canvas.WidgetLayoutTree, target: canvas.WidgetFocusTarget) bool {
    if (target.kind != .terminal or target.index >= layout.nodes.len) return false;
    const terminal = layout.nodes[target.index].widget.terminal;
    if (terminal.pty == 0) return false;
    const grid = terminal.grid orelse return false;
    return grid.running;
}

fn canvasWidgetCodeEditorOwnsTabInput(layout: canvas.WidgetLayoutTree, target: canvas.WidgetFocusTarget) bool {
    if (target.kind != .textarea or target.index >= layout.nodes.len) return false;
    const widget = layout.nodes[target.index].widget;
    return widget.runtime_flags.code_editor and !widget.state.disabled;
}

fn canvasDirtyRegionForView(view_frame: geometry.RectF, local_dirty: geometry.RectF) ?geometry.RectF {
    const normalized_view = view_frame.normalized();
    const surface_bounds = geometry.RectF.init(0, 0, normalized_view.width, normalized_view.height);
    const clipped = geometry.RectF.intersection(surface_bounds, local_dirty.normalized());
    if (clipped.isEmpty()) return null;
    return clipped.translate(.{ .dx = normalized_view.x, .dy = normalized_view.y });
}

/// Collect the layout's window-drag region mirror: every visible
/// `window_drag` widget's frame, each followed by the frames of the
/// press-claiming widgets inside it as `exclusion` entries — the same
/// carve-outs `widgetWindowDragTargetIndexFromNode` applies point by
/// point, precomputed as rectangles for platforms that answer a native
/// hit-test (Windows `WM_NCHITTEST`). Frames are the canvas view's
/// local logical coordinates, exactly as retained. Regions are
/// appended transactionally: when the output fills mid-region the
/// WHOLE region rolls back, because a drag rect without its exclusions
/// would hand a button's press to the OS move loop, while a missing
/// drag rect only loses dragging on that band.
pub fn collectCanvasWidgetWindowDragRegions(layout: canvas.WidgetLayoutTree, output: []platform.WindowDragRegion) usize {
    var count: usize = 0;
    for (layout.nodes, 0..) |node, node_index| {
        if (!canvas.widgetIsWindowDragRegion(node.widget)) continue;
        if (canvas_widget_runtime.canvasWidgetLayoutNodeHidden(layout, node_index)) continue;
        if (!canvas_widget_runtime.canvasWidgetLayoutNodeFrameVisible(layout, node_index)) continue;
        const region_start = count;
        if (count >= output.len) break;
        output[count] = .{ .frame = node.frame.normalized() };
        count += 1;
        var overflow = false;
        for (layout.nodes, 0..) |candidate, candidate_index| {
            if (candidate_index == node_index) continue;
            if (!canvas.widgetClaimsPress(candidate.widget)) continue;
            if (canvas_widget_runtime.canvasWidgetLayoutNodeHidden(layout, candidate_index)) continue;
            if (!canvas_widget_runtime.canvasWidgetLayoutNodeFrameVisible(layout, candidate_index)) continue;
            if (!canvasWidgetNodeHasAncestor(layout, candidate_index, node_index)) continue;
            if (count >= output.len) {
                overflow = true;
                break;
            }
            output[count] = .{ .frame = candidate.frame.normalized(), .exclusion = true };
            count += 1;
        }
        if (overflow) {
            count = region_start;
            break;
        }
    }
    return count;
}

fn canvasWidgetNodeHasAncestor(layout: canvas.WidgetLayoutTree, node_index: usize, ancestor_index: usize) bool {
    if (node_index >= layout.nodes.len) return false;
    var current: ?usize = layout.nodes[node_index].parent_index;
    while (current) |index| {
        if (index >= layout.nodes.len) return false;
        if (index == ancestor_index) return true;
        current = layout.nodes[index].parent_index;
    }
    return false;
}

fn windowDragRegionsEqual(a: []const platform.WindowDragRegion, b: []const platform.WindowDragRegion) bool {
    if (a.len != b.len) return false;
    for (a, b) |left, right| {
        if (!std.meta.eql(left, right)) return false;
    }
    return true;
}
