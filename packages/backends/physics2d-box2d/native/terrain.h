/*
 * The tiles of all loaded chunks of static ground, outside of the simulated world, and the copies of those near dynamic
 * bodies. A tile is one convex shape, or one edge of a chain.
 */
#pragma once

#include "state.h"

/** Metres. How far past its own box a body can meet a tile in one step, beside its velocity. */
static const float REACH = 0.25f;
/** Metres around that in which tiles are copied ahead, so that a slow body does not need a query each step. */
static const float MARGIN = 0.5f;
/** Steps between removals of the copies that no body is near to. */
enum { SWEEP_INTERVAL = 16 };

/**
 * Words per tile: kind, point count, radius, friction, restitution, layer, mask, tag | one-way << 8, then 8 points, its up
 * side, the margin of a platform, its velocity, 3 unused. The edge of a chain has kind `CHAIN` and 4 points: the two in
 * the middle are its own, the others those of its neighbours.
 */
enum { TILE_WORDS = 32 };

typedef struct {
  union {
    float f[TILE_WORDS];
    uint32_t u[TILE_WORDS];
  } shape;
  uint64_t content;
  b2AABB box;
} Tile;

typedef struct {
  bool used;
  uint32_t owner;
  int32_t x, y;
  int count;
  Tile* tiles;
  /** Index of each tile's copy in `world` plus 1; derived. */
  int* copies;
  int* proxies;
  b2AABB box;
  /** Of the place and all tiles. */
  uint64_t content;
} Chunk;

/** The box of every tile. User data: place in `chunks` << 16 | index in the chunk. */
static b2DynamicTree* terrain;
static ARRAY(Chunk) chunks;
/** Sum of the `content` of all chunks: the same however they got there. */
static uint64_t terrainContent;
/** Overlaps nothing. */
static const b2AABB NOWHERE = {{FLT_MAX, FLT_MAX}, {-FLT_MAX, -FLT_MAX}};
static const b2AABB EVERYWHERE = {{-FLT_MAX, -FLT_MAX}, {FLT_MAX, FLT_MAX}};
/** Set by everything that can make the copies in `world` wrong. */
static bool terrainChanged;
/** Around the chunks that were put since the last step: the only place where a region can lack copies. */
static b2AABB changedBox;
/** `terrainContent` when all regions had their copies; part of the image. */
static uint64_t copiedContent;
/** Whether an image was loaded since then, so that `changedBox` does not say what is different. */
static bool loaded;

static uint64_t hashWords(const uint32_t* words, int count) {
  uint64_t hash = 14695981039346656037ull;
  for (int i = 0; i < count; i++) {
    hash = (hash ^ words[i]) * 1099511628211ull;
    hash ^= hash >> 32;
  }
  return hash == 0 ? 1 : hash;
}

/** Hash table of places in `chunks` plus 1. Those of removed chunks stay in it until it is full. */
static ARRAY(int) chunkTable;
static int tableEntries;
/** No place in `chunks` before it is free. */
static int firstFree;

static int tablePlace(uint32_t owner, int32_t x, int32_t y) {
  uint32_t key[3] = {owner, (uint32_t)x, (uint32_t)y};
  return (int)(hashWords(key, 3) & (uint64_t)(chunkTable.capacity - 1));
}

static Chunk* findChunk(uint32_t owner, int32_t x, int32_t y) {
  if (tableEntries == 0) return NULL;
  for (int place = tablePlace(owner, x, y); chunkTable.data[place] != 0;
       place = (place + 1) & (chunkTable.capacity - 1)) {
    Chunk* chunk = chunks.data + chunkTable.data[place] - 1;
    if (chunk->used && chunk->owner == owner && chunk->x == x && chunk->y == y) return chunk;
  }
  return NULL;
}

static void addEntry(int index) {
  const Chunk* chunk = chunks.data + index;
  int place = tablePlace(chunk->owner, chunk->x, chunk->y);
  while (chunkTable.data[place] != 0) place = (place + 1) & (chunkTable.capacity - 1);
  chunkTable.data[place] = index + 1;
  tableEntries++;
}

static void addToTable(int index) {
  if (2 * (tableEntries + 1) <= chunkTable.capacity) {
    addEntry(index);
    return;
  }
  int size = 64;
  while (size < 4 * chunks.capacity) size *= 2;
  RESERVE(chunkTable, size);
  CLEAR(chunkTable);
  tableEntries = 0;
  for (int i = 0; i < chunks.capacity; i++) {
    if (chunks.data[i].used) addEntry(i);
  }
}

typedef union {
  b2Circle circle;
  b2Capsule capsule;
  b2Segment segment;
  b2ChainSegment chainSegment;
  b2Polygon polygon;
} Geometry;

/**
 * Points of polygons wind counterclockwise. Returns the kind that it became: a capsule too short for Box2D is a circle. Or
 * -1 for a polygon without area and for a line that short. What is too short depends on `unitsPerMeter`.
 */
static int makeGeometry(Geometry* geometry, int kind, const b2Vec2* points, int count, float radius) {
  *geometry = (Geometry){0};
  switch (kind) {
    case CIRCLE:
      geometry->circle = (b2Circle){points[0], radius};
      return CIRCLE;
    case CAPSULE:
      if (b2Distance(points[0], points[1]) <= 1.01f * B2_LINEAR_SLOP) {
        geometry->circle = (b2Circle){b2Lerp(points[0], points[1], 0.5f), radius};
        return CIRCLE;
      }
      geometry->capsule = (b2Capsule){points[0], points[1], radius};
      return CAPSULE;
    case SEGMENT:
      if (b2Distance(points[0], points[1]) <= 1.01f * B2_LINEAR_SLOP) return -1;
      geometry->segment = (b2Segment){points[0], points[1]};
      return SEGMENT;
    case CHAIN:
      if (b2Distance(points[1], points[2]) <= 1.01f * B2_LINEAR_SLOP) return -1;
      geometry->chainSegment = (b2ChainSegment){points[0], {points[1], points[2]}, points[3], B2_NULL_INDEX};
      return CHAIN;
    default: {
      // Not by `b2ComputeHull`: it joins corners that are less than 2 cm apart.
      b2Hull hull = {.count = count};
      float area = 0;
      for (int i = 0; i < count; i++) {
        hull.points[i] = points[i];
        area += b2Cross(b2Sub(points[i], points[0]), b2Sub(points[i + 1 < count ? i + 1 : 0], points[0]));
      }
      if (!(area > 0)) return -1;
      geometry->polygon = b2MakePolygon(&hull, radius);
      return POLYGON;
    }
  }
}

static int tileGeometry(Geometry* geometry, const uint32_t* words) {
  const float* f = (const float*)words;
  return makeGeometry(geometry, (int)words[0], (const b2Vec2*)(f + 8), (int)words[1], f[2]);
}

static bool isPolygonValid(const b2Polygon* polygon) {
  bool valid = b2IsValidVec2(polygon->centroid);
  for (int i = 0; i < polygon->count; i++) valid = valid && b2IsValidVec2(polygon->normals[i]);
  return valid;
}

static b2AABB tileBox(const Tile* tile) {
  Geometry geometry;
  switch (tileGeometry(&geometry, tile->shape.u)) {
    case CIRCLE:
      return b2ComputeCircleBounds(&geometry.circle, b2Transform_identity);
    case CAPSULE:
      return b2ComputeCapsuleBounds(&geometry.capsule, b2Transform_identity);
    case SEGMENT:
      return b2ComputeSegmentBounds(&geometry.segment, b2Transform_identity);
    case CHAIN:
      return b2ComputeSegmentBounds(&geometry.chainSegment.segment, b2Transform_identity);
    default:
      return b2ComputePolygonBounds(&geometry.polygon, b2Transform_identity);
  }
}

/** Whether Box2D will take it, so that nothing can go wrong when it is copied. */
static bool isPossible(const Tile* tile) {
  const float* f = tile->shape.f;
  Geometry geometry;
  int kind = tileGeometry(&geometry, tile->shape.u);
  if (kind < 0 || (kind == POLYGON && !isPolygonValid(&geometry.polygon))) return false;
  if (!b2IsValidFloat(f[2]) || f[2] < 0) return false;
  if (!b2IsValidFloat(f[3]) || f[3] < 0 || !b2IsValidFloat(f[4]) || f[4] < 0) return false;
  for (int i = 0; i < 2 * (int)tile->shape.u[1]; i++) {
    if (!b2IsValidFloat(f[8 + i])) return false;
  }
  return b2IsValidAABB(tileBox(tile));
}

static b2ShapeId createShape(b2BodyId body, const b2ShapeDef* def, int kind, const Geometry* geometry) {
  switch (kind) {
    case CIRCLE:
      return b2CreateCircleShape(body, def, &geometry->circle);
    case CAPSULE:
      return b2CreateCapsuleShape(body, def, &geometry->capsule);
    case SEGMENT:
      return b2CreateSegmentShape(body, def, &geometry->segment);
    case CHAIN:
      return b2CreateChainSegmentShape(body, def, &geometry->chainSegment);
    default:
      return b2CreatePolygonShape(body, def, &geometry->polygon);
  }
}

/** Returns the index in `surfaces` plus 1, or 0. */
static int addTileSurface(const Tile* tile) {
  const float* f = tile->shape.f;
  uint32_t oneWay = tile->shape.u[7] >> 8;
  if (oneWay == 0 && f[27] == 0 && f[28] == 0) return 0;
  return addSurface((Surface){1, oneWay, f[26], {f[24], f[25]}, {f[27], f[28]}});
}

static b2ShapeId createCopy(b2BodyId body, const Tile* tile, bool hasSurface) {
  const float* f = tile->shape.f;
  const uint32_t* u = tile->shape.u;
  Geometry geometry;
  int kind = tileGeometry(&geometry, u);
  b2ShapeDef def = b2DefaultShapeDef();
  def.material.friction = f[3];
  def.material.restitution = f[4];
  def.density = 0;
  def.updateBodyMass = false;
  def.filter.categoryBits = u[5];
  def.filter.maskBits = u[6];
  // For the seams.
  def.enablePreSolveEvents = kind == POLYGON || kind == CHAIN || hasSurface;
  return createShape(body, &def, kind, &geometry);
}

static void clearChunk(Chunk* chunk) {
  terrainContent -= chunk->content;
  for (int i = 0; i < chunk->count; i++) b2DestroyTreeProxy(terrain, chunk->proxies[i]);
  free(chunk->tiles);
  free(chunk->copies);
  free(chunk->proxies);
  *chunk = (Chunk){0};
  firstFree = b2MinInt(firstFree, (int)(chunk - chunks.data));
}

void EXPORT(remove_chunk)(uint32_t owner, int x, int y) {
  Chunk* chunk = findChunk(owner, x, y);
  if (chunk == NULL) return;
  clearChunk(chunk);
  terrainChanged = true;
}

/** A chunk on its way in: it can be larger than `io`. */
static ARRAY(uint32_t) tiles;

/** Makes room for the tiles of `put_chunk`, and returns where. */
uint32_t* EXPORT(tiles_ptr)(int count) {
  RESERVE(tiles, count * TILE_WORDS);
  return tiles.data;
}

/**
 * Takes the tiles at `tiles_ptr`, in world coordinates, in place of those the chunk had. Returns -1, or the index of the
 * first impossible one and changes nothing. After another `set_units` all chunks have to be put again.
 */
int EXPORT(put_chunk)(uint32_t owner, int x, int y, int count) {
  for (int i = 0; i < count; i++) {
    Tile tile = {0};
    memcpy(&tile.shape, tiles.data + i * TILE_WORDS, sizeof tile.shape);
    if (!isPossible(&tile)) return i;
  }
  Chunk* chunk = findChunk(owner, x, y);
  if (chunk != NULL) clearChunk(chunk);
  while (firstFree < chunks.capacity && chunks.data[firstFree].used) firstFree++;
  RESERVE(chunks, firstFree + 1);
  chunk = chunks.data + firstFree;
  *chunk = (Chunk){true, owner, x, y, count, calloc(count, sizeof(Tile)), calloc(count, sizeof(int)),
                   calloc(count, sizeof(int)), NOWHERE, 0};
  addToTable(firstFree);
  for (int i = 0; i < count; i++) {
    Tile* tile = chunk->tiles + i;
    memcpy(&tile->shape, tiles.data + i * TILE_WORDS, sizeof tile->shape);
    tile->content = hashWords(tile->shape.u, TILE_WORDS);
    tile->box = tileBox(tile);
    uint64_t place = (uint64_t)(chunk - chunks.data) << 16 | (uint32_t)i;
    chunk->proxies[i] = b2CreateTreeProxy(terrain, tile->box, B2_DEFAULT_CATEGORY_BITS, place);
    chunk->box = b2AABB_Union(chunk->box, tile->box);
    chunk->content = chunk->content * 31 + tile->content;
  }
  uint32_t place[5] = {owner, (uint32_t)x, (uint32_t)y, (uint32_t)chunk->content, (uint32_t)(chunk->content >> 32)};
  chunk->content = hashWords(place, 5);
  terrainContent += chunk->content;
  changedBox = b2AABB_Union(changedBox, chunk->box);
  terrainChanged = true;
  return -1;
}

/* Copies of the tiles near bodies. Every loop below goes through Box2D's indices, so it is the same on all machines. */

static int copiesMade, copiesRemoved, repeats;

static void removeCopy(int shape) {
  wakeNeighbours(tileBody - 1, shape);
  removeSurface(sources.data[shape].surface);
  sources.data[shape] = (Source){0};
  b2DestroyShape(shapeAt(shape), false);
  copiesRemoved++;
}

/** Compares the copies with the chunks as they are now. A tile that only moved to another index keeps its copy. */
static void matchCopies(void) {
  for (int i = 0; i < chunks.capacity; i++) {
    if (chunks.data[i].used) memset(chunks.data[i].copies, 0, chunks.data[i].count * sizeof(int));
  }
  b2World* w = internals();
  for (int shape = 0; shape < w->shapes.count; shape++) {
    Source* source = sources.data + shape;
    if (w->shapes.data[shape].id != shape || source->content == 0) continue;
    Chunk* chunk = findChunk(source->owner, source->chunkX, source->chunkY);
    int index = -1;
    if (chunk != NULL) {
      int count = chunk->count;
      for (int k = 0; index < 0 && k < count; k++) {
        int i = (int)((source->tile + (uint32_t)k) % (uint32_t)count);
        if (chunk->tiles[i].content == source->content && chunk->copies[i] == 0) index = i;
      }
    }
    if (index >= 0) {
      source->tile = (uint32_t)index;
      chunk->copies[index] = shape + 1;
    } else {
      removeCopy(shape);
    }
  }
}

typedef struct {
  const Chunk* chunk;
  int tile;
} Found;
static ARRAY(Found) found;
static int foundCount;
static b2AABB searched;

static bool collectTile(int proxy, uint64_t place, void* context) {
  (void)proxy, (void)context;
  const Chunk* chunk = chunks.data + (place >> 16);
  int tile = (int)(place & 0xffff);
  // The boxes of the tree may be larger than the shapes.
  if (!b2AABB_Overlaps(chunk->tiles[tile].box, searched)) return true;
  RESERVE(found, foundCount + 1);
  found.data[foundCount++] = (Found){chunk, tile};
  return true;
}

static int compareFound(const void* a, const void* b) {
  const Found* p = a;
  const Found* q = b;
  if (p->chunk != q->chunk) {
    if (p->chunk->owner != q->chunk->owner) return p->chunk->owner < q->chunk->owner ? -1 : 1;
    if (p->chunk->y != q->chunk->y) return p->chunk->y < q->chunk->y ? -1 : 1;
    return p->chunk->x < q->chunk->x ? -1 : 1;
  }
  return p->tile - q->tile;
}

static void findTiles(b2AABB region) {
  foundCount = 0;
  searched = region;
  b2DynamicTree_OverlapAABB(terrain, region, B2_DEFAULT_MASK_BITS, collectTile, NULL);
}

static void copyTiles(b2AABB region) {
  findTiles(region);
  qsort(found.data, foundCount, sizeof(Found), compareFound);
  for (int i = 0; i < foundCount; i++) {
    const Chunk* chunk = found.data[i].chunk;
    int tile = found.data[i].tile;
    if (chunk->copies[tile] != 0) continue;
    int surface = addTileSurface(chunk->tiles + tile);
    b2ShapeId id = createCopy(bodyAt(tileBody - 1), chunk->tiles + tile, surface != 0);
    // `put_chunk` refuses what Box2D would.
    if (B2_IS_NULL(id)) __builtin_trap();
    int shape = id.index1 - 1;
    RESERVE(sources, shape + 1);
    sources.data[shape] = (Source){.owner = chunk->owner,
                                   .surface = surface,
                                   .tag = chunk->tiles[tile].shape.u[7] & 0xff,
                                   .chunkX = chunk->x,
                                   .chunkY = chunk->y,
                                   .tile = (uint32_t)tile,
                                   .content = chunk->tiles[tile].content};
    disturb(shape);
    chunk->copies[tile] = shape + 1;
    copiesMade++;
  }
}

static b2AABB boxOf(const b2Body* body) {
  const b2Shape* shapes = internals()->shapes.data;
  b2AABB box = shapes[body->headShapeId].aabb;
  for (int i = shapes[body->headShapeId].nextShapeId; i != B2_NULL_INDEX; i = shapes[i].nextShapeId) {
    box = b2AABB_Union(box, shapes[i].aabb);
  }
  return box;
}

static bool hasRegion(const b2Body* body, int index) {
  return body->id == index && body->type == b2_dynamicBody && body->headShapeId != B2_NULL_INDEX;
}

static void sweepCopies(void) {
  b2World* w = internals();
  static ARRAY(uint8_t) near;
  RESERVE(near, w->shapes.count);
  memset(near.data, 0, near.capacity);
  for (int i = 0; i < w->bodies.count; i++) {
    if (!hasRegion(w->bodies.data + i, i)) continue;
    findTiles(bodyRecords.data[i].region);
    for (int k = 0; k < foundCount; k++) near.data[found.data[k].chunk->copies[found.data[k].tile] - 1] = 1;
  }
  for (int shape = 0; shape < w->shapes.count; shape++) {
    Source* source = sources.data + shape;
    if (w->shapes.data[shape].id != shape || source->content == 0 || near.data[shape]) continue;
    findChunk(source->owner, source->chunkX, source->chunkY)->copies[source->tile] = 0;
    removeCopy(shape);
  }
}

/**
 * A body can get farther in a step than its velocity before it says: another one hits it, or a joint pulls it. If it left
 * its region, it may have missed a tile, so `step` has to be repeated with regions that hold what was reached. By body.
 */
static ARRAY(b2AABB) reached;
static int attempt;
/** Each one looks twice as far as the one before: the last one 500 m. */
enum { MAX_ATTEMPTS = 10 };

static bool isEmpty(b2AABB box) { return box.upperBound.x == box.lowerBound.x; }

static b2AABB joined(b2AABB a, b2AABB b) { return isEmpty(b) ? a : b2AABB_Union(a, b); }

static int bodiesOutside(b2World* w, bool remember) {
  int count = 0;
  for (int i = 0; i < w->bodies.count; i++) {
    const b2Body* body = w->bodies.data + i;
    if (!hasRegion(body, i) || body->setIndex != b2_awakeSet) continue;
    b2AABB box = boxOf(body);
    if (b2AABB_Contains(bodyRecords.data[i].region, box)) continue;
    count++;
    if (!remember) continue;
    RESERVE(reached, w->bodies.count);
    reached.data[i] = joined(box, reached.data[i]);
  }
  return count;
}

static void updateCopies(float dt) {
  b2World* w = internals();
  if (terrainChanged) matchCopies();
  if (loaded) changedBox = terrainContent == copiedContent ? NOWHERE : EVERYWHERE;
  for (int i = 0; i < w->bodies.count; i++) {
    const b2Body* body = w->bodies.data + i;
    if (!hasRegion(body, i)) {
      // Its copies go with the next sweep, so it starts again when it has a shape.
      if (body->id == i) bodyRecords.data[i].region = (b2AABB){0};
      continue;
    }
    bool needsOne = body->setIndex == b2_awakeSet || isEmpty(bodyRecords.data[i].region);
    if (attempt > 0 && i < reached.capacity && !isEmpty(reached.data[i])) {
      b2AABB needed = b2AABB_Union(boxOf(body), joined(reached.data[i], bodyRecords.data[i].region));
      bodyRecords.data[i].region = grow(needed, MARGIN * unitsPerMeter * (float)(1 << (attempt - 1)));
    } else if (needsOne) {
      b2AABB box = boxOf(body);
      const b2BodyState* state = b2GetBodyState(w, w->bodies.data + i);
      b2Vec2 motion = state == NULL ? b2Vec2_zero : b2MulSV(dt, state->linearVelocity);
      b2AABB moved = {b2Add(box.lowerBound, motion), b2Add(box.upperBound, motion)};
      b2AABB needed = grow(b2AABB_Union(box, moved), REACH * unitsPerMeter);
      // Also if it is much too large, after a fast step.
      if (!b2AABB_Contains(bodyRecords.data[i].region, needed) ||
          !b2AABB_Contains(grow(needed, 4 * MARGIN * unitsPerMeter), bodyRecords.data[i].region)) {
        bodyRecords.data[i].region = grow(needed, MARGIN * unitsPerMeter);
      } else if (!b2AABB_Overlaps(bodyRecords.data[i].region, changedBox)) {
        continue;
      }
    } else if (!b2AABB_Overlaps(bodyRecords.data[i].region, changedBox)) {
      continue;
    }
    copyTiles(bodyRecords.data[i].region);
  }
  terrainChanged = loaded = false;
  changedBox = NOWHERE;
  copiedContent = terrainContent;
  if (w->stepIndex % SWEEP_INTERVAL == 0) sweepCopies();
}
