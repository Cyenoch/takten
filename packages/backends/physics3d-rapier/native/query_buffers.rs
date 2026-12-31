use crate::dynamics::RawRigidBodySet;
use crate::geometry::{RawBroadPhase, RawColliderSet, RawNarrowPhase, RawShape};
use crate::math::{RawRotation, RawVector};
use crate::utils::{flat_handle, FlatHandle};
use rapier::geometry::Aabb;
use rapier::math::Vector;
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicU32, Ordering};
use wasm_bindgen::prelude::*;

// Count real allocator calls, including temporary allocations freed during a
// single query. The module is single-threaded and counters wrap at 2^32.
struct Counting;
#[global_allocator]
static ALLOCATOR: Counting = Counting;
static ALLOCS: AtomicU32 = AtomicU32::new(0);
// SAFETY: forward each pointer and layout unchanged to the system allocator.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::Relaxed);
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::Relaxed);
        System.realloc(ptr, layout, new_size)
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::Relaxed);
        System.alloc_zeroed(layout)
    }
}
#[wasm_bindgen]
pub fn allocationCount() -> u32 {
    ALLOCS.load(Ordering::Relaxed)
}

#[wasm_bindgen]
impl RawBroadPhase {
    // A count above capacity tells the caller to discard this prefix.
    pub fn candidatesInto(
        &self,
        narrow: &RawNarrowPhase,
        bodies: &RawRigidBodySet,
        colliders: &RawColliderSet,
        center: &RawVector,
        half: &RawVector,
        out: &js_sys::Float64Array,
    ) -> u32 {
        let query = self.0.as_query_pipeline(
            narrow.0.query_dispatcher(),
            &bodies.0,
            &colliders.0,
            Default::default(),
        );
        let bounds = Aabb::new(center.0 - half.0, center.0 + half.0);
        let capacity = out.length();
        let mut size = 0;
        for (handle, _) in query.intersect_aabb_conservative(bounds) {
            if size == capacity {
                return size + 1;
            }
            out.set_index(size, flat_handle(handle.0));
            size += 1;
        }
        size
    }
}
#[wasm_bindgen]
impl RawColliderSet {
    pub fn coCastRayInto(
        &self,
        h: FlatHandle,
        origin: &RawVector,
        dir: &RawVector,
        limit: f32,
        solid: bool,
        out: &js_sys::Float32Array,
    ) -> f32 {
        match self.coCastRayAndGetNormal(h, origin, dir, limit, solid) {
            Some(hit) => {
                hit.normal(out);
                hit.time_of_impact()
            }
            None => -1.0,
        }
    }
    pub fn coCastShapeInto(
        &self,
        h: FlatHandle,
        vel: &RawVector,
        shape: &RawShape,
        pos: &RawVector,
        rot: &RawRotation,
        dir: &RawVector,
        margin: f32,
        limit: f32,
        stop: bool,
        out: &js_sys::Float32Array,
    ) -> bool {
        if let Some(hit) = self.coCastShape(h, vel, shape, pos, rot, dir, margin, limit, stop) {
            hit.getComponents(out);
            true
        } else {
            false
        }
    }
    pub fn coContactShapeInto(
        &self,
        h: FlatHandle,
        shape: &RawShape,
        pos: &RawVector,
        rot: &RawRotation,
        margin: f32,
        out: &js_sys::Float32Array,
    ) -> bool {
        if let Some(hit) = self.coContactShape(h, shape, pos, rot, margin) {
            hit.getComponents(out);
            true
        } else {
            false
        }
    }
}
#[wasm_bindgen]
impl RawRotation {
    pub fn reset(&mut self, x: f32, y: f32, z: f32, w: f32) {
        *self = Self::new(x, y, z, w);
    }
}
#[wasm_bindgen]
impl RawShape {
    // Query shapes are owned exclusively by their query context.
    pub fn reset(&mut self, a: f32, b: f32, c: f32) {
        use rapier::parry::shape::{Capsule, Cuboid, Cylinder};
        let shape = self.0.make_mut();
        if let Some(s) = shape.as_ball_mut() {
            s.radius = a;
        } else if let Some(s) = shape.as_cuboid_mut() {
            *s = Cuboid::new(Vector::new(a, b, c));
        } else if let Some(s) = shape.as_capsule_mut() {
            *s = Capsule::new_y(a, b);
        } else if let Some(s) = shape.as_cylinder_mut() {
            *s = Cylinder::new(a, b);
        } else {
            panic!("expected a query primitive")
        }
    }
}
