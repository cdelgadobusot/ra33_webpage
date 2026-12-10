import * as THREE from 'three';

/**
 * Scroll-driven 3D book.
 *
 * The page declares "anchors": elements with `data-book-anchor` that sit in normal flow.
 * Each anchor points (via `data-book-target`) at a box whose live on-screen rect says
 * where the book should be, and carries the rotation the book should have there
 * (`data-book-rot="y,x,z"` in turns, 1 = 360°). While scrolling between two anchors the
 * book interpolates position, size and rotation. `data-book-target="exit"` sends the book
 * flying off the top of the screen.
 */

const BOOK_W = 6;
const BOOK_H = 9;
const BOOK_D = 0.62;
const TAU = Math.PI * 2;

type Anchor = {
	marker: HTMLElement;
	target: HTMLElement | 'exit';
	rot: [number, number, number];
	fit: number;
};

type Pose = { x: number; y: number; size: number; ry: number; rx: number; rz: number };

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeOutBack = (t: number) => {
	const c1 = 1.4;
	const c3 = c1 + 1;
	return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
};
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

function spineTexture(): THREE.CanvasTexture {
	const c = document.createElement('canvas');
	c.width = 128;
	c.height = 1856;
	const g = c.getContext('2d')!;
	g.fillStyle = '#0b0b0b';
	g.fillRect(0, 0, c.width, c.height);
	g.fillStyle = '#ffd400';
	g.fillRect(0, 0, c.width, 26);
	g.fillRect(0, c.height - 26, c.width, 26);
	g.save();
	g.translate(c.width / 2, 70);
	g.rotate(Math.PI / 2);
	g.textBaseline = 'middle';
	g.fillStyle = '#ffd400';
	g.font = 'italic 900 70px "Montserrat", sans-serif';
	g.fillText('RETIRED AT', 0, 0);
	const w1 = g.measureText('RETIRED AT ').width;
	g.fillStyle = '#ffffff';
	g.font = '900 80px "Montserrat", sans-serif';
	g.fillText('33', w1, 2);
	g.fillStyle = '#ffffff';
	g.font = '700 44px "Montserrat", sans-serif';
	g.textAlign = 'right';
	g.fillText('AURE D. BUSOT', c.height - 150, 2);
	g.restore();
	const t = new THREE.CanvasTexture(c);
	t.colorSpace = THREE.SRGBColorSpace;
	return t;
}

function pagesTexture(vertical: boolean): THREE.CanvasTexture {
	const c = document.createElement('canvas');
	c.width = vertical ? 64 : 512;
	c.height = vertical ? 512 : 64;
	const g = c.getContext('2d')!;
	g.fillStyle = '#f4f1e8';
	g.fillRect(0, 0, c.width, c.height);
	const n = 90;
	for (let i = 0; i < n; i++) {
		g.fillStyle = `rgba(0,0,0,${0.05 + Math.random() * 0.07})`;
		const p = (i / n) * (vertical ? c.width : c.height);
		if (vertical) g.fillRect(p, 0, 1, c.height);
		else g.fillRect(0, p, c.width, 1);
	}
	const t = new THREE.CanvasTexture(c);
	t.colorSpace = THREE.SRGBColorSpace;
	return t;
}


/** Pre-blurred dark rectangle, drawn once; used as a soft shadow behind the book. */
function shadowTexture(): THREE.CanvasTexture {
	const c = document.createElement('canvas');
	c.width = 256;
	c.height = 320;
	const g = c.getContext('2d')!;
	// Draw the rectangle off-canvas and keep only its blurred shadow (works in every browser).
	g.shadowColor = 'rgba(0,0,0,1)';
	g.shadowBlur = 38;
	g.shadowOffsetX = 1000;
	g.fillRect(64 - 1000, 64, 128, 192);
	return new THREE.CanvasTexture(c);
}

function readAnchors(): Anchor[] {
	return Array.from(document.querySelectorAll<HTMLElement>('[data-book-anchor]')).map((marker) => {
		const sel = marker.dataset.bookTarget || '';
		const target = sel === 'exit' ? 'exit' : document.querySelector<HTMLElement>(sel) || marker;
		const rot = (marker.dataset.bookRot || '0,0,0').split(',').map(Number) as [number, number, number];
		return { marker, target, rot, fit: Number(marker.dataset.bookFit || 0.92) };
	});
}

export async function initBook(canvas: HTMLCanvasElement) {
	const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

	let renderer: THREE.WebGLRenderer;
	try {
		renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
	} catch {
		document.documentElement.classList.add('no-webgl');
		return;
	}
	renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
	renderer.outputColorSpace = THREE.SRGBColorSpace;

	const scene = new THREE.Scene();
	const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 200);
	const CAM_Z = 40;
	camera.position.set(0, 0, CAM_Z);

	scene.add(new THREE.AmbientLight(0xffffff, 1.55));
	const key = new THREE.DirectionalLight(0xffffff, 1.6);
	key.position.set(6, 8, 14);
	scene.add(key);
	const rim = new THREE.DirectionalLight(0xffe066, 1.1);
	rim.position.set(-10, 4, -8);
	scene.add(rim);

	try {
		await Promise.all([
			document.fonts.load('italic 900 70px "Montserrat"'),
			document.fonts.load('900 80px "Montserrat"'),
			document.fonts.load('700 44px "Montserrat"'),
		]);
	} catch {
		/* fonts are optional for the spine */
	}

	const loader = new THREE.TextureLoader();
	const [front, back] = await Promise.all([
		loader.loadAsync('/book/cover-front.jpg'),
		loader.loadAsync('/book/cover-back.jpg'),
	]);
	const aniso = renderer.capabilities.getMaxAnisotropy();
	for (const t of [front, back]) {
		t.colorSpace = THREE.SRGBColorSpace;
		t.anisotropy = aniso;
	}

	const coverMat = (map: THREE.Texture) =>
		new THREE.MeshStandardMaterial({ map, roughness: 0.42, metalness: 0.0 });
	// BoxGeometry face order: +x, -x, +y, -y, +z, -z
	const materials = [
		new THREE.MeshStandardMaterial({ map: pagesTexture(true), roughness: 0.9 }),
		coverMat(spineTexture()),
		new THREE.MeshStandardMaterial({ map: pagesTexture(false), roughness: 0.9 }),
		new THREE.MeshStandardMaterial({ map: pagesTexture(false), roughness: 0.9 }),
		coverMat(front),
		coverMat(back),
	];
	const book = new THREE.Mesh(new THREE.BoxGeometry(BOOK_W, BOOK_H, BOOK_D), materials);
	const pivot = new THREE.Group();
	pivot.add(book);
	scene.add(pivot);

	// Soft shadow behind the book. It lives in its own scene that is drawn before the
	// book, so it can never end up on top of the cover.
	const shadowScene = new THREE.Scene();
	const shadow = new THREE.Mesh(
		new THREE.PlaneGeometry(1, 1),
		new THREE.MeshBasicMaterial({
			map: shadowTexture(),
			transparent: true,
			opacity: 0.5,
			depthTest: false,
			depthWrite: false,
		}),
	);
	shadowScene.add(shadow);
	renderer.autoClear = false;


	let anchors = readAnchors();
	let vw = window.innerWidth;
	let vh = window.innerHeight;
	let unitsPerPx = 1;

	const resize = () => {
		vw = window.innerWidth;
		vh = window.innerHeight;
		renderer.setSize(vw, vh, false);
		camera.aspect = vw / vh;
		camera.updateProjectionMatrix();
		unitsPerPx = (2 * CAM_Z * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / vh;
		anchors = readAnchors();
	};
	resize();
	window.addEventListener('resize', resize);

	const poseFor = (a: Anchor, prev: Pose | null): Pose => {
		const [ry, rx, rz] = a.rot;
		if (a.target === 'exit') {
			const base = prev ?? { x: vw / 2, y: vh / 2, size: vh * 0.5, ry: 0, rx: 0, rz: 0 };
			return { x: base.x, y: base.y - vh * 1.25, size: base.size * 0.8, ry, rx, rz };
		}
		const r = a.target.getBoundingClientRect();
		const size = Math.min(r.height, r.width * (BOOK_H / BOOK_W)) * a.fit;
		return { x: r.left + r.width / 2, y: r.top + r.height / 2, size, ry, rx, rz };
	};

	const targetPose = (): Pose => {
		const center = window.scrollY + vh / 2;
		const poses: { at: number; pose: Pose }[] = [];
		let prev: Pose | null = null;
		for (const a of anchors) {
			const mr = a.marker.getBoundingClientRect();
			const at = window.scrollY + mr.top + mr.height / 2;
			const pose = poseFor(a, prev);
			poses.push({ at, pose });
			prev = pose;
		}
		if (!poses.length) return { x: vw / 2, y: vh / 2, size: vh * 0.6, ry: 0, rx: 0, rz: 0 };
		if (center <= poses[0].at) return poses[0].pose;
		for (let i = 0; i < poses.length - 1; i++) {
			const A = poses[i];
			const B = poses[i + 1];
			if (center <= B.at) {
				const t = easeInOut((center - A.at) / Math.max(1, B.at - A.at));
				return {
					x: lerp(A.pose.x, B.pose.x, t),
					y: lerp(A.pose.y, B.pose.y, t),
					size: lerp(A.pose.size, B.pose.size, t),
					ry: lerp(A.pose.ry, B.pose.ry, t),
					rx: lerp(A.pose.rx, B.pose.rx, t),
					rz: lerp(A.pose.rz, B.pose.rz, t),
				};
			}
		}
		return poses[poses.length - 1].pose;
	};

	const current = targetPose();
	const pointer = { x: 0, y: 0, sx: 0, sy: 0 };
	window.addEventListener('pointermove', (e) => {
		pointer.x = (e.clientX / vw) * 2 - 1;
		pointer.y = (e.clientY / vh) * 2 - 1;
	});

	const introStart = performance.now();
	const INTRO_MS = reduced ? 0 : 1900;
	let last = performance.now();
	document.documentElement.classList.add('book-ready');

	let lastKey = '';
	let wasOffscreen = false;

	const frame = (now: number) => {
		requestAnimationFrame(frame);
		if (document.hidden) return;
		const dt = Math.min(0.05, (now - last) / 1000);
		last = now;

		// Position and size follow the scroll exactly (no lag); rotation gets a light ease.
		const goal = targetPose();
		const kr = reduced ? 1 : 1 - Math.exp(-dt * 18);
		current.x = goal.x;
		current.y = goal.y;
		current.size = goal.size;
		current.ry = lerp(current.ry, goal.ry, kr);
		current.rx = lerp(current.rx, goal.rx, kr);
		current.rz = lerp(current.rz, goal.rz, kr);

		// Skip rendering while the book is off-screen.
		const offscreen = current.y + current.size < -40 || current.y - current.size > vh + 40;
		if (offscreen) {
			if (!wasOffscreen) renderer.clear();
			wasOffscreen = true;
			return;
		}
		wasOffscreen = false;

		const intro = INTRO_MS ? Math.min(1, (now - introStart) / INTRO_MS) : 1;
		const drop = (1 - easeOutBack(intro)) * vh * 1.1;
		const introSpin = (1 - easeInOut(intro)) * TAU * 1.5;

		const kp = reduced ? 1 : 1 - Math.exp(-dt * 6);
		pointer.sx = lerp(pointer.sx, pointer.x, kp);
		pointer.sy = lerp(pointer.sy, pointer.y, kp);

		const scale = (current.size * unitsPerPx) / BOOK_H;
		const wx = (current.x - vw / 2) * unitsPerPx;
		const wy = -(current.y - drop - vh / 2) * unitsPerPx;
		const ry = current.ry * TAU + introSpin + pointer.sx * 0.14;
		const rx = current.rx * TAU + pointer.sy * 0.08;

		// Only draw when something visibly changed.
		const key = [wx, wy, scale, ry, rx, current.rz].map((v) => v.toFixed(4)).join('|');
		if (key === lastKey) return;
		lastKey = key;

		pivot.position.set(wx, wy, 0);
		pivot.scale.setScalar(scale);
		pivot.rotation.set(rx, ry, current.rz * TAU);

		// Shadow width follows how much of the book faces the camera.
		const faceW = Math.abs(Math.cos(ry)) * BOOK_W + Math.abs(Math.sin(ry)) * BOOK_D;
		shadow.position.set(wx + 0.25 * scale, wy - 0.45 * scale, -1);
		shadow.scale.set(faceW * 2 * scale, BOOK_H * 1.67 * scale, 1);

		renderer.clear();
		renderer.render(shadowScene, camera);
		renderer.clearDepth();
		renderer.render(scene, camera);
	};
	requestAnimationFrame(frame);
}
