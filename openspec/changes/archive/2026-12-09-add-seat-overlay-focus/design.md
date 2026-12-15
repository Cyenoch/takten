## Decisions

Open the overlay node directly on its seat's existing `FocusController` through `FocusChannel.openScope`. Register the node with the same channel so a portal can place it anywhere under the UI root. Reuse the seat's key and pad filters and pointer region. A dismissible overlay binds `onBack` on its node and calls the scope disposer as it closes. Scope cleanup follows the node and channel lifetimes. Focus state remains presentation-only.
