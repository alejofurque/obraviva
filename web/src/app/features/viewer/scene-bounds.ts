import * as THREE from 'three';
import { CaptureTransformDto } from '../../core/api/api.models';

/*
 * Límites de la cámara del visor 3D: hasta dónde puede ir el punto al que mira y la cámara,
 * para que nadie atraviese las paredes ni salga a la zona donde la captura se ve rota.
 *
 * Las capturas no traen geometría de paredes, así que el límite es una caja: la del "núcleo"
 * de la captura, el ambiente sin la cáscara de puntos de fondo que toda captura tiene lejos
 * (a unas 240 unidades en las que medimos). Todo acá es cálculo puro, sin Spark ni WebGL,
 * para poder probarlo con puntos sintéticos.
 */

/**
 * Qué parte de los puntos forma el núcleo de una captura. Se descarta el resto, los más
 * lejanos al centro (la mediana de cada eje), y se repite una vez con el centro de lo que
 * quedó. Se eligió midiendo seis capturas reales (KIRI y Scaniverse): con 0,9 en dos pasadas
 * las seis dan una caja del tamaño de un ambiente, de 2,5 a 2,8 de alto; con 0,95 una de
 * ellas se contamina con la cáscara de fondo y su caja baja 11 m. La cáscara es del 2 al 5%
 * de los puntos, así que más abajo de 0,9 se empieza a recortar el ambiente sin ganar nada.
 */
export const CORE_FRACTION = 0.9;

/**
 * Cuánto puede salir la cámara de la caja del ambiente a los costados y arriba, como fracción
 * de su tamaño en cada eje; negativo la deja adentro. El punto al que mira la cámara no tiene
 * margen: siempre está dentro de la caja. Contra el piso rige FLOOR_CLEARANCE.
 *
 * Se eligió probando en el visor con la captura de demostración y cuatro de Scaniverse, con el
 * mismo gesto (alejarse con la rueda hasta el tope): con +0,1 la cámara quedaba detrás de la
 * pared y la escena se veía rota; con 0, en el plano de la pared, los puntos de la pared y del
 * techo ensuciaban el primer plano; con -0,05 mejoraba poco; con -0,1, medio metro antes de la
 * pared en un ambiente de cinco, el ambiente se ve limpio. Una captura de exterior (un frente)
 * puede necesitar más aire: `cameraLimits` acepta otro margen.
 */
export const CAMERA_MARGIN = -0.1;

/** Altura mínima de la cámara sobre el piso, como fracción del alto de la caja. */
const FLOOR_CLEARANCE = 0.1;

/** Puntos que se leen de cada captura para calcular su caja; las demás se saltean. */
export const SAMPLE_SIZE = 60_000;

/** Franja junto al borde, como fracción del tamaño de la caja, donde el movimiento se frena. */
const SOFT_BAND = 0.15;

/** Fracción de lo que sobra que se recupera por cuadro cuando algo quedó afuera. */
const PULL_BACK = 0.12;

/** Distancia mínima y máxima entre la cámara y el punto al que mira, sobre la diagonal. */
const MIN_DISTANCE = 0.04;
const MAX_DISTANCE = 0.5;

/**
 * Ángulo máximo de la cámara medido desde arriba: 144°, mirar hacia arriba desde abajo del
 * punto, pero sin acostarse en el piso debajo de él mirando el techo, que es el polo de la
 * órbita y se ve mal.
 */
export const MAX_POLAR_ANGLE = 0.8 * Math.PI;

/** Percentiles de cada eje sobre el núcleo: el 1% de cada punta todavía puede ser ruido. */
const LOW_PERCENTILE = 0.01;
const HIGH_PERCENTILE = 0.99;

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Box {
  min: Vec3;
  max: Vec3;
}

/** Hasta dónde llegan el punto al que mira y la cámara, en el marco de la captura de referencia. */
export interface CameraLimits {
  target: Box;
  camera: Box;
  /** Ancho de la franja de frenado en cada eje. */
  band: Vec3;
  minDistance: number;
  maxDistance: number;
}

/**
 * Caja del núcleo de una captura a partir de las posiciones de sus puntos (x, y, z
 * seguidos). Nula si no hay puntos suficientes para que los percentiles digan algo.
 */
export function robustBounds(positions: ArrayLike<number>, coreFraction = CORE_FRACTION): Box | null {
  const count = Math.floor(positions.length / 3);
  if (count < 10) {
    return null;
  }

  let indices = Uint32Array.from({ length: count }, (_, i) => i);
  for (let pass = 0; pass < 2; pass++) {
    const center = [0, 1, 2].map(axis => quantile(axisValues(positions, indices, axis), 0.5));
    const distances = Float64Array.from(indices, i =>
      Math.hypot(positions[i * 3] - center[0], positions[i * 3 + 1] - center[1], positions[i * 3 + 2] - center[2]));
    const radius = quantile(Float64Array.from(distances).sort(), coreFraction);
    indices = indices.filter((_, k) => distances[k] <= radius);
  }

  const [x, y, z] = [0, 1, 2].map(axis => {
    const values = axisValues(positions, indices, axis);
    return [quantile(values, LOW_PERCENTILE), quantile(values, HIGH_PERCENTILE)];
  });
  return { min: { x: x[0], y: y[0], z: z[0] }, max: { x: x[1], y: y[1], z: z[1] } };
}

/** Matriz que lleva una captura de sus coordenadas a la escena, igual que el visor la aplica al mesh. */
export function transformMatrix(transform: CaptureTransformDto): THREE.Matrix4 {
  const rotation = new THREE.Euler(
    THREE.MathUtils.degToRad(transform.rotationDeg.x),
    THREE.MathUtils.degToRad(transform.rotationDeg.y),
    THREE.MathUtils.degToRad(transform.rotationDeg.z));
  return new THREE.Matrix4().compose(
    new THREE.Vector3(transform.position.x, transform.position.y, transform.position.z),
    new THREE.Quaternion().setFromEuler(rotation),
    new THREE.Vector3().setScalar(transform.scale));
}

/**
 * Une las cajas de varias capturas de un lugar en el marco de una de ellas, la referencia.
 * Cada caja se lleva con su propia transformación a la escena y de ahí al marco de la
 * referencia. Si las transformaciones coinciden, que es lo normal porque cada captura hereda
 * la de su lugar, la unión es exacta; si una está girada respecto de la referencia, su caja
 * se agranda para contenerla (hasta un 41% de lado con 45°).
 */
export function unionInFrame(
  boxes: ReadonlyArray<{ box: Box; transform: CaptureTransformDto }>,
  reference: CaptureTransformDto,
): Box | null {
  if (boxes.length === 0) {
    return null;
  }
  const toReference = transformMatrix(reference).invert();
  const union = new THREE.Box3();
  for (const { box, transform } of boxes) {
    const matrix = toReference.clone().multiply(transformMatrix(transform));
    union.union(new THREE.Box3(toVector(box.min), toVector(box.max)).applyMatrix4(matrix));
  }
  return { min: plain(union.min), max: plain(union.max) };
}

/**
 * Límites para una caja de ambiente. El punto al que mira queda dentro de la caja; la cámara,
 * dentro de la caja corrida por `margin` a los costados y arriba, y por encima del piso
 * FLOOR_CLEARANCE de la altura, para no mirar el piso desde abajo ni al ras.
 */
export function cameraLimits(box: Box, margin = CAMERA_MARGIN): CameraLimits {
  const size = sub(box.max, box.min);
  const diagonal = Math.hypot(size.x, size.y, size.z);
  return {
    target: box,
    camera: {
      min: { x: box.min.x - margin * size.x, y: box.min.y + FLOOR_CLEARANCE * size.y, z: box.min.z - margin * size.z },
      max: { x: box.max.x + margin * size.x, y: box.max.y + margin * size.y, z: box.max.z + margin * size.z },
    },
    band: { x: SOFT_BAND * size.x, y: SOFT_BAND * size.y, z: SOFT_BAND * size.z },
    minDistance: MIN_DISTANCE * diagonal,
    maxDistance: MAX_DISTANCE * diagonal,
  };
}

/**
 * Lleva un valor de `previous` a `next` sin pasar de [min, max], frenando de a poco en la
 * franja junto al borde: dentro de ella sólo se avanza la fracción del camino que queda, así
 * que se llega al borde suave y sin rebote. Alejarse del borde no se frena. Si `previous` ya
 * estaba afuera (la caja apareció o cambió con la cámara en otro lado), no se deja salir más
 * y se lo trae de vuelta una fracción por cuadro, sin saltar.
 */
export function softClamp(previous: number, next: number, min: number, max: number, band: number): number {
  if (previous > max) {
    return Math.min(next, previous - (previous - max) * PULL_BACK);
  }
  if (previous < min) {
    return Math.max(next, previous + (min - previous) * PULL_BACK);
  }
  let value = next;
  if (band > 0) {
    const delta = next - previous;
    const room = delta > 0 ? max - previous : previous - min;
    if (room < band) {
      value = previous + delta * (room / band);
    }
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * Acerca un límite a su valor una fracción por cuadro. Sirve para las distancias mínima y
 * máxima: OrbitControls las aplica de golpe, así que si la cámara está más lejos que la
 * nueva máxima, se arranca desde donde está y se la va acercando.
 */
export function approach(current: number, goal: number): number {
  if (!Number.isFinite(current)) {
    return goal;
  }
  const next = current + (goal - current) * PULL_BACK;
  return Math.abs(next - goal) < 1e-4 ? goal : next;
}

/**
 * Cuando la cámara se frena contra su caja mientras todo se desplaza (con el teclado o
 * arrastrando), el punto al que mira se frena lo mismo: si siguiera solo, llegaría a la pared
 * por debajo de la cámara y la dejaría mirando el piso. Sólo deshace lo que el punto avanzó
 * en el cuadro, así al girar o acercarse, que no lo mueven, no lo toca.
 */
export function holdBack(previous: Vec3, current: Vec3, cameraCorrection: Vec3): Vec3 {
  const axis = (key: keyof Vec3) => {
    const moved = current[key] - previous[key];
    const correction = cameraCorrection[key];
    if (moved * correction >= 0) {
      return current[key];
    }
    return current[key] + Math.sign(correction) * Math.min(Math.abs(correction), Math.abs(moved));
  };
  return { x: axis('x'), y: axis('y'), z: axis('z') };
}

/** `softClamp` en los tres ejes. */
export function softClampPoint(previous: Vec3, next: Vec3, box: Box, band: Vec3): Vec3 {
  return {
    x: softClamp(previous.x, next.x, box.min.x, box.max.x, band.x),
    y: softClamp(previous.y, next.y, box.min.y, box.max.y, band.y),
    z: softClamp(previous.z, next.z, box.min.z, box.max.z, band.z),
  };
}

/**
 * Punto de vista inicial de un lugar: en el centro de la caja, con los ojos al 60% del alto
 * sobre el piso, mirando hacia -z a un cuarto del fondo. Se probó contra pararse cerca de una
 * punta y contra la vista fija anterior recortada a la caja: cerca de los bordes es donde más
 * puntos sueltos hay, y esas dos salían borrosas en dos de las cinco capturas probadas; desde
 * el centro la pared más cercana queda lejos y salió nítida en las cinco, con la caja de un
 * solo ambiente.
 */
export function homeView(box: Box): { camera: Vec3; target: Vec3 } {
  const size = sub(box.max, box.min);
  const center = { x: (box.min.x + box.max.x) / 2, z: (box.min.z + box.max.z) / 2 };
  return {
    camera: { x: center.x, y: box.min.y + 0.6 * size.y, z: center.z },
    target: { x: center.x, y: box.min.y + 0.45 * size.y, z: center.z - 0.25 * size.z },
  };
}

function axisValues(positions: ArrayLike<number>, indices: Uint32Array, axis: number): Float64Array {
  return Float64Array.from(indices, i => positions[i * 3 + axis]).sort();
}

/** Valor en la fracción `q` de una lista ya ordenada. */
function quantile(sorted: ArrayLike<number>, q: number): number {
  const index = Math.round(q * (sorted.length - 1));
  return sorted[Math.min(sorted.length - 1, Math.max(0, index))];
}

export function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function toVector(v: Vec3): THREE.Vector3 {
  return new THREE.Vector3(v.x, v.y, v.z);
}

function plain(v: THREE.Vector3): Vec3 {
  return { x: v.x, y: v.y, z: v.z };
}
