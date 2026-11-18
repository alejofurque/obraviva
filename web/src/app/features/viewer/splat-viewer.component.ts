import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  effect,
  input,
  untracked,
  viewChild,
} from '@angular/core';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark';
import { CaptureTransformDto } from '../../core/api/api.models';
import {
  Box,
  CameraLimits,
  MAX_POLAR_ANGLE,
  SAMPLE_SIZE,
  Vec3,
  add,
  approach,
  cameraLimits,
  holdBack,
  homeView,
  robustBounds,
  softClampPoint,
  sub,
  transformMatrix,
  unionInFrame,
} from './scene-bounds';

/**
 * Punto de vista mientras no se conoce la caja del lugar: a la altura de una persona,
 * mirando hacia el centro de la escena. Con la caja calculada, se va a `homeView`.
 */
const INITIAL_CAMERA_POSITION = { x: 0, y: 1.5, z: 3 };
const INITIAL_TARGET = { x: 0, y: 1, z: 0 };

/** Duración del vuelo hasta el punto de vista inicial, en segundos. */
const FLIGHT_SECONDS = 0.8;

/** Velocidad de desplazamiento con teclado, en unidades por segundo. */
const MOVE_SPEED = 2.0;

export interface ViewerCapture {
  id: string;
  url: string;
  transform: CaptureTransformDto;
}

interface Flight {
  fromCamera: THREE.Vector3;
  fromTarget: THREE.Vector3;
  toCamera: THREE.Vector3;
  toTarget: THREE.Vector3;
  elapsed: number;
}

interface FadeState {
  fromIndex: number;
  toIndex: number;
  elapsed: number;
}

@Component({
  selector: 'app-splat-viewer',
  template: `
    <div class="viewer" #container>
      @if (captures().length === 0) {
        <div class="overlay">Sin capturas disponibles.</div>
      }
    </div>
  `,
  styles: `
    .viewer {
      position: relative;
      width: 100%;
      height: 100%;
      min-height: 400px;
      background: #1a1a1a;
      overflow: hidden;
    }

    .viewer canvas {
      display: block;
      touch-action: none;
    }

    .overlay {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #fff;
      pointer-events: none;
    }
  `,
})
export class SplatViewerComponent implements AfterViewInit, OnDestroy {

  readonly captures = input.required<ViewerCapture[]>();
  readonly activeIndex = input<number>(0);
  readonly crossfade = input<boolean>(true);
  readonly fadeDurationSeconds = input<number>(1.2);
  /**
   * Si la cámara queda dentro de la caja del lugar. Se apaga mientras se alinea una captura:
   * alinear es mover algo que todavía no está en su lugar. Al volver a prenderse, la cámara
   * vuelve a la caja de a poco si quedó afuera.
   */
  readonly bounded = input<boolean>(true);

  private readonly container = viewChild.required<ElementRef<HTMLDivElement>>('container');

  private renderer?: THREE.WebGLRenderer;
  private scene?: THREE.Scene;
  private camera?: THREE.PerspectiveCamera;
  private controls?: OrbitControls;
  private resizeObserver?: ResizeObserver;

  private meshes: SplatMesh[] = [];
  private loadedKey = '';
  private currentIndex = -1;
  private fade: FadeState | null = null;

  /** Caja de cada captura en sus propias coordenadas, por índice; nula hasta calcularla. */
  private localBoxes: (Box | null)[] = [];
  /** Capturas cargadas que esperan su caja: se calcula una por cuadro. */
  private boxQueue: SplatMesh[] = [];
  /** Límites en el marco de la captura más vieja del lugar, y las matrices para ir y volver. */
  private limits: CameraLimits | null = null;
  private referenceMatrix = new THREE.Matrix4();
  private referenceInverse = new THREE.Matrix4();
  /** Si ya se fue al punto de vista inicial del lugar, o la persona movió la cámara antes. */
  private homed = false;
  private flight: Flight | null = null;
  /** Cámara y punto al que mira como quedaron al final del último cuadro, ya limitados. */
  private readonly lastCamera = new THREE.Vector3(
    INITIAL_CAMERA_POSITION.x, INITIAL_CAMERA_POSITION.y, INITIAL_CAMERA_POSITION.z);
  private readonly lastTarget = new THREE.Vector3(INITIAL_TARGET.x, INITIAL_TARGET.y, INITIAL_TARGET.z);

  private readonly clock = new THREE.Clock();
  private readonly pressedKeys = new Set<string>();

  private readonly onKeyDown = (event: KeyboardEvent) => this.pressedKeys.add(event.code);
  private readonly onKeyUp = (event: KeyboardEvent) => this.pressedKeys.delete(event.code);
  private readonly onBlur = () => this.pressedKeys.clear();
  /** Quien toca la escena manda: se corta el vuelo y no se lo pisa con la vista inicial. */
  private readonly onControlStart = () => {
    this.flight = null;
    this.homed = true;
  };

  constructor() {
    effect(() => {
      const captures = this.captures();
      // Solo recrea los splats si cambió el conjunto; si solo cambió una
      // transformación, se reaplica sobre el mesh ya cargado (alineación en vivo).
      this.syncCaptures(captures);
      this.refreshTransforms(captures);
    });

    effect(() => {
      const index = this.activeIndex();
      this.showCapture(index, untracked(() => this.crossfade()));
    });

    effect(() => {
      this.bounded();
      untracked(() => this.updateLimits());
    });
  }

  ngAfterViewInit(): void {
    this.initScene();
    const captures = untracked(() => this.captures());
    this.syncCaptures(captures);
    this.refreshTransforms(captures);
  }

  /** Vuelve al punto de vista inicial, para quien se perdió navegando la escena. */
  recenter(): void {
    if (!this.camera || !this.controls) {
      return;
    }
    const home = this.homeInScene();
    if (home) {
      this.flyTo(home.camera, home.target);
      return;
    }
    this.camera.position.set(INITIAL_CAMERA_POSITION.x, INITIAL_CAMERA_POSITION.y, INITIAL_CAMERA_POSITION.z);
    this.controls.target.set(INITIAL_TARGET.x, INITIAL_TARGET.y, INITIAL_TARGET.z);
    this.controls.update();
  }

  ngOnDestroy(): void {
    this.dispose();
  }

  private initScene(): void {
    const host = this.container().nativeElement;
    const width = host.clientWidth || 1;
    const height = host.clientHeight || 1;

    this.scene = new THREE.Scene();

    this.camera = new THREE.PerspectiveCamera(60, width / height, 0.01, 1000);
    this.camera.position.set(INITIAL_CAMERA_POSITION.x, INITIAL_CAMERA_POSITION.y, INITIAL_CAMERA_POSITION.z);

    this.renderer = new THREE.WebGLRenderer({ antialias: false });
    this.renderer.setSize(width, height);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    host.appendChild(this.renderer.domElement);

    const spark = new SparkRenderer({ renderer: this.renderer });
    this.scene.add(spark);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.zoomSpeed = 2.5;
    this.controls.panSpeed = 1.2;
    this.controls.target.set(INITIAL_TARGET.x, INITIAL_TARGET.y, INITIAL_TARGET.z);
    this.controls.addEventListener('start', this.onControlStart);

    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(host);

    this.renderer.setAnimationLoop(() => this.renderFrame());
  }

  private syncCaptures(captures: ViewerCapture[]): void {
    if (!this.scene) {
      return;
    }

    const key = captures.map(capture => capture.id).join('|');
    if (key === this.loadedKey) {
      return;
    }

    this.disposeMeshes();

    this.meshes = captures.map(capture => {
      const mesh = new SplatMesh({ url: capture.url });
      mesh.visible = false;
      mesh.opacity = 0;
      this.scene!.add(mesh);
      return mesh;
    });

    // Otro lugar: otra caja y otra vista inicial. Cambiar de mes no pasa por acá, porque las
    // capturas de todos los meses del lugar ya están cargadas.
    this.localBoxes = captures.map(() => null);
    this.boxQueue = [];
    this.limits = null;
    this.homed = false;
    this.flight = null;
    this.applyDistanceLimits();
    this.meshes.forEach(mesh => {
      mesh.initialized.then(() => {
        if (this.meshes.includes(mesh)) {
          this.boxQueue.push(mesh);
        }
      }).catch(() => undefined);
    });

    this.loadedKey = key;
    this.currentIndex = -1;
    this.fade = null;
    this.showCapture(untracked(() => this.activeIndex()), false);
  }

  /** Reaplica transformaciones sin recargar archivos: base de la alineación en vivo. */
  private refreshTransforms(captures: ViewerCapture[]): void {
    captures.forEach((capture, index) => {
      const mesh = this.meshes[index];
      if (mesh) {
        this.applyTransform(mesh, capture.transform);
      }
    });
    // Alinear cambia dónde está cada caja: se recalcula la unión, sin volver a leer puntos.
    this.updateLimits();
  }

  private showCapture(index: number, withCrossfade: boolean): void {
    if (this.meshes.length === 0 || index < 0 || index >= this.meshes.length) {
      return;
    }
    if (index === this.currentIndex) {
      return;
    }

    const previousIndex = this.currentIndex;
    this.currentIndex = index;

    if (!withCrossfade || previousIndex < 0) {
      this.meshes.forEach((mesh, i) => {
        mesh.visible = i === index;
        mesh.opacity = i === index ? 1 : 0;
      });
      this.fade = null;
      return;
    }

    this.meshes[index].visible = true;
    this.meshes[index].opacity = 0;
    this.fade = { fromIndex: previousIndex, toIndex: index, elapsed: 0 };
  }

  private updateFade(deltaSeconds: number): void {
    if (!this.fade) {
      return;
    }

    this.fade.elapsed += deltaSeconds;
    const progress = Math.min(this.fade.elapsed / this.fadeDurationSeconds(), 1);

    this.meshes[this.fade.fromIndex].opacity = 1 - progress;
    this.meshes[this.fade.toIndex].opacity = progress;

    if (progress >= 1) {
      this.meshes[this.fade.fromIndex].visible = false;
      this.fade = null;
    }
  }

  private renderFrame(): void {
    if (!this.renderer || !this.scene || !this.camera || !this.controls) {
      return;
    }
    const delta = this.clock.getDelta();
    this.computeNextBox();
    this.updateFlight(delta);
    this.applyKeyboardMovement(delta);
    this.updateFade(delta);
    this.controls.update();
    this.keepInside();
    this.renderer.render(this.scene, this.camera);
  }

  /**
   * Calcula la caja de una captura cargada por cuadro, así varias capturas que terminan de
   * cargar juntas no traban la pantalla. Lee hasta SAMPLE_SIZE puntos salteados.
   */
  private computeNextBox(): void {
    const mesh = this.boxQueue.shift();
    if (!mesh) {
      return;
    }
    const index = this.meshes.indexOf(mesh);
    const splats = mesh.packedSplats;
    if (index < 0 || !splats || splats.numSplats === 0) {
      return;
    }
    const stride = Math.max(1, Math.floor(splats.numSplats / SAMPLE_SIZE));
    const positions = new Float32Array(Math.ceil(splats.numSplats / stride) * 3);
    let k = 0;
    for (let i = 0; i < splats.numSplats; i += stride) {
      const { center } = splats.getSplat(i);
      positions[k++] = center.x;
      positions[k++] = center.y;
      positions[k++] = center.z;
    }
    this.localBoxes[index] = robustBounds(positions.subarray(0, k));
    this.updateLimits();
  }

  /**
   * Une las cajas calculadas en el marco de la captura más vieja del lugar: a ella se alinean
   * las demás. Con la primera caja, si la persona todavía no movió la cámara, va a la vista
   * inicial del lugar.
   */
  private updateLimits(): void {
    const captures = untracked(() => this.captures());
    const boxes = this.localBoxes
      .map((box, index) => (box && captures[index] ? { box, transform: captures[index].transform } : null))
      .filter(entry => entry !== null);
    const union = captures.length > 0 ? unionInFrame(boxes, captures[0].transform) : null;
    this.limits = union ? cameraLimits(union) : null;
    if (captures.length > 0) {
      this.referenceMatrix = transformMatrix(captures[0].transform);
      this.referenceInverse = this.referenceMatrix.clone().invert();
    }
    this.applyDistanceLimits();

    if (this.limits && !this.homed && untracked(() => this.bounded())) {
      this.homed = true;
      const home = this.homeInScene();
      if (home) {
        this.flyTo(home.camera, home.target);
      }
    }
  }

  /**
   * Distancias mínima y máxima entre la cámara y el punto al que mira. Al prenderse o al
   * cambiar, arrancan desde la distancia actual si queda afuera y se acercan a su valor en
   * `easeDistanceLimits`: OrbitControls las aplica de golpe y la cámara saltaría.
   */
  private applyDistanceLimits(): void {
    if (!this.controls || !this.camera) {
      return;
    }
    if (this.limits === null || !untracked(() => this.bounded())) {
      this.controls.minDistance = 0;
      this.controls.maxDistance = Infinity;
      this.controls.maxPolarAngle = Math.PI;
      return;
    }
    const offset = this.camera.position.clone().sub(this.controls.target);
    const distance = offset.length();
    const polar = distance > 0 ? Math.acos(THREE.MathUtils.clamp(offset.y / distance, -1, 1)) : 0;
    this.controls.minDistance = Math.min(this.minDistanceGoal(), distance);
    this.controls.maxDistance = Math.max(this.maxDistanceGoal(), distance);
    this.controls.maxPolarAngle = Math.max(MAX_POLAR_ANGLE, polar);
  }

  private easeDistanceLimits(): void {
    if (!this.controls) {
      return;
    }
    this.controls.minDistance = approach(this.controls.minDistance, this.minDistanceGoal());
    this.controls.maxDistance = approach(this.controls.maxDistance, this.maxDistanceGoal());
    this.controls.maxPolarAngle = approach(this.controls.maxPolarAngle, MAX_POLAR_ANGLE);
  }

  private minDistanceGoal(): number {
    return (this.limits?.minDistance ?? 0) * this.referenceMatrix.getMaxScaleOnAxis();
  }

  private maxDistanceGoal(): number {
    return (this.limits?.maxDistance ?? Infinity) * this.referenceMatrix.getMaxScaleOnAxis();
  }

  /**
   * Deja el punto al que mira y la cámara dentro de sus cajas, frenando suave cerca del borde.
   * Actúa sobre el resultado del cuadro y no sobre la entrada, así vale igual para el mouse,
   * el dedo y el teclado. Las cuentas van en el marco de la captura de referencia, así un
   * lugar girado entero se limita con su propia caja y no con una agrandada para contenerla.
   *
   * Compara contra cómo quedaron al final del cuadro anterior, ya limitados, y no contra cómo
   * están al empezar este: OrbitControls se actualiza también dentro de sus eventos de mouse
   * y de dedo, entre cuadros, y eso ya los habría movido.
   */
  private keepInside(): void {
    if (!this.camera || !this.controls) {
      return;
    }
    if (!this.limits || !untracked(() => this.bounded())) {
      this.lastCamera.copy(this.camera.position);
      this.lastTarget.copy(this.controls.target);
      return;
    }
    this.easeDistanceLimits();
    const { target: targetBox, camera: cameraBox, band } = this.limits;
    const previousT = this.toReference(this.lastTarget);
    const previousC = this.toReference(this.lastCamera);
    const wantedT = this.toReference(this.controls.target);
    const wantedC = this.toReference(this.camera.position);

    // Si el punto al que mira se frena, la cámara se corre lo mismo: desplazarse contra una
    // pared no se convierte en girar.
    const target = softClampPoint(previousT, wantedT, targetBox, band);
    const followed = add(wantedC, sub(target, wantedT));
    const camera = softClampPoint(previousC, followed, cameraBox, band);

    this.controls.target.copy(this.toScene(holdBack(previousT, target, sub(camera, followed))));
    this.camera.position.copy(this.toScene(camera));
    this.lastCamera.copy(this.camera.position);
    this.lastTarget.copy(this.controls.target);
  }

  private homeInScene(): { camera: THREE.Vector3; target: THREE.Vector3 } | null {
    if (!this.limits) {
      return null;
    }
    const home = homeView(this.limits.target);
    return { camera: this.toScene(home.camera), target: this.toScene(home.target) };
  }

  private flyTo(camera: THREE.Vector3, target: THREE.Vector3): void {
    if (!this.camera || !this.controls) {
      return;
    }
    this.flight = {
      fromCamera: this.camera.position.clone(),
      fromTarget: this.controls.target.clone(),
      toCamera: camera,
      toTarget: target,
      elapsed: 0,
    };
  }

  private updateFlight(deltaSeconds: number): void {
    if (!this.flight || !this.camera || !this.controls) {
      return;
    }
    const flight = this.flight;
    flight.elapsed += deltaSeconds;
    const progress = Math.min(flight.elapsed / FLIGHT_SECONDS, 1);
    const eased = 1 - Math.pow(1 - progress, 3);
    this.camera.position.lerpVectors(flight.fromCamera, flight.toCamera, eased);
    this.controls.target.lerpVectors(flight.fromTarget, flight.toTarget, eased);
    if (progress >= 1) {
      this.flight = null;
    }
  }

  private toReference(point: THREE.Vector3): Vec3 {
    const local = point.clone().applyMatrix4(this.referenceInverse);
    return { x: local.x, y: local.y, z: local.z };
  }

  private toScene(point: Vec3): THREE.Vector3 {
    return new THREE.Vector3(point.x, point.y, point.z).applyMatrix4(this.referenceMatrix);
  }

  private applyKeyboardMovement(deltaSeconds: number): void {
    if (this.pressedKeys.size === 0 || !this.camera || !this.controls) {
      return;
    }

    const forward = new THREE.Vector3();
    this.camera.getWorldDirection(forward);
    forward.y = 0;
    forward.normalize();

    const right = new THREE.Vector3()
      .crossVectors(forward, new THREE.Vector3(0, 1, 0))
      .normalize();

    const movement = new THREE.Vector3();
    if (this.pressedKeys.has('KeyW')) movement.add(forward);
    if (this.pressedKeys.has('KeyS')) movement.sub(forward);
    if (this.pressedKeys.has('KeyD')) movement.add(right);
    if (this.pressedKeys.has('KeyA')) movement.sub(right);
    if (this.pressedKeys.has('KeyE')) movement.y += 1;
    if (this.pressedKeys.has('KeyQ')) movement.y -= 1;

    if (movement.lengthSq() === 0) {
      return;
    }

    this.flight = null;
    this.homed = true;
    movement.normalize().multiplyScalar(MOVE_SPEED * deltaSeconds);
    this.camera.position.add(movement);
    this.controls.target.add(movement);
  }

  private applyTransform(mesh: SplatMesh, transform: CaptureTransformDto): void {
    mesh.position.set(transform.position.x, transform.position.y, transform.position.z);
    mesh.rotation.set(
      THREE.MathUtils.degToRad(transform.rotationDeg.x),
      THREE.MathUtils.degToRad(transform.rotationDeg.y),
      THREE.MathUtils.degToRad(transform.rotationDeg.z)
    );
    mesh.scale.setScalar(transform.scale);
  }

  private resize(): void {
    const host = this.container().nativeElement;
    const width = host.clientWidth || 1;
    const height = host.clientHeight || 1;

    if (!this.renderer || !this.camera) {
      return;
    }
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  }

  private disposeMeshes(): void {
    this.meshes.forEach(mesh => {
      this.scene?.remove(mesh);
      const disposable = mesh as unknown as { dispose?: () => void };
      disposable.dispose?.();
    });
    this.meshes = [];
  }

  private dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    this.resizeObserver?.disconnect();

    this.renderer?.setAnimationLoop(null);
    this.controls?.removeEventListener('start', this.onControlStart);
    this.controls?.dispose();
    this.disposeMeshes();

    this.renderer?.dispose();
    this.renderer?.domElement.remove();

    this.renderer = undefined;
    this.scene = undefined;
    this.camera = undefined;
    this.controls = undefined;
  }
}