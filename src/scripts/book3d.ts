import * as THREE from 'three';

/**
 * 3D book that lives *inside* page elements.
 *
 * Every element with `data-book` gets its own small WebGL canvas. Because the canvas is
 * part of the normal page flow, the browser scrolls it together with the content (no
 * JavaScript position syncing, so no lag on trackpads or iOS momentum scrolling).
 * Scroll only drives the rotation:
 *
 *   data-book="pinned"  progress through `data-book-track` while it is pinned (sticky)
 *   data-book="pass"    progress while the slot travels through the viewport
 *   data-book-turns="from,to"   Y rotation in turns (1 = 360°) at progress 0 and 1
 *   data-book-fit="0.8"         book height as a fraction of the slot height
 *   data-book-intro             spins in when first shown
 */

const BOOK_W = 6;
const BOOK_H = 9;
const BOOK_D = 0.62;
const TAU = Math.PI * 2;
const CAM_Z = 40;
const FOV = 30;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);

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
	g.shadowColor = 'rgba(0,0,0,1)';
	g.shadowBlur = 38;
	g.shadowOffsetX = 1000;
	g.fillRect(64 - 1000, 64, 128, 192);
	return new THREE.CanvasTexture(c);
}

type Images = { front: HTMLImageElement; back: HTMLImageElement };

function loadImage(src: string): Promise<HTMLImageElement> {
	return new Promise((resolve, reject) => {
		const img = new Image();
		img.decoding = 'async';
		img.onload = () => resolve(img);
		img.onerror = reject;
		img.src = src;
	});
}

class BookView {
	readonly slot: HTMLElement;
	private renderer: THREE.WebGLRenderer;
	private scene = new THREE.Scene();
	private shadowScene = new THREE.Scene();
	private camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 200);
	private pivot = new THREE.Group();
	private shadow: THREE.Mesh;
	private w = 1;
	private h = 1;
	private ry = 0;
	private lastKey = '';
	private introStart = -1;
	visible = false;

	constructor(slot: HTMLElement, images: Images, private reduced: boolean) {
		this.slot = slot;
		const canvas = document.createElement('canvas');
		canvas.className = 'book-gl';
		canvas.setAttribute('aria-hidden', 'true');
		slot.appendChild(canvas);

		this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
		this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
		this.renderer.outputColorSpace = THREE.SRGBColorSpace;
		this.renderer.autoClear = false;

		this.camera.position.set(0, 0, CAM_Z);
		this.scene.add(new THREE.AmbientLight(0xffffff, 1.55));
		const key = new THREE.DirectionalLight(0xffffff, 1.6);
		key.position.set(6, 8, 14);
		this.scene.add(key);
		const rim = new THREE.DirectionalLight(0xffe066, 1.1);
		rim.position.set(-10, 4, -8);
		this.scene.add(rim);

		const aniso = this.renderer.capabilities.getMaxAnisotropy();
		const cover = (img: HTMLImageElement) => {
			const t = new THREE.Texture(img);
			t.colorSpace = THREE.SRGBColorSpace;
			t.anisotropy = aniso;
			t.needsUpdate = true;
			return new THREE.MeshStandardMaterial({ map: t, roughness: 0.42 });
		};
		// BoxGeometry face order: +x, -x, +y, -y, +z, -z
		const materials = [
			new THREE.MeshStandardMaterial({ map: pagesTexture(true), roughness: 0.9 }),
			new THREE.MeshStandardMaterial({ map: spineTexture(), roughness: 0.42 }),
			new THREE.MeshStandardMaterial({ map: pagesTexture(false), roughness: 0.9 }),
			new THREE.MeshStandardMaterial({ map: pagesTexture(false), roughness: 0.9 }),
			cover(images.front),
			cover(images.back),
		];
		this.pivot.add(new THREE.Mesh(new THREE.BoxGeometry(BOOK_W, BOOK_H, BOOK_D), materials));
		this.scene.add(this.pivot);

		this.shadow = new THREE.Mesh(
			new THREE.PlaneGeometry(1, 1),
			new THREE.MeshBasicMaterial({ map: shadowTexture(), transparent: true, opacity: 0.5, depthWrite: false }),
		);
		this.shadowScene.add(this.shadow);

		if (slot.hasAttribute('data-book-intro') && !reduced) this.introStart = performance.now();
		this.ry = this.targetTurns();

		new ResizeObserver(() => this.resize()).observe(slot);
		this.resize();
	}

	private resize() {
		const r = this.slot.getBoundingClientRect();
		this.w = Math.max(1, r.width);
		this.h = Math.max(1, r.height);
		this.renderer.setSize(this.w, this.h, false);
		this.camera.aspect = this.w / this.h;
		this.camera.updateProjectionMatrix();
		this.lastKey = '';
	}

	/** Scroll progress (0..1) for this slot, mapped to a Y rotation in turns. */
	private targetTurns(): number {
		const vh = window.innerHeight;
		const [from, to] = (this.slot.dataset.bookTurns || '0,0').split(',').map(Number);
		let p = 0.5;
		if (this.slot.dataset.book === 'pinned') {
			const track = this.slot.closest<HTMLElement>(this.slot.dataset.bookTrack || 'section') || this.slot;
			const tr = track.getBoundingClientRect();
			p = clamp01(-tr.top / Math.max(1, tr.height - vh));
		} else {
			const r = this.slot.getBoundingClientRect();
			p = clamp01((vh - r.top) / (vh + r.height));
		}
		return lerp(from, to, p);
	}

	update(now: number, dt: number, pointerX: number, pointerY: number) {
		const goal = this.targetTurns();
		this.ry = this.reduced ? goal : lerp(this.ry, goal, 1 - Math.exp(-dt * 14));

		let intro = 1;
		if (this.introStart >= 0) {
			intro = clamp01((now - this.introStart) / 1600);
			if (intro >= 1) this.introStart = -1;
		}
		const introSpin = (1 - easeOut(intro)) * TAU * 1.25;
		const introScale = 0.6 + 0.4 * easeOut(intro);

		const visibleH = 2 * CAM_Z * Math.tan(THREE.MathUtils.degToRad(FOV / 2));
		const fit = Number(this.slot.dataset.bookFit || 0.8);
		// Fit by height, but never wider than the slot.
		const byH = (visibleH * fit) / BOOK_H;
		const byW = (visibleH * this.camera.aspect * 0.8) / BOOK_W;
		const scale = Math.min(byH, byW) * introScale;

		const ry = this.ry * TAU + introSpin + pointerX * 0.12;
		const rx = 0.02 * TAU + pointerY * 0.06;

		const key = [ry, rx, scale, this.w, this.h].map((v) => v.toFixed(4)).join('|');
		if (key === this.lastKey) return;
		this.lastKey = key;

		this.pivot.scale.setScalar(scale);
		this.pivot.rotation.set(rx, ry, 0);

		const faceW = Math.abs(Math.cos(ry)) * BOOK_W + Math.abs(Math.sin(ry)) * BOOK_D;
		this.shadow.position.set(0.25 * scale, -0.45 * scale, -1);
		this.shadow.scale.set(faceW * 2 * scale, BOOK_H * 1.67 * scale, 1);

		this.renderer.clear();
		this.renderer.render(this.shadowScene, this.camera);
		this.renderer.clearDepth();
		this.renderer.render(this.scene, this.camera);
	}
}

export async function initBooks() {
	const slots = Array.from(document.querySelectorAll<HTMLElement>('[data-book]'));
	if (!slots.length) return;

	const probe = document.createElement('canvas');
	if (!(probe.getContext('webgl2') || probe.getContext('webgl'))) {
		document.documentElement.classList.add('no-webgl');
		return;
	}

	const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	try {
		await Promise.all([
			document.fonts.load('italic 900 70px "Montserrat"'),
			document.fonts.load('900 80px "Montserrat"'),
			document.fonts.load('700 44px "Montserrat"'),
		]);
	} catch {
		/* fonts are optional for the spine */
	}
	const [front, back] = await Promise.all([
		loadImage('/book/cover-front.jpg'),
		loadImage('/book/cover-back.jpg'),
	]);
	const images = { front, back };

	// Create each view the first time its slot gets near the screen.
	const views = new Map<HTMLElement, BookView>();
	const io = new IntersectionObserver(
		(entries) => {
			for (const e of entries) {
				const slot = e.target as HTMLElement;
				let view = views.get(slot);
				if (e.isIntersecting && !view) {
					try {
						view = new BookView(slot, images, reduced);
						views.set(slot, view);
					} catch {
						document.documentElement.classList.add('no-webgl');
						continue;
					}
				}
				if (view) view.visible = e.isIntersecting;
			}
		},
		{ rootMargin: '25% 0px' },
	);
	slots.forEach((s) => io.observe(s));
	document.documentElement.classList.add('book-ready');

	const pointer = { x: 0, y: 0, sx: 0, sy: 0 };
	if (!reduced && window.matchMedia('(hover: hover)').matches) {
		window.addEventListener(
			'pointermove',
			(e) => {
				pointer.x = (e.clientX / window.innerWidth) * 2 - 1;
				pointer.y = (e.clientY / window.innerHeight) * 2 - 1;
			},
			{ passive: true },
		);
	}

	let last = performance.now();
	const frame = (now: number) => {
		requestAnimationFrame(frame);
		const dt = Math.min(0.05, (now - last) / 1000);
		last = now;
		if (document.hidden) return;
		const k = 1 - Math.exp(-dt * 6);
		pointer.sx = lerp(pointer.sx, pointer.x, k);
		pointer.sy = lerp(pointer.sy, pointer.y, k);
		views.forEach((v) => {
			if (v.visible) v.update(now, dt, pointer.sx, pointer.sy);
		});
	};
	requestAnimationFrame(frame);
}
