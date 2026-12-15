/* Bodies and their colliders, as JavaScript takes them over from the components. */
#pragma once

#include "surfaces.h"
#include "terrain.h"
#include "touches.h"

static bool isAsleep(const b2Body* body) { return body->type == b2_dynamicBody && body->setIndex >= b2_firstSleepingSet; }

/** `turn`: how far it probably turned since its angle was last read. */
static void readPose(int index, float turn) {
  b2BodyId id = bodyAt(index);
  BodyRecord* record = bodyRecords.data + index;
  b2Rot q = b2Body_GetRotation(id);
  const float fullTurn = 6.28318530718f;
  float angle = atan2f(q.s, q.c);
  angle += fullTurn * roundf((record->angle + turn - angle) / fullTurn);
  // What the game set stays as it is, not as its sine and cosine say.
  if (fabsf(angle - record->angle) > 2.4e-7f * b2MaxFloat(1, fabsf(angle))) record->angle = angle;

  Slot* slot = slots + SLOT(record->entity);
  b2Vec2 position = b2Body_GetPosition(id);
  b2Vec2 velocity = b2Body_GetLinearVelocity(id);
  slot->pose[0] = position.x;
  slot->pose[1] = position.y;
  slot->pose[2] = record->angle;
  slot->pose[3] = velocity.x;
  slot->pose[4] = velocity.y;
  slot->pose[5] = b2Body_GetAngularVelocity(id);
}

static void fillBodySlot(int index) {
  const BodyRecord* record = bodyRecords.data + index;
  Slot* slot = slots + SLOT(record->entity);
  slot->body = record->entity;
  slot->type = internals()->bodies.data[index].type;
  slot->bodyPrint = record->print;
  slot->fieldPrint = record->fieldPrint;
  slot->bodyIndex = index + 1;
  // Later only after a step: the game's wish is compared with how that left it.
  slot->isAsleep = isAsleep(internals()->bodies.data + index);
  readPose(index, 0);
}

/** `c`, `s`: cosine and sine of `angle`. */
void EXPORT(add_body)(uint32_t entity, int type, float x, float y, float angle, float c, float s, float vx, float vy,
                      float angular, int asleep) {
  b2BodyDef def = b2DefaultBodyDef();
  def.type = (b2BodyType)type;
  def.position = (b2Vec2){x, y};
  def.rotation = b2NormalizeRot((b2Rot){c, s});
  def.linearVelocity = (b2Vec2){vx, vy};
  def.angularVelocity = angular;
  def.isAwake = !asleep;
  int index = b2CreateBody(world, &def).index1 - 1;
  RESERVE(bodyRecords, index + 1);
  RESERVE(isNewBody, index + 1);
  bodyRecords.data[index] = (BodyRecord){.entity = entity, .angle = angle};
  isNewBody.data[index] = 1;
  fillBodySlot(index);
}

static void forgetShape(int shape) {
  Source* source = sources.data + shape;
  if (source->content == 0) {
    Slot* slot = slots + SLOT(source->owner);
    slot->collider = slot->colliderPrint = slot->surfacePrint = 0;
    slot->shapeIndex = 0;
    // All segments of a chain share it.
    removeSurface(source->surface);
  }
  *source = (Source){0};
}

static void forgetJoint(int joint) {
  JointRecord* record = jointRecords.data + joint;
  Slot* slot = slots + SLOT(record->entity);
  slot->joint = slot->jointKindPrint = slot->jointPrint = 0;
  slot->jointIndex = 0;
  *record = (JointRecord){0};
}

/** With all its colliders and joints. */
void EXPORT(remove_body)(int slot) {
  int index = slots[slot].bodyIndex - 1;
  b2World* w = internals();
  wakeNeighbours(index, -1);
  for (int i = w->bodies.data[index].headShapeId; i != B2_NULL_INDEX; i = w->shapes.data[i].nextShapeId) forgetShape(i);
  // A key is the joint's index << 1 | which of its ends this is.
  for (int key = w->bodies.data[index].headJointKey; key != B2_NULL_INDEX;) {
    const b2Joint* joint = w->joints.data + (key >> 1);
    forgetJoint(key >> 1);
    key = joint->edges[key & 1].nextKey;
  }
  b2DestroyBody(bodyAt(index));
  bodyRecords.data[index] = (BodyRecord){0};
  Slot* gone = slots + slot;
  gone->body = gone->type = gone->isAsleep = gone->bodyPrint = gone->fieldPrint = 0;
  gone->bodyIndex = 0;
  memset(gone->pose, 0, sizeof gone->pose);
}

static void disturbAll(const b2Body* body) {
  const b2Shape* shapes = internals()->shapes.data;
  for (int i = body->headShapeId; i != B2_NULL_INDEX; i = shapes[i].nextShapeId) disturb(i);
}

/** The game put it somewhere else. */
void EXPORT(set_transform)(int slot, float x, float y, float angle, float c, float s) {
  int index = slots[slot].bodyIndex - 1;
  b2World* w = internals();
  wakeNeighbours(index, -1);
  b2WakeBody(w, w->bodies.data + index);
  b2Body_SetTransform(bodyAt(index), (b2Vec2){x, y}, b2NormalizeRot((b2Rot){c, s}));
  bodyRecords.data[index].angle = angle;
  readPose(index, 0);
  if (w->bodies.data[index].type != b2_dynamicBody) disturbAll(w->bodies.data + index);
}

void EXPORT(set_velocity)(int slot, float vx, float vy, float angular) {
  int index = slots[slot].bodyIndex - 1;
  b2BodyId body = bodyAt(index);
  if (internals()->bodies.data[index].type == b2_kinematicBody) wakeNeighbours(index, -1);
  b2Body_SetLinearVelocity(body, (b2Vec2){vx, vy});
  b2Body_SetAngularVelocity(body, angular);
  readPose(index, 0);
}

void EXPORT(wake_body)(int slot) {
  int index = slots[slot].bodyIndex - 1;
  b2WakeBody(internals(), internals()->bodies.data + index);
}

/** By Box2D's index: 1 if the game wants the body to sleep from now on. */
static ARRAY(uint8_t) wantsSleep;
static bool anyWantsSleep;

void EXPORT(sleep_body)(int slot) {
  RESERVE(wantsSleep, internals()->bodies.count);
  wantsSleep.data[slots[slot].bodyIndex - 1] = 1;
  anyWantsSleep = true;
}

static bool canFallAsleep(const b2Island* island) {
  b2World* w = internals();
  if (!w->enableSleep) return false;
  for (int i = 0; i < island->bodies.count; i++) {
    b2Body* body = w->bodies.data + island->bodies.data[i];
    const b2BodyState* state = b2GetBodyState(w, body);
    if (body->type == b2_dynamicBody && !wantsSleep.data[body->id]) return false;
    if ((body->flags & b2_enableSleep) == 0 || state->linearVelocity.x != 0 || state->linearVelocity.y != 0 ||
        state->angularVelocity != 0) {
      return false;
    }
  }
  return true;
}

/** Those that only touch others that want it too. */
static void putToSleep(void) {
  if (!anyWantsSleep) return;
  b2World* w = internals();
  RESERVE(wantsSleep, w->bodies.count);
  for (int i = 0; i < w->bodies.count; i++) {
    b2Body* body = w->bodies.data + i;
    if (!wantsSleep.data[i] || body->id != i || body->setIndex != b2_awakeSet) continue;
    if (w->islands.data[body->islandId].constraintRemoveCount > 0) b2SplitIsland(w, body->islandId);
    if (canFallAsleep(w->islands.data + body->islandId)) b2TrySleepIsland(w, body->islandId);
  }
  CLEAR(wantsSleep);
  anyWantsSleep = false;
}

/** Contacts remember it from when they were made, and how they were judged last. */
static void judgeAgain(int shape) {
  b2World* w = internals();
  b2Shape* its = w->shapes.data + shape;
  its->enablePreSolveEvents = true;
  for (int key = w->bodies.data[its->bodyId].headContactKey; key != B2_NULL_INDEX;) {
    b2Contact* contact = w->contacts.data + (key >> 1);
    key = contact->edges[key & 1].nextKey;
    if (contact->shapeIdA != shape && contact->shapeIdB != shape) continue;
    b2ContactSim* sim = b2GetContactSim(w, contact);
    sim->simFlags |= b2_simEnablePreSolveEvents;
    sim->simFlags &= ~b2_simRelativeTransformValid;
  }
}

/** `visit` is called for the shape, or for each segment if it is part of a chain. */
static void eachPart(int shape, void (*visit)(int)) {
  b2World* w = internals();
  if (w->shapes.data[shape].type != b2_chainSegmentShape) {
    visit(shape);
    return;
  }
  const b2ChainShape* chain = w->chainShapes.data + w->shapes.data[shape].chainSegment.chainId;
  for (int i = 0; i < chain->segmentCount; i++) visit(chain->shapeIndices[i]);
}

static int givenSurface;
static void giveSurface(int shape) {
  sources.data[shape].surface = givenSurface;
  if (givenSurface != 0) judgeAgain(shape);
}

/**
 * How the collider in `slot` treats what touches it; print 0 for nothing special. `io`: the up side, the velocity, its
 * centre, all relative to the body, then the angular velocity.
 */
void EXPORT(set_surface)(int slot, uint32_t print, int oneWay, float margin) {
  int shape = slots[slot].shapeIndex - 1;
  removeSurface(sources.data[shape].surface);
  const b2Vec2* v = (const b2Vec2*)io.f;
  givenSurface = print == 0 ? 0 : addSurface((Surface){print, (uint32_t)oneWay, margin, v[0], v[1], io.f[6], v[2]});
  eachPart(shape, giveSurface);
  slots[slot].surfacePrint = print;
  wakeNeighbours(internals()->shapes.data[shape].bodyId, -1);
}

static uint32_t givenOwner, givenPrint;
static void giveOwner(int shape) {
  b2World* w = internals();
  RESERVE(sources, shape + 1);
  sources.data[shape] = (Source){.owner = givenOwner, .print = givenPrint};
  // For the seams.
  b2Shape* its = w->shapes.data + shape;
  bool hasSeams = its->type == b2_polygonShape || its->type == b2_chainSegmentShape;
  its->enablePreSolveEvents = hasSeams && w->bodies.data[its->bodyId].type == b2_staticBody;
  disturb(shape);
}

static bool hasShortEdge(const b2Vec2* p, int count, bool isLoop) {
  for (int i = isLoop ? 0 : 1; i < count; i++) {
    if (b2Distance(p[i == 0 ? count - 1 : i - 1], p[i]) <= 1.01f * B2_LINEAR_SLOP) return true;
  }
  return false;
}

/**
 * `io`: the points, relative to the body. `LOOP` is a closed chain of them; `CHAIN` starts and ends with a point that is
 * only a neighbour. Returns whether the shape is possible.
 */
int EXPORT(add_collider)(int bodySlot, uint32_t entity, uint32_t print, int kind, int points, float radius, float friction,
                         float restitution, uint32_t layer, uint32_t mask) {
  b2BodyId body = bodyIn(bodySlot);
  const b2Vec2* p = (const b2Vec2*)io.f;
  b2Filter filter = b2DefaultFilter();
  filter.categoryBits = layer;
  filter.maskBits = mask;
  b2SurfaceMaterial material = b2DefaultSurfaceMaterial();
  material.friction = friction;
  material.restitution = restitution;
  int shape;
  if (kind == CHAIN || kind == LOOP) {
    b2ChainDef def = b2DefaultChainDef();
    bool isLoop = kind == LOOP;
    if (hasShortEdge(isLoop ? p : p + 1, isLoop ? points : points - 2, isLoop)) return 0;
    def.points = isLoop ? p : p + 1;
    def.pointCount = isLoop ? points : points - 2;
    def.isLoop = isLoop;
    if (!isLoop) {
      def.ghost1 = p[0];
      def.ghost2 = p[points - 1];
    }
    def.materials = &material;
    def.materialCount = 1;
    def.filter = filter;
    b2ChainId chain = b2CreateChain(body, &def);
    if (B2_IS_NULL(chain)) return 0;
    shape = internals()->chainShapes.data[chain.index1 - 1].shapeIndices[0];
  } else {
    Geometry geometry;
    kind = makeGeometry(&geometry, kind, p, points, radius);
    if (kind < 0) return 0;
    b2ShapeDef def = b2DefaultShapeDef();
    def.material = material;
    def.filter = filter;
    // `set_body` sets the mass.
    def.density = 0;
    def.updateBodyMass = false;
    b2ShapeId id = createShape(body, &def, kind, &geometry);
    if (B2_IS_NULL(id)) return 0;
    shape = id.index1 - 1;
  }
  givenOwner = entity;
  givenPrint = print;
  eachPart(shape, giveOwner);
  Slot* slot = slots + SLOT(entity);
  slot->collider = entity;
  slot->colliderPrint = print;
  slot->shapeIndex = shape + 1;
  return 1;
}

void EXPORT(remove_collider)(int slot) {
  b2World* w = internals();
  int shape = slots[slot].shapeIndex - 1;
  wakeNeighbours(w->shapes.data[shape].bodyId, -1);
  b2WakeBody(w, w->bodies.data + w->shapes.data[shape].bodyId);
  bool isChain = w->shapes.data[shape].type == b2_chainSegmentShape;
  int chain = isChain ? w->shapes.data[shape].chainSegment.chainId : 0;
  eachPart(shape, forgetShape);
  if (isChain) {
    b2DestroyChain((b2ChainId){chain + 1, world.index1 - 1, w->chainShapes.data[chain].generation});
  } else {
    b2DestroyShape(shapeAt(shape), false);
  }
}

/** After all its colliders. For kinematic bodies only the print counts. Inertia 0: nothing changes its spin. */
void EXPORT(set_body)(int slot, uint32_t print, int bullet, int canSleep, float mass, float inertia, float centerX,
                      float centerY) {
  int index = slots[slot].bodyIndex - 1;
  b2BodyId body = bodyAt(index);
  b2World* w = internals();
  if (!isNewBody.data[index]) b2WakeBody(w, w->bodies.data + index);
  if (w->bodies.data[index].type == b2_dynamicBody) {
    b2Vec2 velocity = b2Body_GetLinearVelocity(body);
    b2Body_SetMassData(body, (b2MassData){mass, {centerX, centerY}, inertia});
    // It means the centre of mass, wherever that is.
    b2Body_SetLinearVelocity(body, velocity);
  } else {
    b2UpdateBodyMassData(w, w->bodies.data + index);
  }
  b2Body_EnableSleeping(body, canSleep);
  bodyRecords.data[index].bullet = (uint32_t)bullet;
  bodyRecords.data[index].print = print;
  slots[slot].bodyPrint = print;
  readPose(index, 0);
}

/** For the next step: its own gravity and damping, with what areas do to them. */
void EXPORT(set_field)(int slot, uint32_t print, float gravityScale, float linearDamping, float angularDamping) {
  int index = slots[slot].bodyIndex - 1;
  b2World* w = internals();
  b2Body* body = w->bodies.data + index;
  if (!isNewBody.data[index]) b2WakeBody(w, body);
  b2BodySim* sim = b2GetBodySim(w, body);
  sim->gravityScale = gravityScale;
  sim->linearDamping = linearDamping;
  sim->angularDamping = angularDamping;
  bodyRecords.data[index].fieldPrint = print;
  slots[slot].fieldPrint = print;
}

/** For the next step, if it is awake. */
void EXPORT(accelerate)(int slot, float x, float y) {
  b2World* w = internals();
  b2Body* body = w->bodies.data + slots[slot].bodyIndex - 1;
  if (body->setIndex != b2_awakeSet) return;
  b2BodySim* sim = b2GetBodySim(w, body);
  sim->force = b2MulAdd(sim->force, body->mass, (b2Vec2){x, y});
}
