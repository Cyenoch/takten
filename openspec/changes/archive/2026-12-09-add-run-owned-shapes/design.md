## Decisions

Mesh and outline registrations reuse the shape asset readers. Give runtime definitions unique handles in the high-bit range, disjoint from file and inline data handles. Keep registries local to Shapes and clear them at app teardown. Instance sets keep their existing name-based handles and gain explicit removal. The caller despawns all users before release, including users in the presentation world. Runtime handles are local to the app and intended for presentation entities.
