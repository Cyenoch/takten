/*
 * Included before every source file. `b2Array_Emplace` hands out memory with whatever was there before, and not all of
 * Box2D fills it completely: a new contact of a sleeping body keeps an old cached pose. Those bytes get into images and
 * made the state hashes of machines differ that had computed the same steps.
 */
#pragma once

#include "box2d/constants.h"
#include "container.h"

#undef b2Array_Emplace
#define b2Array_Emplace( a )                                                                                           \
  memset( b2EmplaceHelper( (void**)&( a ).data, &( a ).count, &( a ).capacity, sizeof( *( a ).data ) ), 0,             \
          sizeof( *( a ).data ) )

/** A setting here, a constant there. */
extern float timeToSleep;
#undef B2_TIME_TO_SLEEP
#define B2_TIME_TO_SLEEP timeToSleep
