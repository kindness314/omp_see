/* Live desktop refraction for the Windows HUD. Pixels remain local to this window. */
const canvas = document.getElementById("glass-desktop");
const hud = document.getElementById("hud");
const bridge = window.ompHud;

if (canvas && bridge?.glassSource) {
	bridge.state().then(state => {
		if (state.nativeGlass) document.documentElement.classList.add("native-glass");
		else return startGlass();
	}).catch(error => console.error("Desktop glass:", error));
}

async function startGlass() {
	const gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: false });
	if (!gl) throw new Error("WebGL unavailable");
	const shader = (type, source) => {
		const result = gl.createShader(type);
		gl.shaderSource(result, source);
		gl.compileShader(result);
		if (!gl.getShaderParameter(result, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(result));
		return result;
	};
	const program = gl.createProgram();
	gl.attachShader(program, shader(gl.VERTEX_SHADER, `attribute vec2 p; varying vec2 uv; void main(){ uv=(p+1.0)*0.5; gl_Position=vec4(p,0.0,1.0); }`));
	gl.attachShader(program, shader(gl.FRAGMENT_SHADER, `
		precision highp float;
		varying vec2 uv;
		uniform sampler2D desktop;
		uniform vec2 size;
		uniform vec4 area;
		void main() {
			vec2 pos = vec2(uv.x, 1.0-uv.y) * size;
			float radius = 20.0;
			vec2 q = abs(pos-size*0.5) - (size*0.5-vec2(radius));
			float distance = length(max(q,0.0)) + min(max(q.x,q.y),0.0) - radius;
			float inside = -distance;
			vec2 normal = normalize(max(q,0.0) * sign(pos-size*0.5) + vec2(0.00001));
			if (q.x < 0.0 && q.y < 0.0) normal = q.x > q.y ? vec2(sign(pos.x-size.x*0.5),0.0) : vec2(0.0,sign(pos.y-size.y*0.5));
			float bevel = pow(clamp(1.0-inside/28.0,0.0,1.0),2.0);
			vec2 local = (pos - normal * bevel * 17.0) / size;
			vec2 samplePos = area.xy + local * area.zw;
			vec2 tex = samplePos;
			vec2 stepSize = area.zw / size * 4.0;
			vec3 color = texture2D(desktop,tex).rgb * 0.2;
			color += texture2D(desktop,tex+vec2(stepSize.x,0.0)).rgb * 0.2;
			color += texture2D(desktop,tex-vec2(stepSize.x,0.0)).rgb * 0.2;
			color += texture2D(desktop,tex+vec2(0.0,stepSize.y)).rgb * 0.2;
			color += texture2D(desktop,tex-vec2(0.0,stepSize.y)).rgb * 0.2;
			vec2 fringe = normal * bevel * 0.001;
			color.r = mix(color.r, texture2D(desktop,tex-fringe).r, bevel * 0.4);
			color.b = mix(color.b, texture2D(desktop,tex+fringe).b, bevel * 0.4);
			color = mix(color, vec3(0.94,0.98,0.97), 0.78);
			color += bevel * 0.055;
			gl_FragColor = vec4(color, 1.0-smoothstep(-0.8,0.8,distance));
		}`));
	gl.linkProgram(program);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
	gl.useProgram(program);
	const buffer = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
	const position = gl.getAttribLocation(program, "p");
	gl.enableVertexAttribArray(position);
	gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
	const texture = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, texture);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	const sizeUniform = gl.getUniformLocation(program, "size");
	const areaUniform = gl.getUniformLocation(program, "area");
	const video = document.createElement("video");
	video.muted = true;
	video.playsInline = true;
	let sourceId = null;
	let stream = null;
	let geometry = null;
	let busy = false;
	let hasFrame = false;
	let lastFrameTime = -1;
	async function updateSource() {
		if (busy) return;
		busy = true;
		try {
			const current = await bridge.glassSource();
			if (!current) throw new Error("No matching display capture source");
			geometry = current;
			render();
			if (sourceId !== current.id) {
				const next = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: current.id, maxFrameRate: 20 } } });
				const old = stream;
				stream = next;
				video.srcObject = next;
				await video.play();
				sourceId = current.id;
				old?.getTracks().forEach(track => track.stop());
			}
		} catch (error) {
			console.error("Desktop glass capture:", error);
		} finally { busy = false; }
	}
	await updateSource();
	setInterval(updateSource, 500);
	function render() {
		if (!geometry || !hasFrame) return;
		const { bounds, display } = geometry;
		const ratio = window.devicePixelRatio || 1;
		const width = Math.round(hud.clientWidth * ratio), height = Math.round(hud.clientHeight * ratio);
		if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
		gl.viewport(0, 0, width, height);
		gl.uniform2f(sizeUniform, hud.clientWidth, hud.clientHeight);
		gl.uniform4f(areaUniform, (bounds.x-display.x)/display.width, (bounds.y-display.y)/display.height, hud.clientWidth/display.width, hud.clientHeight/display.height);
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
		canvas.classList.add("ready");
	}
	function uploadFrame() {
		if (video.readyState < 2) return;
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
		hasFrame = true;
		render();
	}
	if (video.requestVideoFrameCallback) {
		const onFrame = () => { uploadFrame(); video.requestVideoFrameCallback(onFrame); };
		video.requestVideoFrameCallback(onFrame);
	} else {
		const onFrame = () => {
			if (video.currentTime !== lastFrameTime) { lastFrameTime = video.currentTime; uploadFrame(); }
			requestAnimationFrame(onFrame);
		};
		requestAnimationFrame(onFrame);
	}
	new ResizeObserver(render).observe(hud);
	window.addEventListener("unload", () => stream?.getTracks().forEach(track => track.stop()), { once: true });
}
