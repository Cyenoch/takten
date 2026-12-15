#pragma once

#include "bodies.h"

/** Of `@takten/physics2d`. */
enum { DISTANCE, REVOLUTE, PRISMATIC, WELD, GROOVE };

/** What JavaScript writes into `io`. Frames relative to the bodies: position, cosine and sine. */
typedef struct {
  b2Transform frameA, frameB;
  float length, hertz, damping, lower, upper, motorSpeed, motorMax;
  /** Revolute: angle that the spring wants. */
  float target;
  int32_t limited;
} JointInput;

static void configure(b2JointSim* sim, int kind, const JointInput* in) {
  sim->localFrameA = in->frameA;
  sim->localFrameB = in->frameB;
  bool spring = in->hertz > 0, motor = in->motorMax > 0, limited = in->limited != 0;
  switch (kind) {
    case DISTANCE: {
      b2DistanceJoint* joint = &sim->distanceJoint;
      bool rod = limited ? in->lower == in->upper : !spring;
      joint->length = b2MaxFloat(limited && rod ? in->lower : in->length, B2_LINEAR_SLOP);
      joint->hertz = in->hertz;
      joint->dampingRatio = in->damping;
      joint->minLength = in->lower;
      joint->maxLength = in->upper;
      // A spring of 0 Hz leaves it to the limits: a rope.
      joint->enableSpring = !rod;
      joint->enableLimit = limited;
      if (!spring && !rod) joint->impulse = 0;
      if (!limited) joint->lowerImpulse = joint->upperImpulse = 0;
      return;
    }
    case REVOLUTE: {
      b2RevoluteJoint* joint = &sim->revoluteJoint;
      joint->hertz = in->hertz;
      joint->dampingRatio = in->damping;
      joint->targetAngle = in->target;
      joint->lowerAngle = in->lower;
      joint->upperAngle = in->upper;
      joint->motorSpeed = in->motorSpeed;
      joint->maxMotorTorque = in->motorMax;
      joint->enableSpring = spring;
      joint->enableLimit = limited;
      joint->enableMotor = motor;
      if (!spring) joint->springImpulse = 0;
      if (!limited) joint->lowerImpulse = joint->upperImpulse = 0;
      if (!motor) joint->motorImpulse = 0;
      return;
    }
    case PRISMATIC: {
      b2PrismaticJoint* joint = &sim->prismaticJoint;
      joint->hertz = in->hertz;
      joint->dampingRatio = in->damping;
      joint->lowerTranslation = in->lower;
      joint->upperTranslation = in->upper;
      joint->motorSpeed = in->motorSpeed;
      joint->maxMotorForce = in->motorMax;
      joint->enableSpring = spring;
      joint->enableLimit = limited;
      joint->enableMotor = motor;
      if (!spring) joint->springImpulse = 0;
      if (!limited) joint->lowerImpulse = joint->upperImpulse = 0;
      if (!motor) joint->motorImpulse = 0;
      return;
    }
    case WELD: {
      b2WeldJoint* joint = &sim->weldJoint;
      joint->linearHertz = joint->angularHertz = in->hertz;
      joint->linearDampingRatio = joint->angularDampingRatio = in->damping;
      return;
    }
    default: {
      b2WheelJoint* joint = &sim->wheelJoint;
      joint->hertz = in->hertz;
      joint->dampingRatio = in->damping;
      joint->lowerTranslation = in->lower;
      joint->upperTranslation = in->upper;
      joint->motorSpeed = in->motorSpeed;
      joint->maxMotorTorque = in->motorMax;
      joint->enableSpring = spring;
      joint->enableLimit = limited;
      joint->enableMotor = motor;
      if (!spring) joint->springImpulse = 0;
      if (!limited) joint->lowerImpulse = joint->upperImpulse = 0;
      if (!motor) joint->motorImpulse = 0;
    }
  }
}

static b2JointSim* simOf(int index) { return b2GetJointSim(internals(), internals()->joints.data + index); }

static void wakeEnds(int index) {
  b2World* w = internals();
  const b2Joint* joint = w->joints.data + index;
  for (int i = 0; i < 2; i++) b2WakeBody(w, w->bodies.data + joint->edges[i].bodyId);
}

/** Between the bodies in two slots, 0 for the world. `io`: a `JointInput`. `kindPrint` covers everything but that. */
void EXPORT(add_joint)(uint32_t entity, uint32_t kindPrint, int kind, int slotA, int slotB, int collide) {
  b2World* w = internals();
  b2BodyId a = bodyIn(slotA), b = bodyIn(slotB);
  // What is as new as the joint sleeps on if it started asleep.
  if (!isNewBody.data[a.index1 - 1]) b2WakeBody(w, w->bodies.data + a.index1 - 1);
  if (!isNewBody.data[b.index1 - 1]) b2WakeBody(w, w->bodies.data + b.index1 - 1);
  b2JointId id;
#define CREATE(Name)                               \
  {                                                \
    b2##Name##JointDef def = b2Default##Name##JointDef(); \
    def.base.bodyIdA = a;                          \
    def.base.bodyIdB = b;                          \
    def.base.collideConnected = collide;           \
    id = b2Create##Name##Joint(world, &def);       \
  }
  switch (kind) {
    case DISTANCE:
      CREATE(Distance)
      break;
    case REVOLUTE:
      CREATE(Revolute)
      break;
    case PRISMATIC:
      CREATE(Prismatic)
      break;
    case WELD:
      CREATE(Weld)
      break;
    default:
      CREATE(Wheel)
  }
  int index = id.index1 - 1;
  RESERVE(jointRecords, index + 1);
  jointRecords.data[index] = (JointRecord){.entity = entity, .kindPrint = kindPrint};
  Slot* slot = slots + SLOT(entity);
  slot->joint = entity;
  slot->jointKindPrint = kindPrint;
  slot->jointIndex = index + 1;
}

/** `io`: a `JointInput`. */
void EXPORT(set_joint)(int slot, uint32_t print, int kind) {
  int index = slots[slot].jointIndex - 1;
  JointRecord* record = jointRecords.data + index;
  const JointInput* in = (const JointInput*)io.f;
  // A joint that just came has woken its ends where it should.
  if (record->print != 0) wakeEnds(index);
  configure(simOf(index), kind, in);
  record->print = print;
  record->motorRuns = kind != DISTANCE && kind != WELD && in->motorMax > 0 && in->motorSpeed != 0;
  slots[slot].jointPrint = print;
}

/** Moves the zero of a revolute joint to where it is now: Box2D counts angles only to half a turn. `io`: a `JointInput`. */
void EXPORT(turn_joint)(int slot) { configure(simOf(slots[slot].jointIndex - 1), REVOLUTE, (const JointInput*)io.f); }

void EXPORT(remove_joint)(int slot) {
  int index = slots[slot].jointIndex - 1;
  b2JointId id = {index + 1, world.index1 - 1, internals()->joints.data[index].generation};
  // Marks the bodies, so that Box2D looks for contacts between them again.
  b2Joint_SetCollideConnected(id, true);
  wakeEnds(index);
  forgetJoint(index);
  b2DestroyJoint(id);
}

/** A body cannot rest on a joint that moves it, however slowly. */
static void keepAwakeByJoints(void) {
  b2World* w = internals();
  for (int i = 0; i < w->joints.count; i++) {
    const b2Joint* joint = w->joints.data + i;
    if (joint->setIndex != b2_awakeSet) continue;
    b2Body* a = w->bodies.data + joint->edges[0].bodyId;
    b2Body* b = w->bodies.data + joint->edges[1].bodyId;
    bool moves = jointRecords.data[i].motorRuns || (a->type == b2_kinematicBody && isMoving(a)) ||
                 (b->type == b2_kinematicBody && isMoving(b));
    if (moves) a->sleepTime = b->sleepTime = 0;
  }
}

typedef struct {
  float linear, angular;
} Reaction;

/** Impulses of this substep. Those of Box2D leave out some of the springs. */
static Reaction reactionOf(b2JointSim* sim) {
  Reaction reaction;
  b2GetJointReaction(sim, 1, &reaction.linear, &reaction.angular);
  if (sim->type == b2_revoluteJoint) {
    const b2RevoluteJoint* joint = &sim->revoluteJoint;
    reaction.angular = fabsf(joint->springImpulse + joint->motorImpulse + joint->lowerImpulse - joint->upperImpulse);
  } else if (sim->type == b2_prismaticJoint) {
    const b2PrismaticJoint* joint = &sim->prismaticJoint;
    float axial = joint->springImpulse + joint->motorImpulse + joint->lowerImpulse - joint->upperImpulse;
    reaction.linear = b2Length((b2Vec2){joint->impulse.x, axial});
  }
  return reaction;
}

/** The strongest of the last step, by Box2D's index. At its end Box2D only knows those of the last substep. */
static ARRAY(Reaction) peaks;

static void clearPeaks(void) {
  RESERVE(peaks, internals()->joints.count);
  CLEAR(peaks);
}

static void notePeak(b2JointSim* sim) {
  Reaction now = reactionOf(sim);
  Reaction* peak = peaks.data + sim->jointId;
  peak->linear = b2MaxFloat(peak->linear, now.linear);
  peak->angular = b2MaxFloat(peak->angular, now.angular);
}

/* Box2D calls these instead of its own, see watched_joints.c. The pass without bias ends a substep. */
#define WATCH(Name)                                                                \
  void watch##Name(b2JointSim* sim, b2StepContext* context, bool useBias) {        \
    b2Solve##Name##Joint(sim, context, useBias);                                   \
    if (!useBias) notePeak(sim);                                                   \
  }
WATCH(Distance)
WATCH(Revolute)
WATCH(Prismatic)
WATCH(Weld)
WATCH(Wheel)

/** For each awake joint its slot, force and torque. Returns how many. */
static int putJointForces(float substepsPerSecond) {
  b2World* w = internals();
  int count = 0;
  for (int i = 0; i < w->joints.count; i++) {
    if (w->joints.data[i].setIndex != b2_awakeSet) continue;
    put(SLOT(jointRecords.data[i].entity));
    putFloat(peaks.data[i].linear * substepsPerSecond);
    putFloat(peaks.data[i].angular * substepsPerSecond);
    count++;
  }
  return count;
}
