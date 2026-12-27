// The first ring gives the silhouette definition. The four outer taps soften
// it without widening the shadow on corners or filling equipment seams.
const axial = 0.17;
const diagonal = 0.11;
const outer = 0.085;
const limit = 0.57;

// Each bilinear probe covers four texels. Rotating the 2x2 footprint about
// the center covers every tap of the two rings. Only a possible edge needs
// the individual texel and depth tests, including at the screen boundary.
export const edgeShadowGL = `
uniform highp sampler2D tkEdges, tkEdgeDepth;
float tkShadowFactor(vec2 uv) {
  ivec2 size = textureSize(tkEdges, 0);
  ivec2 p = ivec2(uv * vec2(size));
  vec2 stepUV = 1.0 / vec2(size);
  float nearby = textureLod(tkEdges, uv + vec2( 1.5, 0.5)*stepUV, 0.0).r
               + textureLod(tkEdges, uv + vec2(-0.5, 1.5)*stepUV, 0.0).r
               + textureLod(tkEdges, uv + vec2(-1.5,-0.5)*stepUV, 0.0).r
               + textureLod(tkEdges, uv + vec2( 0.5,-1.5)*stepUV, 0.0).r;
  if (nearby == 0.0) return 1.0;
  if (texelFetch(tkEdges,p,0).r > 0.0) return 1.0;
  float center = texelFetch(tkEdgeDepth,p,0).r;
  float shade = 0.0;
  for (int i=0; i<4; i++) {
    ivec2 a = ivec2(int(i==0)-int(i==1),int(i==2)-int(i==3));
    for (int j=0; j<3; j++) {
      ivec2 offset = j==0 ? a : j==1 ? a+ivec2(-a.y,a.x) : 2*a;
      ivec2 q = p+offset;
      if (any(lessThan(q,ivec2(0))) || any(greaterThanEqual(q,size))) continue;
      if (texelFetch(tkEdges,q,0).r > 0.0 && tkDepthInFront(texelFetch(tkEdgeDepth,q,0).r,center))
        shade += j==0 ? ${axial} : j==1 ? ${diagonal} : ${outer};
    }
  }
  return 1.0-min(shade,${limit});
}`;

export const edgeShadowGPU = `
fn tkEdgeShadow(pixel:vec2f, edges:texture_2d<f32>, edgeSampler:sampler, depth:texture_depth_2d, reversed:bool) -> f32 {
  let size = vec2i(textureDimensions(edges));
  let p = vec2i(pixel);
  let stepUV = 1.0 / vec2f(size);
  let nearby = textureSampleLevel(edges,edgeSampler,(pixel + vec2f( 1.5, 0.5))*stepUV,0.0).r
             + textureSampleLevel(edges,edgeSampler,(pixel + vec2f(-0.5, 1.5))*stepUV,0.0).r
             + textureSampleLevel(edges,edgeSampler,(pixel + vec2f(-1.5,-0.5))*stepUV,0.0).r
             + textureSampleLevel(edges,edgeSampler,(pixel + vec2f( 0.5,-1.5))*stepUV,0.0).r;
  if (nearby == 0.0) { return 1.0; }
  if (textureLoad(edges,p,0).r > 0.0) { return 1.0; }
  let center = textureLoad(depth,p,0);
  var shade = 0.0;
  for (var i=0; i<4; i++) {
    let a = vec2i(i32(i==0)-i32(i==1),i32(i==2)-i32(i==3));
    for (var j=0; j<3; j++) {
      let offset = select(select(2*a,a+vec2i(-a.y,a.x),j==1),a,j==0);
      let q = p+offset;
      if (any(q < vec2i(0)) || any(q >= size)) { continue; }
      if (textureLoad(edges,q,0).r > 0.0) {
        let d = textureLoad(depth,q,0);
        if (select((d < center), (d > center), reversed)) {
          shade += select(select(${outer},${diagonal},j==1),${axial},j==0);
        }
      }
    }
  }
  return 1.0-min(shade,${limit});
}`;
