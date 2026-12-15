/* What all parts of the wrapper share: the simulated world, what belongs to it, and the tables for JavaScript. */
#pragma once

#include "box2d/box2d.h"
#include "box2d/collision.h"

// The public interface has no access to the static tree while the world is stepping (the seam rule needs it), to Box2D's
// own buffer for images, to the private part of contacts, or to ids by index.
#include "body.h"
#include "broad_phase.h"
#include "contact.h"
#include "dynamic_tree.h"
#include "island.h"
#include "joint.h"
#include "physics_world.h"
#include "recording.h"
#include "shape.h"
#include "snapshot.h"
#include "solver_set.h"

#include <float.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define EXPORT(name) __attribute__((export_name(#name))) name
#define SLOT(entity) ((entity) & 0xffff)

enum { IO_WORDS = 65536 };
/** Kinds of shapes. */
enum { CIRCLE, CAPSULE, POLYGON, SEGMENT, CHAIN, LOOP };

/** Grows `*data` to at least `count` elements; new ones are 0. */
static void reserve(void** data, int* capacity, int count, int elementSize) {
  if (count <= *capacity) return;
  int larger = 2 * *capacity > count ? 2 * *capacity : count;
  *data = realloc(*data, (size_t)larger * elementSize);
  memset((char*)*data + (size_t)*capacity * elementSize, 0, (size_t)(larger - *capacity) * elementSize);
  *capacity = larger;
}
#define ARRAY(type) struct { type* data; int capacity; }
#define RESERVE(array, count) reserve((void**)&(array).data, &(array).capacity, count, sizeof *(array).data)
#define CLEAR(array) \
  if ((array).capacity > 0) memset((array).data, 0, (size_t)(array).capacity * sizeof *(array).data)

/*
 * Part of the image, by Box2D's index. Free places are 0. A `print` is the hash of everything the game can change about
 * something; JavaScript compares it with that of the components, so that a restored world needs no other memory.
 */

typedef struct {
  /** 0: the body that carries the copied tiles. */
  uint32_t entity;
  /** As the components know it, not limited to one turn. */
  float angle;
  uint32_t print;
  /** Of what areas did to it in the last step, 0 for nothing. */
  uint32_t fieldPrint;
  /** Whether the game wants it to hit moving bodies at any speed. */
  uint32_t bullet;
  /** The box around a dynamic body in which all tiles are copied; empty until there is one. */
  b2AABB region;
} BodyRecord;

typedef struct {
  uint32_t entity;
  /** Of what cannot be changed without a new joint, and of the rest. */
  uint32_t kindPrint, print;
  uint32_t motorRuns;
} JointRecord;

/** Where a shape comes from: the collider of an entity if `content` is 0, else a tile of static ground. */
typedef struct {
  uint32_t owner;
  /** Index in `surfaces` plus 1, or 0. */
  int32_t surface;
  union {
    struct {
      int32_t chunkX, chunkY;
      uint32_t tile;
    };
    uint32_t print;
  };
  /** Of a tile. Those of an owner with the same one are like one collider. */
  uint32_t tag;
  /** Hash of everything about the tile. */
  uint64_t content;
} Source;

/** What is one-way or drags things along. Everything relative to the body. A free place has print 0, and tiles have 1. */
typedef struct {
  uint32_t print;
  uint32_t oneWay;
  float margin;
  b2Vec2 up;
  b2Vec2 velocity;
  float angular;
  b2Vec2 center;
} Surface;

static ARRAY(BodyRecord) bodyRecords;
static ARRAY(JointRecord) jointRecords;
static ARRAY(Source) sources;
static ARRAY(Surface) surfaces;
/** Places used so far. Not the capacity: that depends on what else this machine did. */
static int surfaceCount;
/** Box2D's index of the body that carries the copied tiles, plus 1. */
static int tileBody;

/** Derived from the above, by entity slot: what JavaScript compares the components with. `native.ts` knows the layout. */
typedef struct {
  uint32_t body, type, isAsleep, bodyPrint, fieldPrint;
  /** x, y, angle, vx, vy, angular velocity */
  float pose[6];
  uint32_t collider, colliderPrint, surfacePrint;
  uint32_t joint, jointKindPrint, jointPrint;
  /** Box2D's indices plus 1. */
  int bodyIndex, shapeIndex, jointIndex;
} Slot;
static Slot* slots;
static int slotCount;

static b2WorldId world;
static float unitsPerMeter = 1;
static float stepTime;
static union {
  float f[IO_WORDS];
  uint32_t u[IO_WORDS];
} io;

/** By Box2D's index: 1 for bodies made since the last step. What is new does not wake what is just as new. */
static ARRAY(uint8_t) isNewBody;
/** Shapes that came or moved since the last step and may disturb bodies that sleep there. */
static ARRAY(int) disturbing;
static int disturbingCount;

/** Returns the index in `surfaces` plus 1. */
static int addSurface(Surface surface) {
  int free = 0;
  while (free < surfaceCount && surfaces.data[free].print != 0) free++;
  RESERVE(surfaces, free + 1);
  surfaceCount = b2MaxInt(surfaceCount, free + 1);
  surfaces.data[free] = surface;
  return free + 1;
}

static void removeSurface(int surface) {
  if (surface != 0) surfaces.data[surface - 1] = (Surface){0};
  while (surfaceCount > 0 && surfaces.data[surfaceCount - 1].print == 0) surfaceCount--;
}

static b2World* internals(void) { return b2GetWorldFromId(world); }

static b2BodyId bodyAt(int index) { return b2MakeBodyId(internals(), index); }
static b2BodyId bodyIn(int slot) { return slot == 0 ? bodyAt(tileBody - 1) : bodyAt(slots[slot].bodyIndex - 1); }
static b2ShapeId shapeAt(int index) {
  return (b2ShapeId){index + 1, world.index1 - 1, internals()->shapes.data[index].generation};
}

static b2AABB grow(b2AABB box, float by) {
  return (b2AABB){{box.lowerBound.x - by, box.lowerBound.y - by}, {box.upperBound.x + by, box.upperBound.y + by}};
}

static void disturb(int shape) {
  RESERVE(disturbing, disturbingCount + 1);
  disturbing.data[disturbingCount++] = shape;
}

/** Wakes what touches the body, or only this shape of it, and for the whole body also what is joined to it. */
static void wakeNeighbours(int bodyIndex, int onlyShape) {
  b2World* w = internals();
  for (int key = w->bodies.data[bodyIndex].headContactKey; key != B2_NULL_INDEX;) {
    const b2Contact* contact = w->contacts.data + (key >> 1);
    int other = contact->edges[(key & 1) ^ 1].bodyId;
    bool touches = (contact->flags & b2_contactTouchingFlag) != 0;
    bool counts = onlyShape < 0 || contact->shapeIdA == onlyShape || contact->shapeIdB == onlyShape;
    key = contact->edges[key & 1].nextKey;
    if (touches && counts) b2WakeBody(w, w->bodies.data + other);
  }
  if (onlyShape >= 0) return;
  for (int key = w->bodies.data[bodyIndex].headJointKey; key != B2_NULL_INDEX;) {
    const b2Joint* joint = w->joints.data + (key >> 1);
    int other = joint->edges[(key & 1) ^ 1].bodyId;
    key = joint->edges[key & 1].nextKey;
    b2WakeBody(w, w->bodies.data + other);
  }
}

static void wakeAll(void) {
  b2World* w = internals();
  for (int i = b2_firstSleepingSet; i < w->solverSets.count; i++) {
    if (w->solverSets.data[i].bodySims.count > 0) b2WakeSolverSet(w, i);
  }
}

static bool wakeIfNear(int proxy, uint64_t shape, void* context) {
  (void)proxy;
  b2World* w = internals();
  const b2Shape* a = w->shapes.data + *(int*)context;
  const b2Shape* b = w->shapes.data + (int)shape;
  b2Body* body = w->bodies.data + b->bodyId;
  if (body->setIndex < b2_firstSleepingSet || isNewBody.data[body->id] || !b2ShouldShapesCollide(a->filter, b->filter)) {
    return true;
  }
  b2DistanceInput input = {0};
  input.proxyA = b2MakeShapeDistanceProxy(a);
  input.proxyB = b2MakeShapeDistanceProxy(b);
  input.transform = b2InvMulTransforms(b2GetBodyTransform(w, a->bodyId), b2GetBodyTransform(w, b->bodyId));
  input.useRadii = true;
  b2SimplexCache cache = {0};
  if (b2ComputeShapeDistance(&input, &cache, NULL, 0).distance <= B2_SPECULATIVE_DISTANCE) b2WakeBody(w, body);
  return true;
}

static void wakeDisturbed(void) {
  b2World* w = internals();
  RESERVE(isNewBody, w->bodies.count);
  for (int i = 0; i < disturbingCount; i++) {
    int shape = disturbing.data[i];
    if (w->shapes.data[shape].id != shape) continue;
    b2AABB box = grow(w->shapes.data[shape].aabb, B2_SPECULATIVE_DISTANCE);
    b2DynamicTree_OverlapAABB(w->broadPhase.trees + b2_dynamicBody, box, B2_DEFAULT_MASK_BITS, wakeIfNear, &shape);
  }
  disturbingCount = 0;
}
