# Design

`RenderBase` stores the cap and the most recently requested ratio. Its resize path applies the cap before the backend chooses the effective ratio. Changing the cap recomputes resolution from the original request and keeps the current logical size. Pixi continues to apply its view budget and uses the same surface resize path after a cap change or platform resize.
