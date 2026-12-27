// WebGL 2's validation corners, one per row, logged with the numeric error code so Chrome's DOM
// dump and the native run can be compared byte for byte. Every row drains earlier errors first.

const canvas = document.getElementById("gl") as HTMLCanvasElement;
canvas.width = 64;
canvas.height = 64;
const gl = canvas.getContext("webgl2", { depth: true, stencil: true, antialias: false })!;

const lines: string[] = [];
function row(name: string, value: string | number | boolean): void {
  const line = `${name} ${String(value)}`;
  lines.push(line);
  console.log(line);
  (document.getElementById("log") as HTMLElement).textContent = lines.join("\n");
  // Each row's leftovers are cleared so the next row measures only its own operation.
  drain();
}
function drain(): void {
  for (let i = 0; i < 32; i++) if (gl.getError() === 0) return;
}
const code = (): number => gl.getError();

// --- Objects ---------------------------------------------------------------------------------
function texture(internal: number, format: number, type: number): WebGLTexture {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texStorage2D(gl.TEXTURE_2D, 1, internal, 4, 4);
  return t;
}
const texRGBA = texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
const texRGB = texture(gl.RGB8, gl.RGB, gl.UNSIGNED_BYTE);
function framebuffer(color: WebGLTexture | null, depth: WebGLRenderbuffer | null = null): WebGLFramebuffer {
  const f = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  if (color) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
  if (depth) gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
  return f;
}
const fbRGBA = framebuffer(texRGBA);
const fbRGB = framebuffer(texRGB);
const fbEmpty = framebuffer(null);
const rbColor = gl.createRenderbuffer()!;
gl.bindRenderbuffer(gl.RENDERBUFFER, rbColor);
gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 4, gl.RGBA8, 4, 4);
const fbMSAA = gl.createFramebuffer()!;
gl.bindFramebuffer(gl.FRAMEBUFFER, fbMSAA);
gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rbColor);
const rbDepth24 = gl.createRenderbuffer()!;
gl.bindRenderbuffer(gl.RENDERBUFFER, rbDepth24);
gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, 4, 4);
const fbDepth24 = framebuffer(texRGBA, rbDepth24);
const rbDepth16 = gl.createRenderbuffer()!;
gl.bindRenderbuffer(gl.RENDERBUFFER, rbDepth16);
gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, 4, 4);
const tex2 = texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
const fbDepth16 = framebuffer(tex2, rbDepth16);
const mrt = gl.createFramebuffer()!;
gl.bindFramebuffer(gl.FRAMEBUFFER, mrt);
gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texRGBA, 0);
gl.bindFramebuffer(gl.FRAMEBUFFER, null);
drain();

// --- blitFramebuffer --------------------------------------------------------------------------
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbEmpty);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbRGBA);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-empty-read", code());

gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbMSAA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbEmpty);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-empty-draw", code());

gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbMSAA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbRGB);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-format-mismatch", code());

gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbMSAA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbRGBA);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
row("blit-depth-missing", code());

gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbDepth24);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbDepth16);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
row("blit-depth-formats", code());

gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbMSAA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbRGBA);
gl.blitFramebuffer(0, 0, 0, 0, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-zero-src", code());

gl.blitFramebuffer(4, 4, 0, 0, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-inverted-src", code());

gl.blitFramebuffer(-1, 0, 3, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-negative-src", code());

// --- readBuffer / readPixels -----------------------------------------------------------------
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, mrt);
gl.readBuffer(gl.COLOR_ATTACHMENT1);
row("readbuffer-unattached", code());
const px = new Uint8Array(4);
gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
row("readpixels-unattached", code());

gl.bindFramebuffer(gl.FRAMEBUFFER, null);
gl.readBuffer(gl.NONE);
gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
row("readpixels-none", code());
gl.readBuffer(gl.BACK);

// --- copyTexSubImage2D ------------------------------------------------------------------------
gl.bindFramebuffer(gl.FRAMEBUFFER, null);
gl.bindTexture(gl.TEXTURE_2D, texRGBA);
gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 2, 2, 0, 0, 8, 8);
row("copy-past-texture", code());
gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 60, 0, 8, 8);
row("copy-past-source", code());

// --- texStorage immutability and levels ------------------------------------------------------
gl.bindTexture(gl.TEXTURE_2D, tex2);
gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
row("texstorage-twice", code());
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
row("teximage-immutable", code());
const tex3 = gl.createTexture()!;
gl.bindTexture(gl.TEXTURE_2D, tex3);
gl.texStorage2D(gl.TEXTURE_2D, 4, gl.RGBA8, 4, 4);
row("texstorage-too-many-levels", code());
const tex4 = gl.createTexture()!;
gl.bindTexture(gl.TEXTURE_2D, tex4);
gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 0, 4);
row("texstorage-zero-width", code());

// --- clearBuffer -----------------------------------------------------------------------------
gl.bindFramebuffer(gl.FRAMEBUFFER, fbRGBA);
gl.clearBufferfv(gl.COLOR, gl.getParameter(gl.MAX_DRAW_BUFFERS) as number, [0, 0, 0, 0]);
row("clearbuffer-draw-range", code());
gl.clearBufferfv(gl.COLOR, -1, [0, 0, 0, 0]);
row("clearbuffer-draw-negative", code());
gl.clearBufferfv(0x1234, 0, [0, 0, 0, 0]);
row("clearbuffer-bad-buffer", code());
gl.clearBufferfv(gl.DEPTH, 0, [1, 0, 0, 0]);
row("clearbuffer-depth-missing", code());
gl.clearBufferiv(gl.COLOR, 0, [1, 0, 0, 0]);
row("clearbuffer-iv-float", code());
gl.clearBufferuiv(gl.COLOR, 0, [1, 0, 0, 0]);
row("clearbuffer-uiv-float", code());

// --- Buffer ranges ----------------------------------------------------------------------------
const ubo = gl.createBuffer()!;
gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
gl.bufferData(gl.UNIFORM_BUFFER, 64, gl.STATIC_DRAW);
const maxUbo = gl.getParameter(gl.MAX_UNIFORM_BUFFER_BINDINGS) as number;
const align = gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT) as number;
gl.bindBufferRange(gl.UNIFORM_BUFFER, maxUbo, ubo, 0, 16);
row("bindrange-index", code());
gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, ubo, align === 1 ? 1 : 1, 16);
row("bindrange-offset-unaligned", code());
gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, ubo, 0, 0);
row("bindrange-zero-size", code());
gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, null, 0, 16);
row("bindrange-null", code());
gl.bindBufferBase(gl.ARRAY_BUFFER, 0, ubo);
row("bindbase-bad-target", code());

const bytes = new Uint8Array(8);
gl.bindBuffer(gl.ARRAY_BUFFER, ubo);
gl.getBufferSubData(gl.ARRAY_BUFFER, 60, bytes);
row("getbuffersub-oob", code());

// --- renderbuffers ----------------------------------------------------------------------------
gl.bindRenderbuffer(gl.RENDERBUFFER, rbColor);
gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 0, gl.RGBA8, 4, 4);
row("msaa-zero-samples", code());
gl.getRenderbufferParameter(gl.TEXTURE_2D, gl.RENDERBUFFER_WIDTH);
row("rb-param-bad-target", code());

// --- Queries ----------------------------------------------------------------------------------
const q1 = gl.createQuery()!;
const q2 = gl.createQuery()!;
gl.beginQuery(gl.ANY_SAMPLES_PASSED, q1);
gl.beginQuery(gl.ANY_SAMPLES_PASSED, q2);
row("query-nested", code());
gl.endQuery(gl.ANY_SAMPLES_PASSED);
gl.endQuery(gl.ANY_SAMPLES_PASSED);
row("query-end-unbegun", code());
gl.beginQuery(gl.ANY_SAMPLES_PASSED, q1);
gl.endQuery(gl.ANY_SAMPLES_PASSED);
row("query-result-early", gl.getQueryParameter(q1, gl.QUERY_RESULT) as number);
row("query-result-early-error", code());

// --- Samplers ---------------------------------------------------------------------------------
const sampler = gl.createSampler()!;
gl.bindSampler(gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) as number, sampler);
row("sampler-unit-range", code());
gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_R, gl.LINEAR);
row("sampler-bad-value", code());
gl.samplerParameteri(sampler, 0x1234, gl.LINEAR);
row("sampler-bad-pname", code());

// --- Sync -------------------------------------------------------------------------------------
const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!;
gl.flush();
gl.waitSync(sync, gl.SYNC_FLUSH_COMMANDS_BIT, gl.TIMEOUT_IGNORED);
row("waitsync-flush-flag", code());
gl.waitSync(sync, 0, 5);
row("waitsync-bad-timeout", code());
gl.deleteSync(sync);

// --- Transform feedback -----------------------------------------------------------------------
const tf = gl.createTransformFeedback()!;
gl.bindTransformFeedback(gl.ARRAY_BUFFER, tf);
row("tf-bind-bad-target", code());
gl.beginTransformFeedback(gl.TRIANGLES);
row("tf-begin-no-program", code());
gl.beginTransformFeedback(gl.TRIANGLE_STRIP);
row("tf-begin-bad-mode", code());

// --- disambiguation rows ----------------------------------------------------------------------
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbRGBA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbRGB);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-format-nons", code());

gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbRGBA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbRGB);
gl.blitFramebuffer(-1, 0, 3, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-out-nons", code());
gl.blitFramebuffer(4, 4, 0, 0, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-inverted-nons", code());
gl.blitFramebuffer(0, 0, 0, 0, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-zero-nons", code());

gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbDepth24);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbDepth24);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
row("blit-depth-same", code());

const rbDepthStencil = gl.createRenderbuffer()!;
gl.bindRenderbuffer(gl.RENDERBUFFER, rbDepthStencil);
gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, 4, 4);
const texDS = texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
const fbDS = gl.createFramebuffer()!;
gl.bindFramebuffer(gl.FRAMEBUFFER, fbDS);
gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texDS, 0);
gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, rbDepthStencil);
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbDS);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbDepth24);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
row("blit-depth-ds-vs-depth", code());

const rbMS2 = gl.createRenderbuffer()!;
gl.bindRenderbuffer(gl.RENDERBUFFER, rbMS2);
gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 2, gl.RGBA8, 4, 4);
const fbMS2 = gl.createFramebuffer()!;
gl.bindFramebuffer(gl.FRAMEBUFFER, fbMS2);
gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rbMS2);
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbMSAA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbMS2);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-ms-to-ms", code());

gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, ubo);
gl.bindBufferRange(gl.TRANSFORM_FEEDBACK_BUFFER, 0, ubo, 1, 16);
row("bindrange-tf-offset", code());
gl.bindBufferRange(gl.TRANSFORM_FEEDBACK_BUFFER, 0, ubo, 0, 2);
row("bindrange-tf-size", code());
const tfMax = gl.getParameter(gl.MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS) as number;
gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, tfMax, ubo);
row("bindbase-tf-index", code());
gl.bindBufferBase(gl.UNIFORM_BUFFER, maxUbo, ubo);
row("bindbase-ubo-index", code());
gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, ubo, 60, 16);
row("bindrange-past-buffer", code());
// An indexed query is one of the six the specification lists, and each answers a single integer.
// A desktop query that answers a vector — a compute work-group count or size — is INVALID_ENUM,
// not three ints written through the one-int destination the host hands the driver.
const giCount = gl.getIndexedParameter(0x91BE as any, 0);
row("getindexed-compute-count", code());
row("getindexed-compute-null", giCount === null);
const giWorkSize = gl.getIndexedParameter(0x91BF as any, 0);
row("getindexed-compute-size", code());
gl.getIndexedParameter(gl.UNIFORM_BUFFER_START, 0);
row("getindexed-ubo-start", code());
// Bind it for real, so the readback row tests the transform-feedback rule rather than a driver's
// side effect from the failed calls above.
gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, ubo);
drain();
gl.getBufferSubData(gl.ARRAY_BUFFER, 56, new Uint8Array(8));
row("getbuffersub-edge", code());
gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
row("sampler-valid", code());
gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.LINEAR);
row("sampler-wrap-value", code());

// --- refinements ------------------------------------------------------------------------------
const texA = texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
const texB = texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
const fbA = framebuffer(texA, rbDepth24);
const fbB = framebuffer(texB, rbDepth24);
drain();
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbB);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
row("blit-depth-distinct", code());

drain();
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbMSAA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbMSAA);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-same-object", code());

drain();
const rbMS3 = gl.createRenderbuffer()!;
gl.bindRenderbuffer(gl.RENDERBUFFER, rbMS3);
gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 4, gl.RGBA8, 4, 4);
const fbMS3 = gl.createFramebuffer()!;
gl.bindFramebuffer(gl.FRAMEBUFFER, fbMS3);
gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rbMS3);
drain();
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbMSAA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbMS3);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-ms-same-samples", code());

drain();
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbMSAA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbRGBA);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.STENCIL_BUFFER_BIT, gl.NEAREST);
row("blit-stencil-missing", code());

drain();
const plain = gl.createBuffer()!;
gl.bindBuffer(gl.ARRAY_BUFFER, plain);
gl.bufferData(gl.ARRAY_BUFFER, 64, gl.STATIC_DRAW);
gl.getBufferSubData(gl.ARRAY_BUFFER, 56, new Uint8Array(8));
row("getbuffersub-edge-fresh", code());
gl.getBufferSubData(gl.TEXTURE_2D, 0, new Uint8Array(4));
row("getbuffersub-bad-target", code());

drain();
const rbDepth24b = gl.createRenderbuffer()!;
gl.bindRenderbuffer(gl.RENDERBUFFER, rbDepth24b);
gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, 4, 4);
const texC = texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
const fbC = framebuffer(texC, rbDepth24b);
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbC);
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
row("blit-depth-distinct-rbs", code());
gl.blitFramebuffer(0, 0, 4, 4, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-color-distinct", code());

drain();
gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, ubo, 0, 2);
row("bindrange-ubo-size2", code());
gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, ubo, 4, 8);
row("bindrange-ubo-offset4", code());
drain();
gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo);
gl.getBufferSubData(gl.UNIFORM_BUFFER, 56, new Uint8Array(8));
row("getbuffersub-ubo-edge", code());
gl.getBufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, new Uint8Array(4));
row("getbuffersub-no-binding", code());


// --- single-sample clipping and the per-framebuffer read buffer ------------------------------
drain();
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbRGBA);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbRGB);
gl.blitFramebuffer(2, 2, 6, 6, 0, 0, 4, 4, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row("blit-over-single", code());

drain();
gl.bindFramebuffer(gl.FRAMEBUFFER, mrt);
gl.readBuffer(gl.NONE);
drain();
gl.bindFramebuffer(gl.FRAMEBUFFER, null);
gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
row("readbuffer-none-other-framebuffer", code());

drain();
gl.bindFramebuffer(gl.FRAMEBUFFER, mrt);
gl.readBuffer(gl.COLOR_ATTACHMENT1);
drain();
gl.bindFramebuffer(gl.FRAMEBUFFER, fbRGBA);
gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
row("readbuffer-unattached-other-framebuffer", code());

// --- clearBufferfi and single-element clears -------------------------------------------------
drain();
gl.bindFramebuffer(gl.FRAMEBUFFER, fbDS);
gl.clearBufferfi(gl.DEPTH_STENCIL, 0, 0.5, 3);
row("clearbufferfi-valid", code());
drain();
gl.clearBufferfi(gl.DEPTH, 0, 0.5, 3);
row("clearbufferfi-depth", code());
drain();
gl.clearBufferfi(gl.COLOR, 0, 0.5, 3);
row("clearbufferfi-color", code());
drain();
gl.bindFramebuffer(gl.FRAMEBUFFER, fbRGB);
gl.clearBufferfi(gl.DEPTH_STENCIL, 0, 0.5, 3);
row("clearbufferfi-missing", code());

drain();
gl.bindFramebuffer(gl.FRAMEBUFFER, fbDepth24);
gl.clearBufferfv(gl.DEPTH, 0, new Float32Array([0.5]));
row("clear-depth-one", code());

const rbStencil = gl.createRenderbuffer()!;
gl.bindRenderbuffer(gl.RENDERBUFFER, rbStencil);
gl.renderbufferStorage(gl.RENDERBUFFER, gl.STENCIL_INDEX8, 4, 4);
const texStencil = texture(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
const fbStencil = gl.createFramebuffer()!;
gl.bindFramebuffer(gl.FRAMEBUFFER, fbStencil);
gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texStencil, 0);
gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.STENCIL_ATTACHMENT, gl.RENDERBUFFER, rbStencil);
drain();
gl.clearBufferiv(gl.STENCIL, 0, new Int32Array([1]));
row("clear-stencil-one", code());

// --- compressed uploads use the WebGL signatures (no imageSize argument) ---------------------
// Chrome only accepts the format once the extension is enabled; native backs S3TC through the
// host's GL even though it does not advertise the extension object (which is a separate gap).
const s3tc = gl.getExtension("WEBGL_compressed_texture_s3tc") as { COMPRESSED_RGBA_S3TC_DXT5_EXT: number } | null;
const DXT5 = s3tc ? s3tc.COMPRESSED_RGBA_S3TC_DXT5_EXT : 0x83f3;
const texCompressed = gl.createTexture()!;
gl.bindTexture(gl.TEXTURE_2D, texCompressed);
gl.compressedTexImage2D(gl.TEXTURE_2D, 0, DXT5, 4, 4, 0, new Uint8Array(16));
row("compressed-image2d", code());
drain();
gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 4, DXT5, new Uint8Array(16));
row("compressed-sub2d", code());
drain();
const texCompressed3 = gl.createTexture()!;
gl.bindTexture(gl.TEXTURE_2D_ARRAY, texCompressed3);
gl.compressedTexImage3D(gl.TEXTURE_2D_ARRAY, 0, DXT5, 4, 4, 1, 0, new Uint8Array(16));
row("compressed-image3d", code());
drain();
gl.compressedTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 4, 4, 1, DXT5, new Uint8Array(16));
row("compressed-sub3d", code());

// --- a uniform block with more members than a fixed 256-int buffer ---------------------------
const members = Array.from({ length: 300 }, (_, i) => `float v${i};`).join("");
function shader(type: number, source: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, source);
  gl.compileShader(s);
  return s;
}
const bigProgram = gl.createProgram()!;
gl.attachShader(bigProgram, shader(gl.VERTEX_SHADER,
  `#version 300 es\nlayout(std140) uniform Big { ${members} } big;\nin vec2 p;\n` +
  `void main() { gl_Position = vec4(p + vec2(big.v0), 0.0, 1.0); }`));
gl.attachShader(bigProgram, shader(gl.FRAGMENT_SHADER,
  "#version 300 es\nprecision mediump float;\nout vec4 o;\nvoid main() { o = vec4(1.0); }"));
gl.linkProgram(bigProgram);
row("bigblock-linked", gl.getProgramParameter(bigProgram, gl.LINK_STATUS) as boolean);
drain();
const bigIndex = gl.getUniformBlockIndex(bigProgram, "Big");
const bigCount = gl.getActiveUniformBlockParameter(bigProgram, bigIndex, gl.UNIFORM_BLOCK_ACTIVE_UNIFORMS) as number;
row("bigblock-count", bigCount);
drain();
const bigIndices = gl.getActiveUniformBlockParameter(bigProgram, bigIndex, gl.UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES) as Uint32Array;
row("bigblock-indices", bigIndices.length);
row("bigblock-error", code());

// --- compressed subranges are byte ranges, as Chrome 158 (and the Khronos views-with-offsets
// test) treat them: a 16-byte tail selected from a Uint16Array/Uint32Array view is valid, and a
// shorter range is refused, whatever the view's element type.
function compressedTarget(): WebGLTexture {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, t);
  return t;
}
const view16 = new Uint16Array(16).fill(0x1122);
compressedTarget();
gl.compressedTexImage2D(gl.TEXTURE_2D, 0, DXT5, 4, 4, 0, view16, 16);
row("compressed-u16-byte-off16", code());
drain();
compressedTarget();
gl.compressedTexImage2D(gl.TEXTURE_2D, 0, DXT5, 4, 4, 0, view16, 8);
row("compressed-u16-byte-off8", code());
drain();
const view32 = new Uint32Array(8).fill(0x11223344);
compressedTarget();
gl.compressedTexImage2D(gl.TEXTURE_2D, 0, DXT5, 4, 4, 0, view32, 16);
row("compressed-u32-byte-off16", code());
drain();
compressedTarget();
gl.compressedTexImage2D(gl.TEXTURE_2D, 0, DXT5, 4, 4, 0, view32, 4, 4);
row("compressed-u32-byte-off4-len4", code());

// --- an upload's view must hold the bytes its region and the pixel storage parameters describe:
// Chrome refuses a shorter one with INVALID_OPERATION and uploads nothing.
function tex3D(): WebGLTexture {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_3D, t);
  gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 2, 2, 2);
  return t;
}
tex3D();
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(28));
row("sub3d-short", code());
tex3D();
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(32));
row("sub3d-exact", code());
function mutable3D(): WebGLTexture {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_3D, t);
  return t;
}
mutable3D();
gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 2, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(28));
row("image3d-short", code());
mutable3D();
gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 2, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(32));
row("image3d-exact", code());

// The refused upload left the texture as it was: red where a green one would have written.
const t3 = tex3D();
const red = new Uint8Array(32);
for (let i = 0; i < 32; i += 4) {
  red[i] = 255;
  red[i + 3] = 255;
}
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, red);
const fb3 = gl.createFramebuffer()!;
gl.bindFramebuffer(gl.FRAMEBUFFER, fb3);
gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t3, 0, 0);
const green = new Uint8Array(4);
green[1] = 255;
green[3] = 255;
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, green);
row("sub3d-short-error", code());
const px3 = new Uint8Array(4);
gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px3);
row("sub3d-short-unchanged", px3[0] === 255 && px3[1] === 0);
gl.bindFramebuffer(gl.FRAMEBUFFER, null);

// The 2D uploads follow the same rule.
const t2d = gl.createTexture()!;
gl.bindTexture(gl.TEXTURE_2D, t2d);
gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(60));
row("sub2d-short", code());
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64));
row("sub2d-exact", code());
const tImg = gl.createTexture()!;
gl.bindTexture(gl.TEXTURE_2D, tImg);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(60));
row("image2d-short", code());
gl.bindTexture(gl.TEXTURE_2D, tImg);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64));
row("image2d-exact", code());

// The pixel storage parameters are part of the count: row length 8 with one skipped row over a
// 2x1 region needs two 32-byte rows.
tex3D();
gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 8);
gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 1);
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(36));
row("unpack-row-skip-short", code());
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(40));
row("unpack-row-skip-exact", code());
gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);

// Alignment pads every row: a 1x2 RGB8 region's rows are 3 bytes padded to 4.
const tRGB = gl.createTexture()!;
gl.bindTexture(gl.TEXTURE_2D, tRGB);
gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGB8, 1, 2);
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 2, gl.RGB, gl.UNSIGNED_BYTE, new Uint8Array(6));
row("unpack-align-short", code());
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 2, gl.RGB, gl.UNSIGNED_BYTE, new Uint8Array(7));
row("unpack-align-exact", code());


// --- the source image height for 3D uploads -------------------------------------------------
// A 3D upload reads its region out of a source image UNPACK_IMAGE_HEIGHT rows tall (the region
// height when that is 0); skipRows + height must fit inside it or the call is INVALID_OPERATION,
// however long the view is. 2D uploads ignore UNPACK_IMAGE_HEIGHT and have no such rule.
tex3D();
gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 8);
gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 1);
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(40));
row("imageheight-missing", code());
gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 2);
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(39));
row("imageheight-39", code());
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(40));
row("imageheight-40", code());
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(63));
row("imageheight-63", code());
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(160));
row("imageheight-160", code());
gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, 1);
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(103));
row("imageheight-skipimage-103", code());
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(104));
row("imageheight-skipimage-104", code());
for (const p of [gl.UNPACK_ROW_LENGTH, gl.UNPACK_IMAGE_HEIGHT, gl.UNPACK_SKIP_ROWS, gl.UNPACK_SKIP_IMAGES]) {
  gl.pixelStorei(p, 0);
}

mutable3D();
gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 8);
gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 1);
gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 2, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(40));
row("image3d-imageheight-missing", code());
gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 2);
gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 2, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(40));
row("image3d-imageheight-40", code());
for (const p of [gl.UNPACK_ROW_LENGTH, gl.UNPACK_IMAGE_HEIGHT, gl.UNPACK_SKIP_ROWS]) {
  gl.pixelStorei(p, 0);
}

const t2u = gl.createTexture()!;
gl.bindTexture(gl.TEXTURE_2D, t2u);
gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 8);
gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 1);
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(39));
row("imageheight-2d-39", code());
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(40));
row("imageheight-2d-40", code());
gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 2);
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(40));
row("imageheight-2d-img2-40", code());
for (const p of [gl.UNPACK_ROW_LENGTH, gl.UNPACK_IMAGE_HEIGHT, gl.UNPACK_SKIP_ROWS]) {
  gl.pixelStorei(p, 0);
}

gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, 2);
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(7));
row("imageheight-2d-skipimages-7", code());
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(8));
row("imageheight-2d-skipimages-8", code());
gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, 0);

// A pixel-store value GL rejects is INVALID_VALUE and leaves the state as it was, so the count
// that walks the view keeps the value the driver keeps: a 2x1 RGBA8 row still needs its 8 bytes.
gl.pixelStorei(gl.UNPACK_SKIP_ROWS, -1);
row("unpack-negative-skip", code());
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(7));
row("unpack-negative-skip-short", code());
gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(8));
row("unpack-negative-skip-exact", code());
row("unpack-negative-skip-state", gl.getParameter(gl.UNPACK_SKIP_ROWS) as number);

// The packed pairs the byte count used to miss read four bytes a pixel, and a pair the count does
// not know is refused rather than handed to the driver: a 2x2x2 region needs 32 bytes.
const t9e5 = gl.createTexture()!;
gl.bindTexture(gl.TEXTURE_3D, t9e5);
gl.texStorage3D(gl.TEXTURE_3D, 1, 0x8C3D /* RGB9_E5 */, 2, 2, 2);
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 2, 2, gl.RGB, gl.UNSIGNED_INT_5_9_9_9_REV, new Uint8Array(31));
row("rgb9e5-short", code());
const t10a2 = gl.createTexture()!;
gl.bindTexture(gl.TEXTURE_3D, t10a2);
gl.texStorage3D(gl.TEXTURE_3D, 1, 0x906F /* RGB10_A2UI */, 2, 2, 2);
gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 2, 2, 2, gl.RGBA_INTEGER, gl.UNSIGNED_INT_2_10_10_10_REV, new Uint8Array(31));
row("rgba-integer-2-10-10-10-short", code());
