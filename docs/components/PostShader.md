# PostShader

Component of @takten/render.

A custom full-screen shader, see `ShaderDef`.

## Fields

- `enabled`: true or false. Default: `true`.
- `order`: integer. Default: `60`.
- `minQuality` (Lowest quality): one of `"high"`, `"low"`, `"medium"`. Default: `"low"`. A `Quality`: below it the effect is skipped.
- `shader`: path of a shader, or "" for none. Default: `""`.
- `map` (Extra texture): path of a texture, or "" for none. Default: `""`.
- `params` (Shader parameters): object with up to 16 items in the order of their keys, each: number. Default: empty. Edit in the source document.

## Example

With the defaults:

```json
{
  "PostShader": {}
}
```
