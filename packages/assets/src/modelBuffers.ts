import { DataReader } from "./dataReader";

export const MODEL_MESHOPT = "EXT_meshopt_compression";

/** glTF requires the declared decoded view to describe exactly one output block. */
function checkCompressedView(view: DataReader, lengths: number[], length: number) {
  const block = view.at("extensions").at(MODEL_MESHOPT);
  block.only("buffer", "byteOffset", "byteLength", "byteStride", "count", "mode", "filter");
  const buffer = block.at("buffer").integer(0, lengths.length - 1);
  const start = block.optional("byteOffset", (field) => field.integer(0), 0);
  block.at("byteLength").integer(1, lengths[buffer]! - start);
  const stride = block.at("byteStride").integer(1, 256);
  const count = block.at("count").integer(1, Number.MAX_SAFE_INTEGER);
  const mode = block.at("mode").oneOf(["ATTRIBUTES", "TRIANGLES", "INDICES"]);
  if (view.has("target") && view.at("target").integer() !== (mode === "ATTRIBUTES" ? 34962 : 34963))
    block.at("mode").fail("mode conflicts with the buffer view target");
  const filter = block.optional(
    "filter",
    (field) => field.oneOf(["NONE", "OCTAHEDRAL", "QUATERNION", "EXPONENTIAL"]),
    "NONE",
  );
  if (count * stride !== length)
    block.at("count").fail("count × byteStride must match the decoded byteLength");
  if (view.has("byteStride")) view.at("byteStride").integer(stride, stride);
  if (mode === "ATTRIBUTES") {
    if (stride % 4) block.at("byteStride").fail("attributes require four-byte alignment");
    if (
      (filter === "OCTAHEDRAL" && stride !== 4 && stride !== 8) ||
      (filter === "QUATERNION" && stride !== 8)
    )
      block.at("filter").fail(`${filter} cannot decode a stride of ${stride}`);
  } else {
    if (stride !== 2 && stride !== 4)
      block.at("byteStride").fail("indices require two or four bytes");
    if (mode === "TRIANGLES" && count % 3) block.at("count").fail("expected complete triangles");
    if (filter !== "NONE") block.at("filter").fail("index buffers cannot use a filter");
  }
}

const componentBytes = new Map([
  [5120, 1],
  [5121, 1],
  [5122, 2],
  [5123, 2],
  [5125, 4],
  [5126, 4],
]);
const components = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

/** Match GLTFLoader's accessor and interleaved buffer cache keys. A single
 * view can hold several typed streams and unrelated motion or instance data. */
function geometryBytes(gltf: DataReader, views: DataReader[]) {
  const seen = new Set<number>();
  const interleaved = new Set<string>();
  const accessors = gltf.optional("accessors", (list) => list.list(), []);
  let bytes = 0;
  function add(field: DataReader) {
    const index = field.integer(0, accessors.length - 1);
    if (seen.has(index)) return;
    seen.add(index);
    const accessor = accessors[index]!;
    const count = accessor.at("count").integer(1, Number.MAX_SAFE_INTEGER);
    const type = accessor.at("componentType").integer();
    const width =
      componentBytes.get(type) ?? accessor.at("componentType").fail("invalid component type");
    const size = components[accessor.at("type").oneOf(["SCALAR", "VEC2", "VEC3", "VEC4"])] * width;
    const viewIndex = accessor.optional("bufferView", (f) => f.integer(0, views.length - 1), -1);
    const view = views[viewIndex];
    const stride = view?.optional("byteStride", (f) => f.integer(size, 252), size) ?? size;
    const offset = accessor.optional("byteOffset", (f) => f.integer(0), 0);
    const slice = Math.floor(offset / stride);
    if (
      view &&
      (stride === size ? offset : slice * stride) + count * stride > view.at("byteLength").integer()
    )
      accessor.at("count").fail("accessor exceeds its buffer view");
    if (stride !== size && !accessor.has("sparse")) {
      const key = [viewIndex, type, slice, count].join("/");
      if (interleaved.has(key)) return;
      interleaved.add(key);
    }
    bytes += count * stride;
  }
  function attributes(fields: DataReader) {
    const value = fields.value;
    if (!value || typeof value !== "object" || Array.isArray(value))
      return fields.fail("expected an attribute table");
    for (const name of Object.keys(value)) add(fields.at(name));
  }
  for (const mesh of gltf.optional("meshes", (list) => list.list(), [])) {
    for (const primitive of mesh.at("primitives").list()) {
      if (primitive.has("indices")) add(primitive.at("indices"));
      if (primitive.has("attributes")) attributes(primitive.at("attributes"));
      for (const target of primitive.optional("targets", (list) => list.list(), []))
        attributes(target);
    }
  }
  return bytes;
}

/** The last, URI-less Meshopt fallback describes decoded offsets. It is never a file. */
export function modelBuffers3D(gltf: DataReader) {
  const buffers = gltf.optional("buffers", (list) => list.list(), []);
  const lengths = buffers.map((buffer) =>
    buffer.at("byteLength").integer(1, Number.MAX_SAFE_INTEGER),
  );
  const required = gltf
    .optional("extensionsRequired", (list) => list.list(), [])
    .some((field) => field.string() === MODEL_MESHOPT);
  const physical = buffers.filter((buffer, index) => {
    if (buffer.has("extensions")) buffer.at("extensions").only(MODEL_MESHOPT);
    if (!index || buffer.has("uri")) return true;
    if (!required || index !== buffers.length - 1)
      buffer.at("uri").fail("only a required Meshopt fallback may omit its URI");
    if (
      buffer.has("extensions") &&
      !buffer.at("extensions").at(MODEL_MESHOPT).only("fallback").at("fallback").boolean()
    )
      buffer.fail("expected a virtual Meshopt fallback");
    return false;
  });
  const files = lengths.slice(0, physical.length);
  const views = gltf.optional("bufferViews", (list) => list.list(), []);
  let meshoptDecodedBytes = 0;
  for (const view of views) {
    const buffer = view.at("buffer").integer(0, lengths.length - 1);
    const offset = view.optional("byteOffset", (field) => field.integer(0), 0);
    const length = view.at("byteLength").integer(1, lengths[buffer]! - offset);
    if (view.has("extensions") && view.at("extensions").only(MODEL_MESHOPT).has(MODEL_MESHOPT)) {
      checkCompressedView(view, files, length);
      meshoptDecodedBytes += length;
    } else if (buffer >= physical.length) {
      view.at("buffer").fail("a fallback buffer requires a compressed view");
    }
  }
  const decodedBufferBytes = geometryBytes(gltf, views);
  if (
    meshoptDecodedBytes &&
    !gltf
      .optional("extensionsUsed", (list) => list.list(), [])
      .some((f) => f.string() === MODEL_MESHOPT)
  )
    gltf.at("extensionsUsed").fail(`missing ${MODEL_MESHOPT}`);
  const bufferBytes = files.reduce((sum, length) => sum + length, 0);
  if (![bufferBytes, decodedBufferBytes, meshoptDecodedBytes].every(Number.isSafeInteger))
    gltf.at("buffers").fail("model buffer sizes exceed safe integer precision");
  return { physical, bufferBytes, decodedBufferBytes, meshoptDecodedBytes };
}

/** GLTFLoader's Meshopt plugin reads a buffer before the platform's buffer-view hook.
 * Supply the local payload as a GLB BIN chunk so that no URL loader is involved. */
export function modelInput3D(input: Readonly<Record<string, unknown>>, binary?: Uint8Array) {
  if (!binary) return JSON.stringify(input);
  const buffers = new DataReader(input, "model").at("buffers").list();
  const json = new TextEncoder().encode(
    JSON.stringify({
      ...input,
      buffers: [{ byteLength: binary.byteLength }, ...buffers.slice(1).map((f) => f.value)],
    }),
  );
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const binLength = Math.ceil(binary.length / 4) * 4;
  const result = new Uint8Array(28 + jsonLength + binLength);
  const view = new DataView(result.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, result.length, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  result.set(json, 20);
  result.fill(0x20, 20 + json.length, 20 + jsonLength);
  view.setUint32(20 + jsonLength, binLength, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  result.set(binary, 28 + jsonLength);
  return result.buffer;
}
