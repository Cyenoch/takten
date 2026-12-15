/*
 * Batch interface to Box2D for JavaScript: numbers in, flat arrays out. `io` is the exchange buffer.
 *
 * `world` is simulated. The static tiles of all loaded chunks are in `terrain`, outside of it; `world` only gets copies of
 * the tiles near dynamic bodies. So the size of its image depends on the bodies, not on the map.
 *
 * An image has to contain the same bytes on every machine that computed the same steps, whatever else it did before:
 * going back, loading chunks in another order. So nothing in it may depend on addresses, on the capacity of arrays or on
 * the order in which `terrain` was filled.
 *
 * state.h: what belongs to the simulated world; terrain.h: tiles; surfaces.h: how contacts are judged; touches.h: which
 * colliders touch; bodies.h, joints.h: what JavaScript sets.
 */
#include "joints.h"

float timeToSleep = 0.5f;

uint32_t* EXPORT(io_ptr)(void) { return io.u; }
Slot* EXPORT(slots_ptr)(void) { return slots; }

/** Colliders that overlap sensors; JavaScript finds and compares them. 9 words each, part of the image. */
static ARRAY(uint32_t) pairs;
static int pairWords;

uint32_t* EXPORT(pairs_ptr)(void) { return pairs.data; }
int EXPORT(pair_words)(void) { return pairWords; }
/** Makes room for them, and returns where. */
uint32_t* EXPORT(resize_pairs)(int words) {
  RESERVE(pairs, words);
  pairWords = words;
  return pairs.data;
}

static void forgetPairs(void) {
  CLEAR(touches);
  touchCount = pairWords = 0;
}

static void clearTables(void) {
  CLEAR(bodyRecords);
  CLEAR(jointRecords);
  CLEAR(sources);
  CLEAR(surfaces);
  CLEAR(isNewBody);
  CLEAR(wantsSleep);
  anyWantsSleep = false;
  surfaceCount = disturbingCount = 0;
  memset(slots, 0, (size_t)slotCount * sizeof(Slot));
}

/** Keeps the terrain, and what touched: the next step reports that it ended. */
static void makeWorld(void) {
  if (b2World_IsValid(world)) b2DestroyWorld(world);
  b2WorldDef def = b2DefaultWorldDef();
  def.workerCount = 1;
  // With fewer, a box that lands flat bounces off with a spin. More change nothing.
  def.restitutionIterations = 8;
  world = b2CreateWorld(&def);
  b2World_SetPreSolveCallback(world, judgeContact, judgeSweep, NULL);
  clearTables();
  b2BodyDef ground = b2DefaultBodyDef();
  tileBody = b2CreateBody(world, &ground).index1;
  RESERVE(bodyRecords, tileBody);
  terrainChanged = loaded = true;
  copiedContent = 0;
}

/** Keeps only the terrain. */
void EXPORT(reset_world)(void) {
  forgetPairs();
  makeWorld();
}

static void setUnits(float units) {
  unitsPerMeter = units;
  b2SetLengthUnitsPerMeter(units);
}

/** After the old bodies are removed. Returns 0 if there are others: their shapes depend on it. */
int EXPORT(set_units)(float units) {
  if (units == unitsPerMeter) return 1;
  if (b2World_GetCounters(world).bodyCount > 1) return 0;
  setUnits(units);
  makeWorld();
  return 1;
}

/** Box2D has one message in a step: a velocity is not a number any more. */
static bool isBroken;
static void onMessage(const char* message) { isBroken = true; }

/** Once, before everything else. */
void EXPORT(init)(int count) {
  b2SetLogCallback(onMessage);
  slotCount = count;
  slots = calloc((size_t)count, sizeof(Slot));
  terrain = b2CreateDynamicTree(64);
  reset_world();
}

/** Before bodies are added. */
void EXPORT(begin_sync)(float gravityX, float gravityY, float sleepTime, float dt) {
  b2Vec2 before = b2World_GetGravity(world);
  if (before.x != gravityX || before.y != gravityY) {
    wakeAll();
    b2World_SetGravity(world, (b2Vec2){gravityX, gravityY});
  }
  b2World_EnableSleeping(world, sleepTime > 0);
  // Box2D needs to have seen a body at rest before it can sleep.
  timeToSleep = b2MaxFloat(sleepTime, 2 * dt);
  stepTime = dt;
}

static float speedOf(const b2BodyState* state) { return b2Length(state->linearVelocity); }

static bool isFast(b2Body* body) {
  b2World* w = internals();
  const b2BodyState* state = b2GetBodyState(w, body);
  const b2BodySim* sim = b2GetBodySim(w, body);
  float motion = (speedOf(state) + fabsf(state->angularVelocity) * sim->maxExtent) * stepTime;
  // A bit earlier than Box2D, which looks at the speed after the step.
  return motion > 0.4f * sim->minExtent;
}

static b2AABB sweptBox(b2Body* body) {
  b2Vec2 motion = b2MulSV(stepTime, b2GetBodyState(internals(), body)->linearVelocity);
  b2AABB box = boxOf(body);
  return b2AABB_Union(box, (b2AABB){b2Add(box.lowerBound, motion), b2Add(box.upperBound, motion)});
}

/**
 * Box2D never sweeps a bullet against another one, and nothing that moves against a slow one. So only what is fast becomes
 * one: the bodies the game marked, and those that could jump over a marked one.
 */
static void chooseBullets(void) {
  b2World* w = internals();
  static ARRAY(int) marked;
  int markedCount = 0;
  for (int i = 0; i < w->bodies.count; i++) {
    const b2Body* body = w->bodies.data + i;
    if (body->id != i || body->type != b2_dynamicBody || !bodyRecords.data[i].bullet) continue;
    if (body->headShapeId == B2_NULL_INDEX) continue;
    RESERVE(marked, markedCount + 1);
    marked.data[markedCount++] = i;
  }
  for (int i = 0; i < w->bodies.count; i++) {
    b2Body* body = w->bodies.data + i;
    if (body->id != i || body->type != b2_dynamicBody || body->setIndex != b2_awakeSet) continue;
    if (body->headShapeId == B2_NULL_INDEX) continue;
    bool bullet = markedCount > 0 && isFast(body);
    if (bullet && !bodyRecords.data[i].bullet) {
      b2AABB swept = sweptBox(body);
      bullet = false;
      for (int k = 0; k < markedCount && !bullet; k++) {
        b2Body* other = w->bodies.data + marked.data[k];
        bool rests = other->setIndex != b2_awakeSet || !isFast(other);
        bullet = rests && b2AABB_Overlaps(swept, grow(boxOf(other), REACH * unitsPerMeter));
      }
    }
    if (bullet == b2Body_IsBullet(bodyAt(i))) continue;
    b2Body_SetBullet(bodyAt(i), bullet);
    // So that Box2D asks `judgeSweep`.
    for (int k = body->headShapeId; k != B2_NULL_INDEX; k = w->shapes.data[k].nextShapeId) {
      w->shapes.data[k].enablePreSolveEvents = bullet || sources.data[k].surface != 0;
    }
  }
}

/**
 * Box2D does not look again at a pair that moved less than `B2_SPECULATIVE_DISTANCE` since it found no contact. A fast body
 * that was stopped just before a surface would then have no contact with it, and be too close for a sweep to count.
 */
static void lookAgainForFast(void) {
  b2World* w = internals();
  for (int i = 0; i < w->bodies.count; i++) {
    b2Body* body = w->bodies.data + i;
    if (body->id != i || body->type != b2_dynamicBody || body->setIndex != b2_awakeSet || !isFast(body)) continue;
    for (int key = body->headContactKey; key != B2_NULL_INDEX;) {
      b2Contact* contact = w->contacts.data + (key >> 1);
      key = contact->edges[key & 1].nextKey;
      if (contact->flags & b2_contactTouchingFlag) continue;
      b2GetContactSim(w, contact)->simFlags &= ~b2_simRelativeTransformValid;
    }
  }
}

/** What Box2D would let fall asleep too early: slow kinematic bodies, and dynamic ones without a size, however they spin. */
static void keepMovingAwake(void) {
  b2World* w = internals();
  for (int i = 0; i < w->bodies.count; i++) {
    b2Body* body = w->bodies.data + i;
    if (body->id != i) continue;
    bool mayMove = body->type == b2_kinematicBody ? isMoving(body) : body->headShapeId == B2_NULL_INDEX;
    if (mayMove) body->sleepTime = 0;
  }
}

/** Of the bodies outside their region, the one that got farthest since its pose was read. */
static void reportWorst(b2World* w) {
  float farthest = -1;
  for (int i = 0; i < w->bodies.count; i++) {
    const b2Body* body = w->bodies.data + i;
    if (!hasRegion(body, i) || body->setIndex != b2_awakeSet) continue;
    if (b2AABB_Contains(bodyRecords.data[i].region, boxOf(body))) continue;
    const float* before = slots[SLOT(bodyRecords.data[i].entity)].pose;
    b2BodyId id = bodyAt(i);
    float way = b2Distance(b2Body_GetPosition(id), (b2Vec2){before[0], before[1]});
    if (way <= farthest) continue;
    farthest = way;
    io.u[0] = bodyRecords.data[i].entity;
    io.f[1] = b2Length(b2Body_GetLinearVelocity(id));
    io.f[2] = way;
  }
}

static void reportBroken(b2World* w) {
  for (int i = 0; i < w->bodies.count; i++) {
    b2Body* body = w->bodies.data + i;
    if (body->id != i || bodyRecords.data[i].entity == 0 || body->setIndex != b2_awakeSet) continue;
    const b2BodyState* state = b2GetBodyState(w, body);
    if (b2IsValidVec2(state->linearVelocity) && b2IsValidFloat(state->angularVelocity)) continue;
    io.u[0] = bodyRecords.data[i].entity;
    return;
  }
}

/** `DET_TRIG_MAX` of `@takten/math`: the game cannot use an angle beyond it. */
static const float MAX_ANGLE = 17179869184.0f;

/** Finds an awake body that would get an angle the game cannot use, as `readPose` computes it. */
static bool reportRunaway(b2World* w) {
  for (int i = 0; i < w->bodies.count; i++) {
    b2Body* body = w->bodies.data + i;
    if (body->id != i || bodyRecords.data[i].entity == 0 || body->setIndex != b2_awakeSet) continue;
    float turn = b2GetBodyState(w, body)->angularVelocity * stepTime;
    if (fabsf(bodyRecords.data[i].angle) + fabsf(turn) + B2_PI < MAX_ANGLE) continue;
    io.u[0] = bodyRecords.data[i].entity;
    return true;
  }
  return false;
}

uint32_t* EXPORT(output_ptr)(void) { return output.data; }

/**
 * Puts into `output_ptr`: the slots of the bodies that moved, fell asleep or woke up; 10 words per event of contacts (see
 * touches.h); 3 per awake joint (see joints.h). `io` gets the three counts.
 *
 * Returns 0. Or -1 if a body may have missed a tile: then load the state from before the step, bring it up to date as
 * before and call `step` again. Or -2 if that does not help, with the worst body in `io`: its entity, its speed, and how far
 * it got in the step. A joint can move a body farther than its speed says.
 */
int EXPORT(step)(int substeps) {
  b2World* w = internals();
  RESERVE(isNewBody, w->bodies.count);
  updateCopies(stepTime);
  wakeDisturbed();
  putToSleep();
  chooseBullets();
  lookAgainForFast();
  clearPeaks();
  isBroken = false;
  b2World_Step(world, stepTime, substeps);

  if (isBroken || reportRunaway(w)) {
    attempt = 0;
    CLEAR(reached);
    if (isBroken) reportBroken(w);
    return -3;
  }
  if (bodiesOutside(w, true) > 0) {
    repeats++;
    if (++attempt <= MAX_ATTEMPTS) return -1;
    attempt = 0;
    CLEAR(reached);
    reportWorst(w);
    return -2;
  }
  if (attempt > 0) CLEAR(reached);
  attempt = 0;
  CLEAR(isNewBody);

  outputSize = 0;
  int moved = 0;
  for (int i = 0; i < w->bodies.count; i++) {
    const b2Body* body = w->bodies.data + i;
    if (body->id != i || bodyRecords.data[i].entity == 0 || body->type == b2_staticBody) continue;
    Slot* slot = slots + SLOT(bodyRecords.data[i].entity);
    uint32_t asleep = isAsleep(body);
    if (body->setIndex != b2_awakeSet && asleep == slot->isAsleep) continue;
    slot->isAsleep = asleep;
    readPose(i, b2Body_GetAngularVelocity(bodyAt(i)) * stepTime);
    put(SLOT(bodyRecords.data[i].entity));
    moved++;
  }
  updateTouches();
  keepAwakeByJoints();
  keepMovingAwake();
  int events = putTouchEvents();
  int joints = putJointForces((float)substeps / stepTime);
  io.u[0] = moved;
  io.u[1] = events;
  io.u[2] = joints;
  return 0;
}

/**
 * `io`: awake bodies, all bodies, shapes, copied tiles made and removed, awake bodies outside their region, contacts,
 * joints, repeated steps.
 */
void EXPORT(statistics)(void) {
  b2Counters counters = b2World_GetCounters(world);
  io.u[0] = b2World_GetAwakeBodyCount(world);
  io.u[1] = counters.bodyCount;
  io.u[2] = counters.shapeCount;
  io.u[3] = copiesMade;
  io.u[4] = copiesRemoved;
  io.u[5] = bodiesOutside(internals(), false);
  io.u[6] = counters.contactCount;
  io.u[7] = counters.jointCount;
  io.u[8] = repeats;
}

/* Images */

typedef struct {
  uint64_t copiedContent;
  float unitsPerMeter;
  int box2dSize, bodies, joints, shapes, surfaces, touches, pairWords, tileBody, unused;
} ImageHeader;

typedef struct {
  uint32_t magic;
  int32_t origLen;
  int32_t packedLen;
} PackedHeader;

enum { PACKED_MAGIC = 0x5A333238u };

static b2RecBuffer rawImage;
static b2RecBuffer image;

static void append(const void* data, size_t size) {
  if (size > 0) b2RecBufAppend(&rawImage, data, (int)size);
}

static bool ensureBuffer(b2RecBuffer* buf, int size) {
  if (size < 0) return false;
  if (size <= buf->capacity) return true;
  b2RecBufFree(buf);
  void* data = b2Alloc(size);
  if (data == NULL) {
    *buf = (b2RecBuffer){0};
    return false;
  }
  *buf = (b2RecBuffer){.data = data, .capacity = size};
  return true;
}

/** 8-word (32-byte) zero-bitmap + zero-block RLE. Returns compressed byte length. */
static int packImage(const uint8_t* src, int srcLen, uint8_t* dst) {
  int blocks = srcLen >> 5;
  int remBytes = srcLen & 31;
  const uint32_t* in = (const uint32_t*)src;
  uint8_t* out = dst;
  int i = 0;
  while (i < blocks) {
    const uint32_t* p = in + (i << 3);
    uint32_t w0 = p[0], w1 = p[1], w2 = p[2], w3 = p[3];
    uint32_t w4 = p[4], w5 = p[5], w6 = p[6], w7 = p[7];
    if ((w0 | w1 | w2 | w3 | w4 | w5 | w6 | w7) == 0) {
      int run = 1;
      while (i + run < blocks && run < 256) {
        const uint32_t* q = in + ((i + run) << 3);
        if ((q[0] | q[1] | q[2] | q[3] | q[4] | q[5] | q[6] | q[7]) != 0) break;
        run++;
      }
      *out++ = 0;
      *out++ = (uint8_t)(run - 1);
      i += run;
    } else {
      uint32_t m0 = w0 != 0, m1 = w1 != 0, m2 = w2 != 0, m3 = w3 != 0;
      uint32_t m4 = w4 != 0, m5 = w5 != 0, m6 = w6 != 0, m7 = w7 != 0;
      *out++ = (uint8_t)(m0 | (m1 << 1) | (m2 << 2) | (m3 << 3) | (m4 << 4) | (m5 << 5) | (m6 << 6) | (m7 << 7));
      if (m0) { memcpy(out, &w0, 4); out += 4; }
      if (m1) { memcpy(out, &w1, 4); out += 4; }
      if (m2) { memcpy(out, &w2, 4); out += 4; }
      if (m3) { memcpy(out, &w3, 4); out += 4; }
      if (m4) { memcpy(out, &w4, 4); out += 4; }
      if (m5) { memcpy(out, &w5, 4); out += 4; }
      if (m6) { memcpy(out, &w6, 4); out += 4; }
      if (m7) { memcpy(out, &w7, 4); out += 4; }
      i++;
    }
  }
  if (remBytes > 0) {
    memcpy(out, src + (blocks << 5), (size_t)remBytes);
    out += remBytes;
  }
  return (int)(out - dst);
}

/** Zero-allocation validation of compressed `z32x8` stream before allocating `origLen`. */
static int validatePackedImage(const uint8_t* src, int srcLen, int origLen) {
  if (origLen < 0) return 0;
  int blocks = origLen >> 5;
  int remBytes = origLen & 31;
  if (srcLen < remBytes) return 0;
  const uint8_t* in = src;
  const uint8_t* inEnd = src + srcLen - remBytes;
  int i = 0;
  while (i < blocks) {
    if (in >= inEnd) return 0;
    uint8_t tag = *in++;
    if (tag == 0) {
      if (in >= inEnd) return 0;
      int run = (int)(*in++) + 1;
      if (i + run > blocks) return 0;
      i += run;
    } else {
      int words = 0;
      for (int k = 0; k < 8; k++) words += (tag >> k) & 1;
      size_t bytes = (size_t)words << 2;
      if ((size_t)(inEnd - in) < bytes) return 0;
      in += bytes;
      i++;
    }
  }
  return in == inEnd ? 1 : 0;
}

static int unpackImage(const uint8_t* src, int srcLen, uint8_t* dst, int origLen) {
  int blocks = origLen >> 5;
  int remBytes = origLen & 31;
  if (srcLen < remBytes) return 0;
  const uint8_t* in = src;
  const uint8_t* inEnd = src + srcLen - remBytes;
  uint32_t* out = (uint32_t*)dst;
  int i = 0;
  while (i < blocks) {
    if (in >= inEnd) return 0;
    uint8_t tag = *in++;
    if (tag == 0) {
      if (in >= inEnd) return 0;
      int run = (int)(*in++) + 1;
      if (i + run > blocks) return 0;
      memset(out + (i << 3), 0, (size_t)run << 5);
      i += run;
    } else {
      uint32_t* p = out + (i << 3);
      for (int k = 0; k < 8; k++) {
        if (tag & (1u << k)) {
          if ((size_t)(inEnd - in) < 4) return 0;
          memcpy(p + k, in, 4);
          in += 4;
        } else {
          p[k] = 0;
        }
      }
      i++;
    }
  }
  if (in != inEnd) return 0;
  if (remBytes > 0) memcpy(dst + (blocks << 5), inEnd, (size_t)remBytes);
  return 1;
}

/** Makes room for an image to load. */
uint8_t* EXPORT(image_ptr)(int size) {
  if (!ensureBuffer(&image, size)) {
    image.size = 0;
    return NULL;
  }
  if (size > 0) image.size = size;
  return image.data;
}

/** What belongs to the world beside what Box2D saves, with the number of elements in the header. */
#define EACH_TABLE(DO)               \
  DO(bodyRecords, header.bodies)     \
  DO(jointRecords, header.joints)    \
  DO(sources, header.shapes)         \
  DO(surfaces, header.surfaces)      \
  DO(touches, header.touches)        \
  DO(pairs, header.pairWords)

/** Writes the image at `image_ptr(0)` and returns its size. */
int EXPORT(save)(void) {
  b2World* w = internals();
  // Two things that Box2D saves depend on what this machine did before. Neither is read by the simulation: a statistic,
  // and how much room the trees have.
  w->maxCapacity = (b2Capacity){0};
  int capacities[b2_bodyTypeCount];
  for (int i = 0; i < b2_bodyTypeCount; i++) {
    b2DynamicTree* tree = w->broadPhase.trees + i;
    capacities[i] = tree->nodeCapacity;
    tree->nodeCapacity = tree->nodeEnd;
  }
  rawImage.size = 0;
  ImageHeader header = {.copiedContent = copiedContent,
                        .unitsPerMeter = unitsPerMeter,
                        .bodies = w->bodies.count,
                        .joints = w->joints.count,
                        .shapes = w->shapes.count,
                        .surfaces = surfaceCount,
                        .touches = touchCount,
                        .pairWords = pairWords,
                        .tileBody = tileBody};
  append(&header, sizeof header);
  b2SerializeWorld(w, &rawImage);
  for (int i = 0; i < b2_bodyTypeCount; i++) w->broadPhase.trees[i].nodeCapacity = capacities[i];
  header.box2dSize = rawImage.size - (int)sizeof header;
  memcpy(rawImage.data, &header, sizeof header);
#define APPEND(array, count)                             \
  RESERVE(array, count);                                 \
  append((array).data, (size_t)(count) * sizeof *(array).data);
  EACH_TABLE(APPEND)
  if (rawImage.size < 0 || rawImage.size > INT32_MAX - (int)sizeof(PackedHeader) - (rawImage.size >> 5) - 64) {
    image.size = 0;
    return 0;
  }
  int maxPacked = (int)sizeof(PackedHeader) + rawImage.size + (rawImage.size >> 5) + 64;
  if (!ensureBuffer(&image, maxPacked)) {
    image.size = 0;
    return 0;
  }
  int bodySize = packImage(rawImage.data, rawImage.size, image.data + sizeof(PackedHeader));
  int totalSize = (int)sizeof(PackedHeader) + bodySize;
  PackedHeader packed = {.magic = PACKED_MAGIC, .origLen = rawImage.size, .packedLen = totalSize};
  memcpy(image.data, &packed, sizeof packed);
  image.size = totalSize;
  return totalSize;
}

/** Replaces the simulated world by the image at `image_ptr(size)`. The terrain has to be what it was then. */
int EXPORT(load)(void) {
  if (image.size < (int)sizeof(PackedHeader) || image.data == NULL) return 0;
  PackedHeader packed;
  memcpy(&packed, image.data, sizeof packed);
  if (packed.magic != PACKED_MAGIC || packed.packedLen != image.size || packed.origLen < (int)sizeof(ImageHeader)) {
    return 0;
  }
  const uint8_t* body = image.data + sizeof packed;
  int bodyLen = packed.packedLen - (int)sizeof packed;
  if (!validatePackedImage(body, bodyLen, packed.origLen)) return 0;
  if (!ensureBuffer(&rawImage, packed.origLen)) return 0;
  if (!unpackImage(body, bodyLen, rawImage.data, packed.origLen)) {
    return 0;
  }
  ImageHeader header;
  memcpy(&header, rawImage.data, sizeof header);
  if (header.box2dSize < 0 || (int)sizeof header + header.box2dSize > packed.origLen) return 0;
  const uint8_t* at = rawImage.data + sizeof header;
  const uint8_t* end = rawImage.data + packed.origLen;
  setUnits(header.unitsPerMeter);
  if (!b2World_RestoreFromSnapshot(world, at, header.box2dSize)) return 0;
  at += header.box2dSize;

  clearTables();
  forgetPairs();
  tileBody = header.tileBody;
  copiedContent = header.copiedContent;
  surfaceCount = header.surfaces;
  touchCount = header.touches;
  pairWords = header.pairWords;
#define TAKE(array, count)                                                               \
  {                                                                                      \
    if ((count) < 0 || (size_t)(count) > (size_t)(end - at) / sizeof *(array).data)      \
      return 0;                                                                          \
    size_t bytes = (size_t)(count) * sizeof *(array).data;                               \
    RESERVE(array, count);                                                               \
    if (bytes > 0) memcpy((array).data, at, bytes);                                      \
    at += bytes;                                                                         \
  }
  EACH_TABLE(TAKE)

  for (int i = 0; i < header.bodies; i++) {
    if (bodyRecords.data[i].entity != 0) fillBodySlot(i);
  }
  for (int i = 0; i < header.joints; i++) {
    const JointRecord* record = jointRecords.data + i;
    if (record->entity == 0) continue;
    Slot* slot = slots + SLOT(record->entity);
    slot->joint = record->entity;
    slot->jointKindPrint = record->kindPrint;
    slot->jointPrint = record->print;
    slot->jointIndex = i + 1;
  }
  for (int i = 0; i < header.shapes; i++) {
    const Source* source = sources.data + i;
    if (source->owner == 0 || source->content != 0) continue;
    Slot* slot = slots + SLOT(source->owner);
    slot->collider = source->owner;
    slot->colliderPrint = source->print;
    slot->surfacePrint = source->surface == 0 ? 0 : surfaces.data[source->surface - 1].print;
    slot->shapeIndex = i + 1;
  }
  RESERVE(isNewBody, header.bodies);
  terrainChanged = loaded = true;
  return 1;
}
