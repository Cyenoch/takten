# Material

Component of @takten/render.

Changes how the entity's `Sprite` is drawn. Sprites without one, or with only a blend mode, are batched.

## Fields

- `blend` (Blend mode): one of `"add"`, `"erase"`, `"multiply"`, `"normal"`, `"screen"`, `"subtract"`. Default: `"normal"`. A `BlendMode`.
- `shader`: path of a shader, or "" for none. Default: `""`. Handle from `shaderHandle` or `assets.asset("shader", path)`; 0 is the normal sprite shader.
- `map` (Extra texture): path of a texture, or "" for none. Default: `""`. Texture handle read by the shader's `map(uv)`: noise, a mask, or a render target.
- `params` (Shader parameters): object with up to 16 items in the order of their keys, each: number. Default: empty. Edit in the source document. Uniform values, see `setUniforms`.

## Example

With the defaults:

```json
{
  "Material": {}
}
```
