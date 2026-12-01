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
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbRGBA);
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
