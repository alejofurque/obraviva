import { CaptureTransformDto } from '../../core/api/api.models';
import {
  Box,
  CAMERA_MARGIN,
  approach,
  cameraLimits,
  holdBack,
  homeView,
  robustBounds,
  softClamp,
  softClampPoint,
  unionInFrame,
} from './scene-bounds';

/** Generador con semilla: los mismos puntos en cada corrida. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

/**
 * Un ambiente sintético como los que da una captura: puntos sobre el piso, el techo y las
 * cuatro paredes de una caja, algunos muebles adentro y una cáscara de fondo lejana.
 */
function room(options: { size: [number, number, number]; floor: number; shell: number; seed?: number }): Float32Array {
  const next = random(options.seed ?? 7);
  const [width, height, depth] = options.size;
  const points: number[] = [];
  const surface = 40_000;
  for (let i = 0; i < surface; i++) {
    const u = next() - 0.5;
    const v = next();
    const w = next() - 0.5;
    const face = Math.floor(next() * 6);
    const x = face === 0 ? -width / 2 : face === 1 ? width / 2 : u * width;
    const y = face === 2 ? 0 : face === 3 ? height : v * height;
    const z = face === 4 ? -depth / 2 : face === 5 ? depth / 2 : w * depth;
    points.push(x, options.floor + y, z);
  }
  for (let i = 0; i < 4_000; i++) {
    points.push((next() - 0.5) * width * 0.6, options.floor + next() * height * 0.4, (next() - 0.5) * depth * 0.6);
  }
  // La cáscara: puntos a 240 en cualquier dirección, como el fondo de las capturas reales.
  const shellCount = Math.round((points.length / 3) * options.shell / (1 - options.shell));
  for (let i = 0; i < shellCount; i++) {
    const theta = next() * 2 * Math.PI;
    const phi = Math.acos(2 * next() - 1);
    points.push(240 * Math.sin(phi) * Math.cos(theta), 240 * Math.cos(phi), 240 * Math.sin(phi) * Math.sin(theta));
  }
  return Float32Array.from(points);
}

function extent(positions: Float32Array, axis: number): number {
  let min = Infinity;
  let max = -Infinity;
  for (let i = axis; i < positions.length; i += 3) {
    min = Math.min(min, positions[i]);
    max = Math.max(max, positions[i]);
  }
  return max - min;
}

const IDENTITY: CaptureTransformDto = { position: { x: 0, y: 0, z: 0 }, rotationDeg: { x: 0, y: 0, z: 0 }, scale: 1 };

function rotatedY(degrees: number): CaptureTransformDto {
  return { ...IDENTITY, rotationDeg: { x: 0, y: degrees, z: 0 } };
}

const ROOM: Box = { min: { x: -3, y: 0, z: -2.5 }, max: { x: 3, y: 2.6, z: 2.5 } };

describe('Caja de una captura', () => {
  it('es la del ambiente y no la de la cáscara de fondo, que el mínimo y máximo sí toman', () => {
    const positions = room({ size: [6, 2.6, 5], floor: -0.15, shell: 0.03 });

    expect(extent(positions, 0)).toBeGreaterThan(400);
    const box = robustBounds(positions)!;

    expect(box.min.x).toBeCloseTo(-3, 0);
    expect(box.max.x).toBeCloseTo(3, 0);
    expect(box.min.y).toBeCloseTo(-0.15, 1);
    expect(box.max.y).toBeCloseTo(2.45, 0);
    expect(box.min.z).toBeCloseTo(-2.5, 0);
    expect(box.max.z).toBeCloseTo(2.5, 0);
  });

  it('aguanta una cáscara del 6%, más de lo que tenía la peor captura medida', () => {
    const box = robustBounds(room({ size: [5, 2.5, 5], floor: -0.5, shell: 0.06, seed: 3 }))!;

    expect(box.max.x - box.min.x).toBeLessThan(6);
    expect(box.max.y - box.min.y).toBeLessThan(3);
    expect(box.min.y).toBeGreaterThan(-1);
  });

  it('no inventa una caja con menos de diez puntos', () => {
    expect(robustBounds(new Float32Array([0, 0, 0, 1, 1, 1]))).toBeNull();
  });
});

describe('Cajas de las capturas de un lugar', () => {
  it('con la alineación heredada, la unión es la caja misma', () => {
    const union = unionInFrame([{ box: ROOM, transform: IDENTITY }, { box: ROOM, transform: IDENTITY }], IDENTITY)!;

    expect(union.min.x).toBeCloseTo(-3);
    expect(union.max.z).toBeCloseTo(2.5);
  });

  it('un lugar girado entero no agranda la caja: se limita en el marco de la captura', () => {
    const union = unionInFrame([{ box: ROOM, transform: rotatedY(45) }, { box: ROOM, transform: rotatedY(45) }],
      rotatedY(45))!;

    expect(union.max.x - union.min.x).toBeCloseTo(6);
    expect(union.max.z - union.min.z).toBeCloseTo(5);
  });

  it('un mes girado respecto de los otros agranda la caja hasta contenerlo, y no más', () => {
    const union = unionInFrame([{ box: ROOM, transform: IDENTITY }, { box: ROOM, transform: rotatedY(45) }], IDENTITY)!;

    // El ambiente girado 45° ocupa (6 + 5) / √2 = 7,78 de lado en los dos ejes horizontales.
    expect(union.max.x - union.min.x).toBeCloseTo(11 / Math.SQRT2, 2);
    expect(union.max.z - union.min.z).toBeCloseTo(11 / Math.SQRT2, 2);
    expect(union.max.y - union.min.y).toBeCloseTo(2.6);
  });

  it('una captura corrida o con otra escala se lleva al marco de la referencia', () => {
    const moved: CaptureTransformDto = { position: { x: 10, y: 0, z: 0 }, rotationDeg: { x: 0, y: 0, z: 0 }, scale: 2 };
    const union = unionInFrame([{ box: ROOM, transform: moved }], IDENTITY)!;

    expect(union.min.x).toBeCloseTo(4);
    expect(union.max.x).toBeCloseTo(16);
    expect(union.max.y).toBeCloseTo(5.2);
  });

  it('sin cajas calculadas no hay límite', () => {
    expect(unionInFrame([], IDENTITY)).toBeNull();
  });
});

describe('Límites de la cámara', () => {
  it('el punto al que mira llega a las paredes y la cámara se queda antes, sin bajar al ras del piso', () => {
    const limits = cameraLimits(ROOM);

    expect(limits.target).toEqual(ROOM);
    expect(limits.camera.min.x).toBeCloseTo(-3 - CAMERA_MARGIN * 6);
    expect(limits.camera.min.x).toBeGreaterThan(ROOM.min.x);
    expect(limits.camera.max.z).toBeCloseTo(2.5 + CAMERA_MARGIN * 5);
    expect(limits.camera.max.z).toBeLessThan(ROOM.max.z);
    expect(limits.camera.max.y).toBeLessThan(ROOM.max.y);
    expect(limits.camera.min.y).toBeGreaterThan(ROOM.min.y);
    expect(limits.minDistance).toBeLessThan(limits.maxDistance);
  });

  it('con un margen se le puede dar aire a la cámara afuera de la caja, por ejemplo en un frente', () => {
    const limits = cameraLimits(ROOM, 0.1);

    expect(limits.camera.min.x).toBeCloseTo(-3.6);
    expect(limits.camera.max.y).toBeCloseTo(2.86);
    expect(limits.target).toEqual(ROOM);
  });

  it('la vista inicial cae adentro de las dos cajas, a la altura de los ojos', () => {
    const limits = cameraLimits(ROOM);
    const home = homeView(ROOM);

    for (const [point, box] of [[home.camera, limits.camera], [home.target, limits.target]] as const) {
      for (const axis of ['x', 'y', 'z'] as const) {
        expect(point[axis]).toBeGreaterThanOrEqual(box.min[axis]);
        expect(point[axis]).toBeLessThanOrEqual(box.max[axis]);
      }
    }
    expect(home.camera.y).toBeCloseTo(1.56);
  });
});

describe('Frenado junto al borde', () => {
  it('lejos del borde no frena', () => {
    expect(softClamp(0, 0.5, -3, 3, 1)).toBe(0.5);
  });

  it('dentro de la franja avanza sólo la parte del camino que queda', () => {
    // A 0,5 del borde con una franja de 1: avanza la mitad de lo pedido.
    expect(softClamp(2.5, 2.9, -3, 3, 1)).toBeCloseTo(2.7);
  });

  it('empujando contra el borde se acerca cada vez menos, sin pasarlo y sin rebotar', () => {
    let position = 1.5;
    const steps: number[] = [];
    for (let i = 0; i < 200; i++) {
      position = softClamp(position, position + 0.3, -3, 3, 1);
      steps.push(position);
    }
    expect(Math.max(...steps)).toBeLessThanOrEqual(3);
    expect(steps.every((value, i) => i === 0 || value >= steps[i - 1])).toBe(true);
    expect(steps.at(-1)).toBeGreaterThan(2.9);
  });

  it('un salto grande tampoco pasa el borde', () => {
    expect(softClamp(0, 50, -3, 3, 1)).toBe(3);
  });

  it('alejarse del borde no se frena', () => {
    expect(softClamp(2.9, 2.0, -3, 3, 1)).toBe(2.0);
  });

  it('si quedó afuera no sale más y vuelve de a poco, sin saltar', () => {
    const first = softClamp(6, 6.5, -3, 3, 1);
    expect(first).toBeLessThan(6);
    expect(first).toBeGreaterThan(3);

    let position = 6;
    for (let i = 0; i < 100; i++) {
      position = softClamp(position, position, -3, 3, 1);
    }
    expect(position).toBeCloseTo(3, 2);
  });

  it('se aplica en los tres ejes', () => {
    const point = softClampPoint({ x: 0, y: 1, z: 0 }, { x: 10, y: -10, z: 0.2 }, ROOM, { x: 0.9, y: 0.4, z: 0.75 });

    expect(point).toEqual({ x: 3, y: 0, z: 0.2 });
  });
});

describe('Cámara contra la pared mientras todo se desplaza', () => {
  it('el punto al que mira se frena lo mismo que la cámara, así no queda debajo de ella', () => {
    // Retrocediendo en z: el punto avanzó 0,3 y a la cámara la pared le sacó 0,2.
    const target = holdBack({ x: 0, y: 1, z: 2.0 }, { x: 0, y: 1, z: 2.3 }, { x: 0, y: 0, z: -0.2 });

    expect(target.z).toBeCloseTo(2.1);
  });

  it('nunca lo lleva más atrás de donde estaba', () => {
    const target = holdBack({ x: 0, y: 1, z: 2.0 }, { x: 0, y: 1, z: 2.3 }, { x: 0, y: 0, z: -5 });

    expect(target.z).toBeCloseTo(2.0);
  });

  it('girando o acercándose el punto no se mueve, y no lo toca', () => {
    const still = { x: 0, y: 1, z: 2 };

    expect(holdBack(still, still, { x: -0.4, y: 0, z: 0.3 })).toEqual(still);
  });

  it('una corrección a favor del movimiento no lo frena', () => {
    expect(holdBack({ x: 0, y: 0, z: 0 }, { x: 0.5, y: 0, z: 0 }, { x: 0.1, y: 0, z: 0 }).x).toBe(0.5);
  });
});

describe('Distancias mínima y máxima', () => {
  it('se acercan a su valor de a poco desde la distancia actual', () => {
    const first = approach(10, 4);

    expect(first).toBeLessThan(10);
    expect(first).toBeGreaterThan(4);
    let value = 10;
    for (let i = 0; i < 200; i++) {
      value = approach(value, 4);
    }
    expect(value).toBe(4);
  });

  it('desde infinito van directo, porque no había límite que respetar', () => {
    expect(approach(Infinity, 4)).toBe(4);
  });
});
