// Every WebGL 2 row logs one line and appends it to #log, so the same page read in Chrome (with
// its DOM dumped) and in the native app produces the same lines for a byte-for-byte comparison.

const canvas = document.getElementById("gl") as HTMLCanvasElement;
canvas.width = 64;
canvas.height = 64;
const gl = canvas.getContext("webgl2", { depth: true, stencil: true, antialias: false })!;

const lines: string[] = [];
function row(line: string): void {
  lines.push(line);
  console.log(line);
  (document.getElementById("log") as HTMLElement).textContent = lines.join("\n");
}

row(`context ${gl instanceof WebGL2RenderingContext} ${gl.getError()}`);

const maxSamples = gl.getParameter(gl.MAX_SAMPLES) as number;
row(`maxsamples ${maxSamples >= 1}`);

function shader(type: number, source: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, source);
  gl.compileShader(s);
  return s;
}
const program = gl.createProgram()!;
gl.attachShader(program, shader(gl.VERTEX_SHADER,
  "#version 300 es\nin vec2 p;\nvoid main() { gl_Position = vec4(p, 0.0, 1.0); }"));
gl.attachShader(program, shader(gl.FRAGMENT_SHADER,
  "#version 300 es\nprecision mediump float;\nout vec4 o;\nvoid main() { o = vec4(1.0, 0.5, 0.25, 1.0); }"));
gl.linkProgram(program);
gl.useProgram(program);
const buffer = gl.createBuffer()!;
gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.8, -0.8, 0.8, -0.8, 0.0, 0.8]), gl.STATIC_DRAW);
const at = gl.getAttribLocation(program, "p");
gl.enableVertexAttribArray(at);
gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);

// --- renderbufferStorageMultisample: storage, clamping and the sample count it reports --------
const color = gl.createRenderbuffer()!;
gl.bindRenderbuffer(gl.RENDERBUFFER, color);
gl.renderbufferStorageMultisample(gl.RENDERBUFFER, Math.min(4, maxSamples), gl.RGBA8, 64, 64);
row(`msstorage ${gl.getError()} ${gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_WIDTH)}x${gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_HEIGHT)} ${gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_INTERNAL_FORMAT) === gl.RGBA8} ${gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_SAMPLES)}`);
// A count past the maximum is INVALID_OPERATION.
gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 100000, gl.RGBA8, 64, 64);
row(`msoversamples ${gl.getError()}`);
// A negative width is INVALID_VALUE, a bad target INVALID_ENUM.
gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 4, gl.RGBA8, -1, 64);
row(`msnegative ${gl.getError() === gl.INVALID_VALUE}`);
gl.renderbufferStorageMultisample(gl.TEXTURE_2D, 4, gl.RGBA8, 64, 64);
row(`mstarget ${gl.getError() === gl.INVALID_ENUM}`);
// Re-store at the sample count the blit test wants.
gl.renderbufferStorageMultisample(gl.RENDERBUFFER, Math.min(4, maxSamples), gl.RGBA8, 64, 64);

const multisampled = gl.createFramebuffer()!;
gl.bindFramebuffer(gl.FRAMEBUFFER, multisampled);
gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
row(`mscomplete ${gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE} ${gl.getError()}`);
row(`msattach ${gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE) === gl.RENDERBUFFER} ${gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME) === color}`);

// --- draw into the multisampled buffer, resolve with a blit into the default ------------------
gl.viewport(0, 0, 64, 64);
gl.clearColor(0.0, 0.0, 1.0, 1.0);
gl.clear(gl.COLOR_BUFFER_BIT);
gl.drawArrays(gl.TRIANGLES, 0, 3);

// blitFramebuffer validation, before the real blit.
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, multisampled);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
gl.blitFramebuffer(0, 0, 64, 64, 0, 0, 64, 64, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row(`blitok ${gl.getError()}`);
// Same framebuffer on both sides is INVALID_OPERATION.
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, multisampled);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, multisampled);
gl.blitFramebuffer(0, 0, 64, 64, 0, 0, 64, 64, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row(`blitsamesame ${gl.getError() === gl.INVALID_OPERATION}`);
gl.bindFramebuffer(gl.READ_FRAMEBUFFER, multisampled);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
// An empty mask is INVALID_VALUE, an unknown filter INVALID_ENUM.
gl.blitFramebuffer(0, 0, 64, 64, 0, 0, 64, 64, 0, gl.NEAREST);
row(`blitmask0 ${gl.getError()}`);
gl.blitFramebuffer(0, 0, 64, 64, 0, 0, 64, 64, gl.COLOR_BUFFER_BIT, 0);
row(`blitfilter ${gl.getError() === gl.INVALID_ENUM}`);
// A depth blit must be NEAREST.
gl.blitFramebuffer(0, 0, 64, 64, 0, 0, 64, 64, gl.DEPTH_BUFFER_BIT, gl.LINEAR);
row(`blitdepthfilter ${gl.getError() === gl.INVALID_OPERATION}`);
// A resized blit from a multisampled buffer is INVALID_OPERATION.
gl.blitFramebuffer(0, 0, 64, 64, 0, 0, 32, 32, gl.COLOR_BUFFER_BIT, gl.NEAREST);
row(`blitresize ${gl.getError() === gl.INVALID_OPERATION}`);

gl.blitFramebuffer(0, 0, 64, 64, 0, 0, 64, 64, gl.COLOR_BUFFER_BIT, gl.NEAREST);
gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0]);
row(`invalidate ${gl.getError()}`);
gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.TEXTURE_2D]);
row(`invalidatebad ${gl.getError() === gl.INVALID_ENUM}`);

// The resolved image has pixels between the clear and the triangle along its edges.
gl.bindFramebuffer(gl.FRAMEBUFFER, null);
const all = new Uint8Array(64 * 64 * 4);
gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, all);
let blended = 0;
for (let i = 0; i < all.length; i += 4) {
  if (all[i] > 16 && all[i] < 239) blended++;
}
row(`blended ${blended > 30}`);

// --- readBuffer and multiple render targets --------------------------------------------------
const tex0 = gl.createTexture()!;
const tex1 = gl.createTexture()!;
for (const tex of [tex0, tex1]) {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
}
const mrt = gl.createFramebuffer()!;
gl.bindFramebuffer(gl.FRAMEBUFFER, mrt);
gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex0, 0);
gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, tex1, 0);
gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
row(`mrtcomplete ${gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE}`);
gl.clearBufferfv(gl.COLOR, 0, [1, 0, 0, 1]);
gl.clearBufferfv(gl.COLOR, 1, [0, 1, 0, 1]);
row(`clearbuffers ${gl.getError()}`);
gl.readBuffer(gl.COLOR_ATTACHMENT1);
const px = new Uint8Array(4);
gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
row(`readbuffer1 ${px[0]} ${px[1]} ${px[2]} ${gl.getError()}`);
gl.readBuffer(gl.COLOR_ATTACHMENT0);
gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
row(`readbuffer0 ${px[0]} ${px[1]} ${px[2]}`);
gl.readBuffer(gl.BACK);
row(`readbufferback ${gl.getError() === gl.INVALID_OPERATION}`);
gl.bindFramebuffer(gl.FRAMEBUFFER, null);
gl.readBuffer(gl.COLOR_ATTACHMENT0);
row(`readbufferdefault ${gl.getError() === gl.INVALID_OPERATION}`);
gl.readBuffer(gl.BACK);
row(`readbufferreset ${gl.getError()}`);

// --- getFramebufferAttachmentParameter -------------------------------------------------------
gl.bindFramebuffer(gl.FRAMEBUFFER, mrt);
row(`attachtype ${gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE) === gl.TEXTURE} ${gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME) === tex1} ${gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL)}`);
gl.bindFramebuffer(gl.FRAMEBUFFER, null);
row(`attachdefault ${gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE)} ${gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME)}`);

// --- getInternalformatParameter --------------------------------------------------------------
const counts = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA8, gl.SAMPLES)!;
let sawMax = false;
for (let i = 0; i < counts.length; i++) if (counts[i] === maxSamples) sawMax = true;
row(`internalsamples ${counts instanceof Int32Array} ${counts.length > 0} ${sawMax}`);
// NUM_SAMPLE_COUNTS, an OpenGL ES pname WebGL 2 does not expose.
const number = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA8, 0x9380);
row(`internalcounts ${number === null ? "null" : String(number)} ${gl.getError()}`);
gl.getInternalformatParameter(gl.TEXTURE_2D, gl.RGBA8, gl.SAMPLES);
row(`internaltarget ${gl.getError() === gl.INVALID_ENUM}`);
gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA8, gl.TEXTURE_MIN_FILTER);
row(`internalpname ${gl.getError() === gl.INVALID_ENUM}`);

// --- getRenderbufferParameter needs a bound renderbuffer ------------------------------------
gl.bindRenderbuffer(gl.RENDERBUFFER, null);
gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_WIDTH);
row(`rbparamunbound ${gl.getError() === gl.INVALID_OPERATION}`);

// --- copyTexSubImage2D reads the default framebuffer ---------------------------------------
gl.bindFramebuffer(gl.FRAMEBUFFER, null);
gl.viewport(0, 0, 64, 64);
gl.clearColor(0, 1, 0, 1);
gl.clear(gl.COLOR_BUFFER_BIT);
gl.drawArrays(gl.TRIANGLES, 0, 3);
const copyTarget = gl.createTexture()!;
gl.bindTexture(gl.TEXTURE_2D, copyTarget);
gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 64, 64);
gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, 64, 64);
row(`copytexsub ${gl.getError()}`);
const sampler = gl.createFramebuffer()!;
gl.bindFramebuffer(gl.FRAMEBUFFER, sampler);
gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, copyTarget, 0);
row(`copysamplercomplete ${gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE}`);
gl.readPixels(2, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
row(`copied ${px[0]} ${px[1]} ${px[2]}`);
gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, -1, 0, 0, 0, 4, 4);
row(`copytexsubnegative ${gl.getError() === gl.INVALID_VALUE}`);

// --- the buffer family three.js uses ---------------------------------------------------------
const ubo = gl.createBuffer()!;
gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
gl.bufferData(gl.UNIFORM_BUFFER, 64, gl.STATIC_DRAW);
gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, ubo, 0, 16);
row(`binduniformrange ${gl.getError()}`);
gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, ubo);
row(`bindtfbase ${gl.getError()}`);

const pack = gl.createBuffer()!;
gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
gl.bufferData(gl.PIXEL_PACK_BUFFER, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), gl.STATIC_DRAW);
const back = new Uint8Array(4);
gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 2, back);
row(`getbuffersub ${back.join(",")}`);
gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);

const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!;
gl.flush();
row(`sync ${gl.isSync(sync)} ${gl.getSyncParameter(sync, gl.OBJECT_TYPE) === gl.SYNC_FENCE}`);
const waited = gl.clientWaitSync(sync, gl.SYNC_FLUSH_COMMANDS_BIT, 0);
row(`synccondition ${waited !== gl.WAIT_FAILED} ${gl.getError()}`);
gl.deleteSync(sync);
row(`syncdel ${gl.isSync(sync) === false}`);

gl.bindFramebuffer(gl.FRAMEBUFFER, null);
gl.disable(gl.SCISSOR_TEST);
row(`end ${gl.getError()}`);
