/*
 * Box2D's joint.c, with the calls that solve a joint sent through joints.h: at the end of a step Box2D only knows the forces
 * of the last substep, but a joint has to break at the strongest. Compiled instead of joint.c.
 */
#include "joint.h"

#define WATCH(Name) void watch##Name(b2JointSim* sim, b2StepContext* context, bool useBias);
WATCH(Distance)
WATCH(Revolute)
WATCH(Prismatic)
WATCH(Weld)
WATCH(Wheel)
#define b2SolveDistanceJoint watchDistance
#define b2SolveRevoluteJoint watchRevolute
#define b2SolvePrismaticJoint watchPrismatic
#define b2SolveWeldJoint watchWeld
#define b2SolveWheelJoint watchWheel

#include "src/joint.c"
