// Draws a triangle into a 4x multisampled renderbuffer, resolves it with blitFramebuffer into the
// canvas, and invalidates the multisampled attachment: what three.js does for a render target with
// `samples: 4` (the transmission pass of MeshPhysicalMaterial on an antialiased renderer).
const canvas = document.getElementById("c") as HTMLCanvasElement;
const out = document.getElementById("out") as HTMLElement;
const gl = canvas.getContext("webgl2", { antialias: false }) as WebGL2RenderingContext;

function shader(type: number, source: string): WebGLShader {
  const s = gl.createShader(type) as WebGLShader;
  gl.shaderSource(s, source);
  gl.compileShader(s);
  return s;
}

const program = gl.createProgram() as WebGLProgram;
gl.attachShader(program, shader(gl.VERTEX_SHADER, "#version 300 es\nin vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }"));
gl.attachShader(program, shader(gl.FRAGMENT_SHADER, "#version 300 es\nprecision mediump float; out vec4 o; void main() { o = vec4(0.08, 0.08, 0.08, 1.0); }"));
gl.linkProgram(program);
gl.useProgram(program);

const buffer = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.8, -0.7, 0.8, -0.5, -0.1, 0.8]), gl.STATIC_DRAW);
const at = gl.getAttribLocation(program, "p");
gl.enableVertexAttribArray(at);
gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);

const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES) as number);
const color = gl.createRenderbuffer();
gl.bindRenderbuffer(gl.RENDERBUFFER, color);
gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA8, 320, 200);
const multisampled = gl.createFramebuffer();
gl.bindFramebuffer(gl.FRAMEBUFFER, multisampled);
gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;

gl.viewport(0, 0, 320, 200);
gl.clearColor(0.94, 0.93, 0.92, 1);
gl.clear(gl.COLOR_BUFFER_BIT);
gl.drawArrays(gl.TRIANGLES, 0, 3);

gl.bindFramebuffer(gl.READ_FRAMEBUFFER, multisampled);
gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
gl.blitFramebuffer(0, 0, 320, 200, 0, 0, 320, 200, gl.COLOR_BUFFER_BIT, gl.NEAREST);
gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0]);
gl.bindFramebuffer(gl.FRAMEBUFFER, null);

// An edge pixel of the resolved image is a blend of the two colours only when it was multisampled.
const pixels = new Uint8Array(320 * 200 * 4);
gl.readPixels(0, 0, 320, 200, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
let blended = 0;
for (let i = 0; i < pixels.length; i += 4) {
  if (pixels[i] > 40 && pixels[i] < 220) blended++;
}
const text = "samples " + String(samples) + ", complete " + String(complete) +
  ", blended edge pixels " + (blended > 100 ? "yes" : "no") + ", error " + String(gl.getError());
out.textContent = text;
console.log(text);
