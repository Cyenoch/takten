## Design

Reuse the animation skin set component, asset loader and dressing pass. Run dressing after the presentation pose so a key that selects a set takes effect before drawing the frame. When a clip writes both a set and direct sprite fields on the same part, the new set applies last only in the frame that switches the set. Prefer one writer for the texture.

The timeline sampler applies the root skin set after it writes the clip pose.
