/*
 * What Box2D asks for each contact before it solves it: whether a one-way platform lets the body through, how fast a belt
 * drags it along, and whether the contact is with the inner edge between two tiles.
 */
#pragma once

#include "state.h"

/** A one-way platform stops what meets a surface within about 45 degrees of its up side. */
static const float OPEN_SIDE_COS = 0.7f;
/** Metres. How deep a body may be in a platform that did not carry it yet, beside what it fell in the last step. */
static const float ONE_WAY_SLOP = 0.005f;

static Surface* surfaceOf(int shape) {
  int surface = sources.data[shape].surface;
  return surface == 0 ? NULL : surfaces.data + surface - 1;
}

static bool isBelt(const Surface* surface) {
  return surface != NULL && (surface->velocity.x != 0 || surface->velocity.y != 0 || surface->angular != 0);
}

/* A contact keeps in free bits of its flags in which step it last let a body through a platform. */

enum { PASS_SHIFT = 24 };
static uint32_t passStamp(uint64_t step) { return 0x80u | (uint32_t)(step & 0x7f); }
static bool passedIn(const b2ContactSim* contact, uint64_t step) {
  return contact->simFlags >> PASS_SHIFT == passStamp(step);
}

/** A point of a contact, in the world. */
typedef struct {
  b2Vec2 at;
  float separation;
} Meeting;

/** `outward`: normal of the contact, away from the platform. */
static bool letsThrough(const b2ContactSim* contact, const Surface* platform, int platformBody, int otherBody,
                        b2Vec2 outward, const Meeting* points, int count) {
  // Once it carries the body it stays solid until they part.
  if (contact->simFlags & b2_simTouchingFlag) return false;
  b2World* w = internals();
  b2Vec2 up = b2RotateVector(b2GetBodyTransform(w, platformBody).q, platform->up);
  if (b2Dot(outward, up) < OPEN_SIDE_COS) return true;
  b2BodyId platformId = bodyAt(platformBody), otherId = bodyAt(otherBody);
  b2Vec2 v = b2Sub(b2Body_GetLinearVelocity(otherId), b2Body_GetLinearVelocity(platformId));
  if (b2Dot(v, up) > 2e-5f * unitsPerMeter) return true;
  bool wasAbove = !passedIn(contact, w->stepIndex - 1);
  for (int i = 0; i < count; i++) {
    b2Vec2 way = b2Sub(b2Body_GetWorldPointVelocity(otherId, points[i].at),
                       b2Body_GetWorldPointVelocity(platformId, points[i].at));
    float sunk = wasAbove ? b2MaxFloat(0, -b2Dot(way, up) * stepTime) : 0;
    if (-points[i].separation > ONE_WAY_SLOP * unitsPerMeter + sunk + platform->margin) return true;
  }
  return false;
}

/** The same, and notes it. */
static bool passesThrough(b2ContactSim* contact, const Surface* platform, int platformBody, int otherBody, b2Vec2 outward) {
  b2World* w = internals();
  const b2Manifold* manifold = &contact->manifold;
  b2Vec2 origin = b2GetBodyTransform(w, w->shapes.data[contact->shapeIdA].bodyId).p;
  Meeting points[2];
  for (int i = 0; i < manifold->pointCount; i++) {
    points[i] = (Meeting){b2Add(origin, manifold->points[i].anchorA), manifold->points[i].separation};
  }
  if (!letsThrough(contact, platform, platformBody, otherBody, outward, points, manifold->pointCount)) return false;
  contact->simFlags = (contact->simFlags & ((1u << PASS_SHIFT) - 1)) | passStamp(w->stepIndex) << PASS_SHIFT;
  return true;
}

/** Velocity of the surface at `point`, relative to its body. */
static b2Vec2 beltVelocity(const Surface* surface, int body, b2Vec2 point) {
  if (!isBelt(surface)) return b2Vec2_zero;
  b2Transform transform = b2GetBodyTransform(internals(), body);
  b2Vec2 arm = b2Sub(point, b2TransformPoint(transform, surface->center));
  return b2Add(b2RotateVector(transform.q, surface->velocity), b2CrossSV(surface->angular, arm));
}

/*
 * Static polygons and edges of chains that lie entirely below a face that the body is on cannot be in its way. Without
 * this, what slides over a row of tiles, sunk in by a hair, runs into the side of the next one. Only a real contact with the
 * face counts, so what carries the body is never ignored. A one-way platform counts while it
 * carries the body.
 */

/** Metres a shape may stick out of a floor and still count as part of it. */
static const float FLUSH = 0.001f;
/** Cosine above which two directions count as the same: within 0.8 degrees. */
static const float PARALLEL = 0.9999f;

typedef struct {
  /** The static shape in question, and the one that meets it. */
  int hidden, other;
  /** Of the body of `other`, and how it moves from there. */
  b2Transform pose;
  b2Vec2 motion;
  /** Away from `hidden`. */
  b2Vec2 normal;
  bool isHidden;
} Seam;

/** The faces of a polygon or the edge of a chain: `normals[i]` at `points[i]`. */
typedef struct {
  const b2Vec2* points;
  const b2Vec2* normals;
  int pointCount, faceCount;
  float radius;
} Faces;

/** `edgeNormal`: room for that of an edge. Without faces for any other shape. */
static Faces facesOf(const b2Shape* shape, b2Vec2* edgeNormal) {
  if (shape->type == b2_polygonShape) {
    const b2Polygon* p = &shape->polygon;
    return (Faces){p->vertices, p->normals, p->count, p->count, p->radius};
  }
  if (shape->type != b2_chainSegmentShape) return (Faces){0};
  const b2Segment* edge = &shape->chainSegment.segment;
  *edgeNormal = b2RightPerp(b2Normalize(b2Sub(edge->point2, edge->point1)));
  return (Faces){&edge->point1, edgeNormal, 2, 1, 0};
}

static b2LocalManifold touchFloor(const b2Shape* floor, const b2Shape* shape, b2Transform pose) {
  b2SimplexCache cache = {0};
  if (floor->type == b2_chainSegmentShape) {
    const b2ChainSegment* edge = &floor->chainSegment;
    switch (shape->type) {
      case b2_circleShape:
        return b2CollideChainSegmentAndCircle(edge, &shape->circle, pose);
      case b2_capsuleShape:
        return b2CollideChainSegmentAndCapsule(edge, &shape->capsule, pose, &cache);
      case b2_polygonShape:
        return b2CollideChainSegmentAndPolygon(edge, &shape->polygon, pose, &cache);
      default:
        return (b2LocalManifold){0};
    }
  }
  switch (shape->type) {
    case b2_circleShape:
      return b2CollidePolygonAndCircle(&floor->polygon, &shape->circle, pose);
    case b2_capsuleShape:
      return b2CollidePolygonAndCapsule(&floor->polygon, &shape->capsule, pose);
    case b2_polygonShape:
      return b2CollidePolygons(&floor->polygon, &shape->polygon, pose);
    default:
      return (b2LocalManifold){0};
  }
}

static bool isBelow(const Faces* faces, b2Transform pose, b2Vec2 normal, float height) {
  for (int i = 0; i < faces->pointCount; i++) {
    if (b2Dot(b2TransformPoint(pose, faces->points[i]), normal) > height - faces->radius) return false;
  }
  return true;
}

static const b2ContactSim* contactBetween(int shape, int other) {
  b2World* w = internals();
  for (int key = w->bodies.data[w->shapes.data[other].bodyId].headContactKey; key != B2_NULL_INDEX;) {
    b2Contact* contact = w->contacts.data + (key >> 1);
    key = contact->edges[key & 1].nextKey;
    if (contact->shapeIdA != shape && contact->shapeIdB != shape) continue;
    if (contact->shapeIdA == other || contact->shapeIdB == other) return b2GetContactSim(w, contact);
  }
  return NULL;
}

/** Whether a one-way platform is solid for `other` in this step. `manifold`: of the two, relative to the platform's body. */
static bool carries(int platform, int other, const b2LocalManifold* manifold) {
  b2World* w = internals();
  const b2ContactSim* contact = contactBetween(platform, other);
  if (contact == NULL || passedIn(contact, w->stepIndex)) return false;
  int bodies[2] = {w->shapes.data[platform].bodyId, w->shapes.data[other].bodyId};
  b2Transform at = b2GetBodyTransform(w, bodies[0]);
  Meeting points[2];
  for (int i = 0; i < manifold->pointCount; i++) {
    points[i] = (Meeting){b2TransformPoint(at, manifold->points[i].point), manifold->points[i].separation};
  }
  b2Vec2 outward = b2RotateVector(at.q, manifold->normal);
  return !letsThrough(contact, surfaceOf(platform), bodies[0], bodies[1], outward, points, manifold->pointCount);
}

static bool hideBelow(int proxy, uint64_t floorId, void* context) {
  (void)proxy;
  Seam* seam = context;
  b2World* w = internals();
  const b2Shape* floor = w->shapes.data + (int)floorId;
  const b2Shape* hidden = w->shapes.data + seam->hidden;
  const b2Shape* other = w->shapes.data + seam->other;
  b2Vec2 edgeNormals[2];
  Faces faces = facesOf(floor, edgeNormals);
  Faces hiddenFaces = facesOf(hidden, edgeNormals + 1);
  if (floor == hidden || faces.faceCount == 0 || !b2ShouldShapesCollide(floor->filter, other->filter)) return true;
  const Surface* surface = surfaceOf((int)floorId);
  bool isPlatform = surface != NULL && surface->oneWay;

  // Everything relative to the floor.
  b2Transform at = b2GetBodyTransform(w, floor->bodyId);
  b2Transform hiddenPose = b2InvMulTransforms(at, b2GetBodyTransform(w, hidden->bodyId));
  b2Vec2 motion = b2InvRotateVector(at.q, seam->motion);
  b2Vec2 hiddenNormal = b2InvRotateVector(at.q, seam->normal);
  b2LocalManifold manifold;
  bool isKnown = false;
  for (int i = 0; i < faces.faceCount; i++) {
    b2Vec2 normal = faces.normals[i];
    // Two tiles that carry the same box both do.
    if (b2Dot(normal, hiddenNormal) > PARALLEL || b2Dot(normal, motion) < -B2_SPECULATIVE_DISTANCE) continue;
    float height = b2Dot(normal, faces.points[i]) + faces.radius + FLUSH * unitsPerMeter;
    if (!isBelow(&hiddenFaces, hiddenPose, normal, height)) continue;
    if (!isKnown) manifold = touchFloor(floor, other, b2InvMulTransforms(at, seam->pose));
    isKnown = true;
    if (manifold.pointCount == 0) return true;
    if (b2Dot(normal, manifold.normal) <= PARALLEL) continue;
    if (isPlatform && !carries((int)floorId, seam->other, &manifold)) return true;
    seam->isHidden = true;
    return false;
  }
  return true;
}

/** `pose`: of the body of `other`, which moves by `motion` from there. `normal`: away from `shape`. */
static bool isHidden(int shape, int other, b2Transform pose, b2Vec2 motion, b2Vec2 normal) {
  b2World* w = internals();
  const b2Shape* hidden = w->shapes.data + shape;
  if (hidden->type != b2_polygonShape && hidden->type != b2_chainSegmentShape) return false;
  if (w->bodies.data[hidden->bodyId].type != b2_staticBody) return false;
  Seam seam = {shape, other, pose, motion, normal, false};
  b2AABB box = grow(b2ComputeShapeAABB(w->shapes.data + other, pose), B2_SPECULATIVE_DISTANCE);
  b2DynamicTree* tree = w->broadPhase.trees + b2_staticBody;
  b2DynamicTree_OverlapAABB(tree, box, B2_DEFAULT_MASK_BITS, hideBelow, &seam);
  return seam.isHidden;
}

static void judgeContact(b2ShapeId a, b2ShapeId b, b2Manifold* manifold, void* context) {
  (void)context;
  b2ContactSim* contact = (b2ContactSim*)((char*)manifold - offsetof(b2ContactSim, manifold));
  int shapes[2] = {a.index1 - 1, b.index1 - 1};
  b2World* w = internals();
  int bodies[2] = {w->shapes.data[shapes[0]].bodyId, w->shapes.data[shapes[1]].bodyId};
  Surface* sides[2] = {surfaceOf(shapes[0]), surfaceOf(shapes[1])};
  for (int i = 0; i < 2; i++) {
    if (sides[i] == NULL || !sides[i]->oneWay) continue;
    b2Vec2 outward = i == 0 ? manifold->normal : b2Neg(manifold->normal);
    if (!passesThrough(contact, sides[i], bodies[i], bodies[i ^ 1], outward)) continue;
    manifold->pointCount = 0;
    return;
  }
  if (isBelt(sides[0]) || isBelt(sides[1])) {
    b2Vec2 point = b2GetBodyTransform(w, bodies[0]).p;
    for (int i = 0; i < manifold->pointCount; i++) {
      point = b2MulAdd(point, 1.0f / (float)manifold->pointCount, manifold->points[i].anchorA);
    }
    b2Vec2 drag = b2Sub(beltVelocity(sides[0], bodies[0], point), beltVelocity(sides[1], bodies[1], point));
    contact->tangentSpeed = b2Dot(drag, b2RightPerp(manifold->normal));
  }
  for (int i = 0; i < 2; i++) {
    b2Vec2 outward = i == 0 ? manifold->normal : b2Neg(manifold->normal);
    b2Transform pose = b2GetBodyTransform(w, bodies[i ^ 1]);
    if (isHidden(shapes[i], shapes[i ^ 1], pose, b2Vec2_zero, outward)) manifold->pointCount = 0;
  }
}

/**
 * Whether `center` was in front of the surface of a moving body when the step began. Box2D sweeps only against where that
 * body ended. If it pushed the fast one ahead of it, the way there seems to lead through it from behind.
 */
static bool wasInFront(int body, b2Vec2 center, b2Vec2 point, b2Vec2 normal) {
  const float* before = slots[SLOT(bodyRecords.data[body].entity)].pose;
  b2Transform start = {{before[0], before[1]}, b2MakeRot(before[2])};
  b2Transform end = b2GetBodyTransform(internals(), body);
  b2Vec2 way = b2Sub(b2InvTransformPoint(start, center), b2InvTransformPoint(end, point));
  return b2Dot(way, b2InvRotateVector(end.q, normal)) > 0;
}

/** Whether a fast body stops at this shape. `normal` points from `targetId` to the body. */
static bool judgeSweep(b2ShapeId targetId, b2ShapeId fastId, b2Vec2 point, b2Vec2 normal, void* context) {
  (void)context;
  int target = targetId.index1 - 1, fast = fastId.index1 - 1;
  b2World* w = internals();
  int targetBody = w->shapes.data[target].bodyId;
  b2Body* body = w->bodies.data + w->shapes.data[fast].bodyId;
  const b2BodySim* sim = b2GetBodySim(w, body);
  if (w->bodies.data[targetBody].type != b2_staticBody) {
    if (!wasInFront(targetBody, sim->center0, point, normal)) return false;
  } else {
    b2Transform start = {b2Sub(sim->center0, b2RotateVector(sim->rotation0, sim->localCenter)), sim->rotation0};
    if (isHidden(target, fast, start, b2Sub(sim->center, sim->center0), normal)) return false;
  }
  const Surface* platform = surfaceOf(target);
  if (platform == NULL || !platform->oneWay) return true;
  if (b2Dot(normal, b2RotateVector(b2GetBodyTransform(w, targetBody).q, platform->up)) < OPEN_SIDE_COS) return false;
  for (int key = body->headContactKey; key != B2_NULL_INDEX;) {
    b2Contact* contact = w->contacts.data + (key >> 1);
    key = contact->edges[key & 1].nextKey;
    if (contact->shapeIdA != target && contact->shapeIdB != target) continue;
    if (contact->shapeIdA != fast && contact->shapeIdB != fast) continue;
    return !passedIn(b2GetContactSim(w, contact), w->stepIndex);
  }
  return true;
}
