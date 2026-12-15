/*
 * Which colliders touch. Box2D reports shapes, and already when they are only near each other. A collider can have many
 * shapes, and all tiles of an owner with the same tag are one collider.
 */
#pragma once

#include "surfaces.h"

/** By Box2D's index of the contact; part of the image. The collider with the lower slot is `a`. */
typedef struct {
  /** Of the contact, 0 if it does not count as touching. */
  uint32_t generation;
  uint32_t a, b;
  /** See `Source`: that of `a` | that of `b` << 8. */
  uint32_t tags;
  uint32_t bodyA, bodyB;
  b2Vec2 normal;
  /** The deepest one. */
  b2Vec2 point;
} Touch;

/** A contact that began to count in this step, or no longer does. */
typedef struct {
  Touch touch;
  bool begins;
  float separation;
} Change;

static ARRAY(Touch) touches;
static int touchCount;
static ARRAY(Change) changes;
static int changeCount;

/** What JavaScript reads after a step. */
static ARRAY(uint32_t) output;
static int outputSize;

static void put(uint32_t word) {
  RESERVE(output, outputSize + 1);
  output.data[outputSize++] = word;
}

static void putFloat(float number) {
  uint32_t word;
  memcpy(&word, &number, 4);
  put(word);
}

static void addChange(const Touch* touch, bool begins, float separation) {
  RESERVE(changes, changeCount + 1);
  changes.data[changeCount++] = (Change){*touch, begins, separation};
}

static uint32_t ownerBody(int shape) {
  uint32_t entity = bodyRecords.data[internals()->shapes.data[shape].bodyId].entity;
  return entity == 0 ? sources.data[shape].owner : entity;
}

/** Writes the normal and the point, and for a new one everything. Returns the separation. */
static float describe(Touch* touch, const b2Contact* contact, const b2ContactSim* sim) {
  int a = contact->shapeIdA, b = contact->shapeIdB;
  bool swap = SLOT(sources.data[a].owner) > SLOT(sources.data[b].owner);
  if (touch->generation == 0) {
    if (swap) a = contact->shapeIdB, b = contact->shapeIdA;
    touch->generation = contact->generation;
    touch->a = sources.data[a].owner;
    touch->b = sources.data[b].owner;
    touch->tags = sources.data[a].tag | sources.data[b].tag << 8;
    touch->bodyA = ownerBody(a);
    touch->bodyB = ownerBody(b);
  }
  const b2ManifoldPoint* deepest = sim->manifold.points;
  if (sim->manifold.pointCount == 2 && deepest[1].separation < deepest[0].separation) deepest++;
  touch->normal = swap ? b2Neg(sim->manifold.normal) : sim->manifold.normal;
  b2World* w = internals();
  b2Vec2 center = b2GetBodySim(w, w->bodies.data + contact->edges[0].bodyId)->center;
  touch->point = b2Add(center, deepest->anchorA);
  return deepest->separation;
}

static bool isMoving(const b2Body* body) {
  const b2BodyState* state = b2GetBodyState(internals(), (b2Body*)body);
  return state != NULL &&
         (state->linearVelocity.x != 0 || state->linearVelocity.y != 0 || state->angularVelocity != 0);
}

/** A body cannot rest on something that moves or drags it along, however slowly. */
static void keepAwakeBy(const b2Contact* contact) {
  b2World* w = internals();
  b2Body* a = w->bodies.data + contact->edges[0].bodyId;
  b2Body* b = w->bodies.data + contact->edges[1].bodyId;
  bool moves = (a->type == b2_kinematicBody && isMoving(a)) || (b->type == b2_kinematicBody && isMoving(b)) ||
               isBelt(surfaceOf(contact->shapeIdA)) || isBelt(surfaceOf(contact->shapeIdB));
  if (moves) a->sleepTime = b->sleepTime = 0;
}

/** Compares the contacts with those of the last step. */
static void updateTouches(void) {
  b2World* w = internals();
  RESERVE(touches, w->contacts.count);
  changeCount = 0;
  // Of a world before this one.
  for (int i = w->contacts.count; i < touchCount; i++) {
    if (touches.data[i].generation != 0) addChange(touches.data + i, false, 0);
    touches.data[i] = (Touch){0};
  }
  touchCount = w->contacts.count;
  for (int i = 0; i < touchCount; i++) {
    Touch* touch = touches.data + i;
    b2Contact* contact = w->contacts.data + i;
    bool near = contact->setIndex != B2_NULL_INDEX && (contact->flags & b2_contactTouchingFlag) != 0;
    if (touch->generation != 0 && (!near || contact->generation != touch->generation)) {
      addChange(touch, false, 0);
      *touch = (Touch){0};
    }
    if (!near || (touch->generation != 0 && contact->setIndex != b2_awakeSet)) continue;
    const b2ContactSim* sim = b2GetContactSim(w, contact);
    if (touch->generation != 0) {
      describe(touch, contact, sim);
    } else {
      bool touching = false;
      for (int k = 0; k < sim->manifold.pointCount; k++) {
        const b2ManifoldPoint* point = sim->manifold.points + k;
        touching |= point->totalNormalImpulse > 0 || point->separation <= 0;
      }
      if (!touching) continue;
      addChange(touch, true, describe(touch, contact, sim));
      changes.data[changeCount - 1].touch = *touch;
    }
    if (contact->setIndex == b2_awakeSet) keepAwakeBy(contact);
  }
}

static bool isSamePair(const Touch* p, const Touch* q) { return p->a == q->a && p->b == q->b && p->tags == q->tags; }

static int countTouches(const Touch* pair) {
  b2World* w = internals();
  // Over the contacts of the dynamic body: the other one can be static and have very many.
  const b2Body* body = NULL;
  for (int side = 0; side < 2; side++) {
    uint32_t collider = side == 0 ? pair->a : pair->b;
    if (slots[SLOT(collider)].collider != collider) continue;
    const b2Body* its = w->bodies.data + w->shapes.data[slots[SLOT(collider)].shapeIndex - 1].bodyId;
    if (its->type == b2_dynamicBody && (body == NULL || its->contactCount < body->contactCount)) body = its;
  }
  int count = 0;
  for (int key = body == NULL ? B2_NULL_INDEX : body->headContactKey; key != B2_NULL_INDEX;) {
    const Touch* touch = touches.data + (key >> 1);
    count += touch->generation != 0 && isSamePair(touch, pair);
    key = w->contacts.data[key >> 1].edges[key & 1].nextKey;
  }
  return count;
}

static int compareChanges(const void* x, const void* y) {
  const Touch* p = &((const Change*)x)->touch;
  const Touch* q = &((const Change*)y)->touch;
  if (SLOT(p->a) != SLOT(q->a)) return SLOT(p->a) < SLOT(q->a) ? -1 : 1;
  if (SLOT(p->b) != SLOT(q->b)) return SLOT(p->b) < SLOT(q->b) ? -1 : 1;
  if (p->a != q->a) return p->a < q->a ? -1 : 1;
  if (p->b != q->b) return p->b < q->b ? -1 : 1;
  if (p->tags != q->tags) return p->tags < q->tags ? -1 : 1;
  float a = ((const Change*)x)->separation, b = ((const Change*)y)->separation;
  return a < b ? -1 : a > b ? 1 : 0;
}

static int putEvents(bool begins) {
  int events = 0;
  for (int i = 0, next; i < changeCount; i = next) {
    const Touch* pair = &changes.data[i].touch;
    const Change* shown = NULL;
    int more = 0;
    for (next = i; next < changeCount; next++) {
      const Change* change = changes.data + next;
      if (!isSamePair(&change->touch, pair)) break;
      more += change->begins ? 1 : -1;
      if (change->begins == begins && shown == NULL) shown = change;
    }
    if (shown == NULL) continue;
    int now = countTouches(pair);
    int before = now - more;
    if (begins ? before > 0 || now == 0 : before == 0 || now > 0) continue;
    const Touch* touch = &shown->touch;
    put(!begins);
    put(touch->a);
    put(touch->b);
    put(touch->bodyA);
    put(touch->bodyB);
    put(touch->tags);
    putFloat(touch->normal.x);
    putFloat(touch->normal.y);
    putFloat(touch->point.x);
    putFloat(touch->point.y);
    events++;
  }
  return events;
}

/** First what ended, each in the order of the slots. Returns the number of events. */
static int putTouchEvents(void) {
  if (changeCount == 0) return 0;
  qsort(changes.data, changeCount, sizeof(Change), compareChanges);
  int events = putEvents(false);
  return events + putEvents(true);
}
