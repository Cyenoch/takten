## 1. Physics contacts

- [x] 1.1 Implement and document tagged segment hits for boxes and capsules. Test world distances, normals under affine transforms, ordered ties, overlaps and finite endpoints through the public package.
- [x] 1.2 Capture committed cast contacts with owned coordinates. Verify the result across a real solver hit, a miss and an initial overlap using the same output buffer.

## 2. Projected decals

- [x] 2.1 Implement and document contact-aligned decal placement. Test local axes, half-depth, roll, a sloping receiver and rejection of invalid inputs.

## 3. Integration

- [x] 3.1 Trace a contact, restore its recorded state and place a presentation decal through public APIs. Check geometry and state hashes after replay, then run focused tests and strict change validation.
